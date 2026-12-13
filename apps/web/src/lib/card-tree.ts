import type { CardConversationDto, CardDto, CardLinkDto, ProjectDto, ProjectPullRequestDto } from '@solera/protocol'
import type { PortfolioCard } from './portfolio'
import { isLate, isOpen, liveSessions, type StatusOf } from './card-state'
import type { InboxItem } from './inbox'
import { layersOf } from './milestone-model'
import type { TaskProgress, TaskState } from './task-state'

/*
 * L'arbre des cartes (#352) : une carte peut contenir des cartes, à n'importe quelle
 * profondeur ; un projet est la racine. La page projet, la page carte et la colonne le
 * lisent.
 */

export interface CardNode extends TaskProgress {
  key: string
  project: ProjectDto
  card: PortfolioCard | null
  title: string
  children: CardNode[]
  /** Sessions vivantes du sous-arbre (tournent ou t'attendent). */
  live: (CardConversationDto & { status: ReturnType<StatusOf> })[]
  /** Toutes les sessions non archivées du sous-arbre : le coût et la durée. */
  sessions: CardConversationDto[]
  asks: InboxItem[]
  late: boolean
  dueAt: number | null
  /** Vague dans sa fratrie, d'après les liens « bloque » : 0 part d'abord. */
  wave: number
  /** Ce qui la bloque encore. */
  waitingOn: CardLinkDto[]
  pr: ProjectPullRequestDto | null
  objective: string | null
}

const EMPTY: Record<TaskState, number> = { todo: 0, clarify: 0, in_progress: 0, review: 0, done: 0 }

function leafState(card: CardDto, running: boolean): TaskState {
  // Une abandonnée n'est dans l'arbre que gardée par `keep` : close, comme une terminée.
  if (card.column === 'done' || card.column === 'abandoned') return 'done'
  if (card.column === 'review') return 'review'
  if (card.toClarifySince !== null) return 'clarify'
  if (card.column === 'in_progress' || running) return 'in_progress'
  return 'todo'
}

function parentState(by: Record<TaskState, number>): TaskState {
  const total = Object.values(by).reduce((a, b) => a + b, 0)
  if (total > 0 && by.done === total) return 'done'
  if (by.in_progress > 0) return 'in_progress'
  if (by.review > 0) return 'review'
  if (by.clarify > 0) return 'clarify'
  return by.done > 0 ? 'in_progress' : 'todo'
}

function asksOf(items: InboxItem[], projectId: string, number: number): InboxItem[] {
  return items.filter((item) => {
    if (item.kind === 'session') return item.projectId === projectId && item.cardNumber === number
    if (item.kind === 'light') return item.projectId === projectId && item.number === number
    return false
  })
}

/** La première phrase utile de la description : le but de la carte. */
export function objectiveOf(description: string): string | null {
  for (const raw of description.split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#') || line.startsWith('- [') || line.startsWith('|') || line.startsWith('>')) continue
    const text = line.replace(/^[-*]\s+/, '').replace(/\*\*/g, '').replace(/`/g, '')
    return text.length > 220 ? `${text.slice(0, 217)}…` : text
  }
  return null
}

/** Une carte par son adresse : son projet et son numéro. */
export interface CardAddress {
  projectId: string
  number: number
}

export interface TreeInput {
  projects: ProjectDto[]
  cards: PortfolioCard[]
  inbox: InboxItem[]
  statusOf: StatusOf
  pullRequests: Record<string, ProjectPullRequestDto[]>
  /** Garder les cartes terminées parmi les enfants. */
  showDone: boolean
  /** Une carte à garder même abandonnée : celle dont on ouvre la page. */
  keep?: CardAddress | null
}

export function buildCardTree({ projects, cards, inbox, statusOf, pullRequests, showDone, keep = null }: TreeInput): CardNode[] {
  const dropped = (card: PortfolioCard) => card.column === 'abandoned' && !(card.projectId === keep?.projectId && card.number === keep.number)
  const byId = new Map(cards.map((card) => [card.id, card]))
  const now = Date.now()

  const prOf = (card: PortfolioCard): ProjectPullRequestDto | null => {
    const list = pullRequests[card.projectId] ?? []
    const branches = new Set<string>([
      ...(card.branch ? [card.branch] : []),
      ...card.conversations.flatMap((entry) => (entry.worktreeName ? [entry.worktreeName] : [])),
    ])
    if (card.branchPr) {
      const found = list.find((pr) => pr.number === card.branchPr!.number)
      if (found) return found
    }
    return list.find((pr) => branches.has(pr.branch)) ?? null
  }

  // Une carte déjà sur le chemin : un cycle de parentes ne descend pas sans fin.
  const path = new Set<string>()
  const nodeOf = (card: PortfolioCard): CardNode | null => {
    if (dropped(card) || path.has(card.id)) return null
    path.add(card.id)
    try {
      return nodeOfCard(card)
    } finally {
      path.delete(card.id)
    }
  }
  const nodeOfCard = (card: PortfolioCard): CardNode | null => {
    const kidsCards = card.children
      .map((link) => byId.get(link.id))
      .filter((child): child is PortfolioCard => child !== undefined && !dropped(child))
    const waves = layersOf(kidsCards)
    const kids = kidsCards
      .map(nodeOf)
      .filter((node): node is CardNode => node !== null)
      .map((node) => ({ ...node, wave: waves.get(node.card!.id) ?? 0 }))
      .sort(order)
    const ownSessions = card.conversations.filter((entry) => entry.archivedAt === null)
    const ownLive = liveSessions(card, statusOf).map((session) => ({ ...session, status: statusOf(session) }))
    const ownAsks = asksOf(inbox, card.projectId, card.number)
    const common = {
      key: card.id, project: card.project, card, title: card.title, late: isLate(card, now), dueAt: card.dueAt, wave: 0,
      waitingOn: card.blockedBy.filter(isOpen), pr: prOf(card), objective: objectiveOf(card.description),
    }
    if (kids.length === 0) {
      const state = leafState(card, ownLive.some((session) => session.status === 'running'))
      return {
        // Une étape est une sous-carte (#450) : une feuille n'a rien à compter.
        ...common, children: [], state, leaf: true, done: 0, total: 0,
        byState: { ...EMPTY, [state]: 1 }, live: ownLive, sessions: ownSessions, asks: ownAsks,
      }
    }
    const byState = sum(kids)
    return {
      ...common,
      children: showDone ? kids : kids.filter((kid) => kid.state !== 'done'),
      state: parentState(byState), leaf: false, done: byState.done, total: Object.values(byState).reduce((a, b) => a + b, 0), byState,
      live: [...ownLive, ...kids.flatMap((kid) => kid.live)],
      sessions: [...ownSessions, ...kids.flatMap((kid) => kid.sessions)],
      asks: [...ownAsks, ...kids.flatMap((kid) => kid.asks)],
    }
  }

  return projects
    .map((project): CardNode => {
      const roots = cards
        // Une carte dont la parente n'est pas chargée reste visible, à la racine.
        .filter((card) => card.projectId === project.id && (card.parent === null || !byId.has(card.parent.id)))
        .map(nodeOf)
        .filter((node): node is CardNode => node !== null)
        .sort(order)
      const byState = sum(roots)
      return {
        key: projectKey(project.id), project, card: null, title: project.name,
        children: showDone ? roots : roots.filter((root) => root.state !== 'done'),
        state: parentState(byState), leaf: false, done: byState.done, total: Object.values(byState).reduce((a, b) => a + b, 0), byState,
        live: roots.flatMap((root) => root.live), sessions: roots.flatMap((root) => root.sessions),
        asks: [
          ...roots.flatMap((root) => root.asks),
          ...inbox.filter((item) => item.kind === 'session' && item.projectId === project.id && item.cardNumber === null),
        ],
        late: false, dueAt: null, wave: 0, waitingOn: [], pr: null, objective: null,
      }
    })
    .filter((node) => node.children.length > 0 || node.asks.length > 0)
}

/** La clé du nœud racine d'un projet. */
export const projectKey = (projectId: string) => `p-${projectId}`

function sum(nodes: CardNode[]): Record<TaskState, number> {
  const out = { ...EMPTY }
  for (const node of nodes) for (const state of Object.keys(out) as TaskState[]) out[state] += node.byState[state]
  return out
}

/** Par vague d'abord (l'ordre des « bloque ») ; dans une vague, ce qui t'attend, puis ce qui tourne. */
const RANK: Record<TaskState, number> = { review: 0, clarify: 1, in_progress: 2, todo: 3, done: 4 }
function order(a: CardNode, b: CardNode): number {
  return (
    a.wave - b.wave ||
    Number(b.asks.length > 0) - Number(a.asks.length > 0) ||
    RANK[a.state] - RANK[b.state] ||
    (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity) ||
    (a.card?.number ?? 0) - (b.card?.number ?? 0)
  )
}

export interface TreeIndex {
  byKey: Map<string, CardNode>
  parentOf: Map<string, CardNode | null>
}

export function indexTree(roots: CardNode[]): TreeIndex {
  const byKey = new Map<string, CardNode>()
  const parentOf = new Map<string, CardNode | null>()
  const walk = (nodes: CardNode[], parent: CardNode | null) => {
    for (const node of nodes) {
      byKey.set(node.key, node)
      parentOf.set(node.key, parent)
      walk(node.children, node)
    }
  }
  walk(roots, null)
  return { byKey, parentOf }
}

export function ancestorsOf(key: string, parentOf: Map<string, CardNode | null>): CardNode[] {
  const out: CardNode[] = []
  let parent = parentOf.get(key) ?? null
  while (parent) {
    out.unshift(parent)
    parent = parentOf.get(parent.key) ?? null
  }
  return out
}

/** Une carte et toutes ses descendantes, à plat. */
export function flattenTree(nodes: CardNode[]): CardNode[] {
  return nodes.flatMap((node) => [node, ...flattenTree(node.children)])
}

/** La page d'une carte, dans la page de son projet. */
export const cardPageHref = (projectId: string, number: number) => `/cartes/${projectId}/${number}`
/** L'adresse d'un nœud : la page de sa carte, ou celle de son projet. */
export const cardNodeHref = (node: CardNode) => (node.card ? cardPageHref(node.project.id, node.card.number) : `/cartes/${node.project.id}`)
