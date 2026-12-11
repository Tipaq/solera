import { parseSubtasks, type CardConversationDto, type CardDto, type ProjectDto } from '@solera/protocol'
import type { PortfolioCard } from '../portfolio'
import { isLate, liveSessions, type StatusOf } from '../card-state'
import type { InboxItem } from '../inbox'

/*
 * PROTOTYPE JETABLE (#352) : l'arbre unique des tâches. Une tâche peut contenir des
 * tâches ; un projet est la racine. Rien ici n'est fait pour durer.
 */

export type TaskState = 'todo' | 'clarify' | 'in_progress' | 'review' | 'done'

export interface TaskNode {
  key: string
  project: ProjectDto
  card: CardDto | null
  title: string
  children: TaskNode[]
  state: TaskState
  /** Feuilles terminées / feuilles, ou sous-tâches cochées / sous-tâches pour une feuille. */
  done: number
  total: number
  /** Feuilles du sous-arbre par état, pour la barre empilée. */
  byState: Record<TaskState, number>
  /** Sessions vivantes du sous-arbre (tournent ou t'attendent). */
  live: CardConversationDto[]
  /** Ce qui t'attend dans le sous-arbre. */
  asks: InboxItem[]
  late: boolean
  dueAt: number | null
}

const EMPTY: Record<TaskState, number> = { todo: 0, clarify: 0, in_progress: 0, review: 0, done: 0 }

function leafState(card: CardDto, running: boolean): TaskState {
  if (card.column === 'done') return 'done'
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

export function buildTaskTree(
  projects: ProjectDto[],
  cards: PortfolioCard[],
  inbox: InboxItem[],
  statusOf: StatusOf,
  { showDone }: { showDone: boolean },
): TaskNode[] {
  const byId = new Map(cards.map((card) => [card.id, card]))
  const now = Date.now()

  const nodeOf = (card: PortfolioCard): TaskNode | null => {
    if (card.column === 'abandoned') return null
    const kids = card.children
      .map((link) => byId.get(link.id))
      .filter((child): child is PortfolioCard => child !== undefined)
      .map(nodeOf)
      .filter((node): node is TaskNode => node !== null)
      .sort(order)
    const ownLive = liveSessions(card, statusOf).map((session) => ({ ...session, status: statusOf(session) }))
    const ownAsks = asksOf(inbox, card.projectId, card.number)
    if (kids.length === 0) {
      const subtasks = parseSubtasks(card.description)
      const state = leafState(card, ownLive.some((session) => session.status === 'running'))
      return {
        key: card.id, project: card.project, card, title: card.title, children: [], state,
        done: subtasks.filter((task) => task.checked).length, total: subtasks.length,
        byState: { ...EMPTY, [state]: 1 }, live: ownLive, asks: ownAsks, late: isLate(card, now), dueAt: card.dueAt,
      }
    }
    const byState = sum(kids)
    const visible = showDone ? kids : kids.filter((kid) => kid.state !== 'done')
    return {
      key: card.id, project: card.project, card, title: card.title, children: visible, state: parentState(byState),
      done: byState.done, total: Object.values(byState).reduce((a, b) => a + b, 0), byState,
      live: [...ownLive, ...kids.flatMap((kid) => kid.live)],
      asks: [...ownAsks, ...kids.flatMap((kid) => kid.asks)],
      late: isLate(card, now), dueAt: card.dueAt,
    }
  }

  return projects
    .map((project): TaskNode => {
      const roots = cards
        .filter((card) => card.projectId === project.id && card.parent === null)
        .map(nodeOf)
        .filter((node): node is TaskNode => node !== null)
        .sort(order)
      const byState = sum(roots)
      return {
        key: `p-${project.id}`, project, card: null, title: project.name,
        children: showDone ? roots : roots.filter((root) => root.state !== 'done'),
        state: parentState(byState), done: byState.done, total: Object.values(byState).reduce((a, b) => a + b, 0), byState,
        live: roots.flatMap((root) => root.live),
        asks: [
          ...roots.flatMap((root) => root.asks),
          // Ce qui t'attend hors de toute carte : les sessions libres du projet.
          ...inbox.filter((item) => item.kind === 'session' && item.projectId === project.id && item.cardNumber === null),
        ],
        late: false, dueAt: null,
      }
    })
    .filter((node) => node.children.length > 0 || node.asks.length > 0)
}

function sum(nodes: TaskNode[]): Record<TaskState, number> {
  const out = { ...EMPTY }
  for (const node of nodes) for (const state of Object.keys(out) as TaskState[]) out[state] += node.byState[state]
  return out
}

/** Ce qui t'attend d'abord, puis ce qui tourne, puis le reste ; le fini en dernier. */
const RANK: Record<TaskState, number> = { clarify: 1, in_progress: 2, review: 0, todo: 3, done: 4 }
function order(a: TaskNode, b: TaskNode): number {
  return (
    Number(b.asks.length > 0) - Number(a.asks.length > 0) ||
    RANK[a.state] - RANK[b.state] ||
    (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity) ||
    (a.card?.number ?? 0) - (b.card?.number ?? 0)
  )
}

/** Tous les nœuds, à plat, pour retrouver un nœud par sa clé. */
export function indexTree(roots: TaskNode[]): { byKey: Map<string, TaskNode>; parentOf: Map<string, TaskNode | null> } {
  const byKey = new Map<string, TaskNode>()
  const parentOf = new Map<string, TaskNode | null>()
  const walk = (nodes: TaskNode[], parent: TaskNode | null) => {
    for (const node of nodes) {
      byKey.set(node.key, node)
      parentOf.set(node.key, parent)
      walk(node.children, node)
    }
  }
  walk(roots, null)
  return { byKey, parentOf }
}

export function ancestorsOf(key: string, parentOf: Map<string, TaskNode | null>): TaskNode[] {
  const out: TaskNode[] = []
  let parent = parentOf.get(key) ?? null
  while (parent) {
    out.unshift(parent)
    parent = parentOf.get(parent.key) ?? null
  }
  return out
}
