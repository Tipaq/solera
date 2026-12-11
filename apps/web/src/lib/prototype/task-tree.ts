import {
  parseSubtasks,
  type CardConversationDto,
  type CardDto,
  type CardLinkDto,
  type JournalEntryDto,
  type ProjectDto,
  type ProjectPullRequestDto,
} from '@solera/protocol'
import type { PortfolioCard } from '../portfolio'
import { isLate, isOpen, liveSessions, type StatusOf } from '../card-state'
import type { InboxItem } from '../inbox'
import { layersOf } from '../milestone-model'

/*
 * PROTOTYPE JETABLE (#352) : l'arbre unique des tâches. Une carte peut contenir des
 * cartes, à n'importe quelle profondeur ; un projet est la racine. Rien ici n'est fait
 * pour durer.
 */

export type TaskState = 'todo' | 'clarify' | 'in_progress' | 'review' | 'done'

export interface TaskNode {
  key: string
  project: ProjectDto
  card: PortfolioCard | null
  title: string
  children: TaskNode[]
  state: TaskState
  /** Feuilles terminées / feuilles, ou sous-tâches cochées / sous-tâches pour une feuille. */
  done: number
  total: number
  byState: Record<TaskState, number>
  /** Sessions vivantes du sous-arbre (tournent ou t'attendent). */
  live: CardConversationDto[]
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
  subtasks: { text: string; checked: boolean; index: number }[]
  costUsd: number
  startedAt: number | null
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

export interface TreeInput {
  projects: ProjectDto[]
  cards: PortfolioCard[]
  inbox: InboxItem[]
  statusOf: StatusOf
  pullRequests: Record<string, ProjectPullRequestDto[]>
  showDone: boolean
}

export function buildTaskTree({ projects, cards, inbox, statusOf, pullRequests, showDone }: TreeInput): TaskNode[] {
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

  const nodeOf = (card: PortfolioCard): TaskNode | null => {
    if (card.column === 'abandoned') return null
    const kidsCards = card.children
      .map((link) => byId.get(link.id))
      .filter((child): child is PortfolioCard => child !== undefined && child.column !== 'abandoned')
    const waves = layersOf(kidsCards)
    const kids = kidsCards
      .map(nodeOf)
      .filter((node): node is TaskNode => node !== null)
      .map((node) => ({ ...node, wave: waves.get(node.card!.id) ?? 0 }))
      .sort(order)
    const ownSessions = card.conversations.filter((entry) => entry.archivedAt === null)
    const ownLive = liveSessions(card, statusOf).map((session) => ({ ...session, status: statusOf(session) }))
    const ownAsks = asksOf(inbox, card.projectId, card.number)
    const subtasks = parseSubtasks(card.description).map((task) => ({ text: task.label, checked: task.checked, index: task.index }))
    const common = {
      key: card.id, project: card.project, card, title: card.title, late: isLate(card, now), dueAt: card.dueAt, wave: 0,
      waitingOn: card.blockedBy.filter(isOpen), pr: prOf(card), objective: objectiveOf(card.description), subtasks,
    }
    if (kids.length === 0) {
      const state = leafState(card, ownLive.some((session) => session.status === 'running'))
      return {
        ...common, children: [], state,
        done: subtasks.filter((task) => task.checked).length, total: subtasks.length,
        byState: { ...EMPTY, [state]: 1 }, live: ownLive, sessions: ownSessions, asks: ownAsks,
        costUsd: sumCost(ownSessions), startedAt: firstStart(ownSessions),
      }
    }
    const byState = sum(kids)
    const sessions = [...ownSessions, ...kids.flatMap((kid) => kid.sessions)]
    return {
      ...common,
      children: showDone ? kids : kids.filter((kid) => kid.state !== 'done'),
      state: parentState(byState), done: byState.done, total: Object.values(byState).reduce((a, b) => a + b, 0), byState,
      live: [...ownLive, ...kids.flatMap((kid) => kid.live)],
      sessions,
      asks: [...ownAsks, ...kids.flatMap((kid) => kid.asks)],
      costUsd: sumCost(sessions), startedAt: firstStart(sessions),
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
      const sessions = roots.flatMap((root) => root.sessions)
      return {
        key: `p-${project.id}`, project, card: null, title: project.name,
        children: showDone ? roots : roots.filter((root) => root.state !== 'done'),
        state: parentState(byState), done: byState.done, total: Object.values(byState).reduce((a, b) => a + b, 0), byState,
        live: roots.flatMap((root) => root.live), sessions,
        asks: [
          ...roots.flatMap((root) => root.asks),
          ...inbox.filter((item) => item.kind === 'session' && item.projectId === project.id && item.cardNumber === null),
        ],
        late: false, dueAt: null, wave: 0, waitingOn: [], pr: null, objective: null, subtasks: [],
        costUsd: sumCost(sessions), startedAt: firstStart(sessions),
      }
    })
    .filter((node) => node.children.length > 0 || node.asks.length > 0)
}

const sumCost = (sessions: CardConversationDto[]) => sessions.reduce((total, entry) => total + (entry.costUsd ?? 0), 0)
const firstStart = (sessions: CardConversationDto[]) => (sessions.length ? Math.min(...sessions.map((entry) => entry.createdAt)) : null)

function sum(nodes: TaskNode[]): Record<TaskState, number> {
  const out = { ...EMPTY }
  for (const node of nodes) for (const state of Object.keys(out) as TaskState[]) out[state] += node.byState[state]
  return out
}

/** Par vague d'abord (l'ordre des « bloque ») ; dans une vague, ce qui t'attend, puis ce qui tourne. */
const RANK: Record<TaskState, number> = { review: 0, clarify: 1, in_progress: 2, todo: 3, done: 4 }
function order(a: TaskNode, b: TaskNode): number {
  return (
    a.wave - b.wave ||
    Number(b.asks.length > 0) - Number(a.asks.length > 0) ||
    RANK[a.state] - RANK[b.state] ||
    (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity) ||
    (a.card?.number ?? 0) - (b.card?.number ?? 0)
  )
}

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

/** Les numéros de carte d'un sous-arbre, pour filtrer le journal. */
export function numbersOf(node: TaskNode): Set<number> {
  const out = new Set<number>()
  const walk = (entry: TaskNode) => {
    if (entry.card) out.add(entry.card.number)
    entry.children.forEach(walk)
  }
  walk(node)
  return out
}

export function eventsOf(node: TaskNode, journal: JournalEntryDto[]): JournalEntryDto[] {
  const numbers = numbersOf(node)
  return journal
    .filter((entry) => entry.projectId === node.project.id && (node.card === null || (entry.cardNumber !== null && numbers.has(entry.cardNumber))))
    .sort((a, b) => b.at - a.at)
    .slice(0, 12)
}

/* ------------------------------------------------------------------ factice */

const ACTIVITY = [
  'Edit · {f}', 'Bash · pnpm check:affected', 'Read · {f}', 'Grep · « {w} »', 'Bash · vitest {w}',
  'Agent · Explore « {w} »', 'Write · {f}', 'Bash · git rebase main', 'Bash · gh pr checks',
]
const FILES = ['task-tree.ts', 'milestone-runs.ts', 'CardSheet.tsx', 'mcp-tools.ts', 'pods.ts', 'schema.ts', 'inbox.ts']
const WORDS = ['parentId', 'statusBus', 'blockedBy', 'preview', 'toolchain', 'bwrap']

function hash(text: string): number {
  let value = 0
  for (const char of text) value = (value * 31 + char.charCodeAt(0)) | 0
  return Math.abs(value)
}

/** FACTICE : le serveur n'expose pas encore l'outil en cours d'une session. Change toutes les 20 s. */
export function fakeActivity(sessionId: string, tick: number): string {
  const seed = hash(sessionId) + tick
  return ACTIVITY[seed % ACTIVITY.length]!
    .replace('{f}', FILES[seed % FILES.length]!)
    .replace('{w}', WORDS[seed % WORDS.length]!)
}

/** FACTICE : la session pilote d'une carte qui a des enfants n'existe pas encore. */
export function fakePilot(node: TaskNode, tick: number): string | null {
  if (!node.card || node.children.length === 0 || node.state === 'done') return null
  const review = node.children.find((child) => child.state === 'review')
  const waiting = node.children.find((child) => child.waitingOn.length > 0 && child.state === 'todo')
  const asking = node.children.find((child) => child.asks.length > 0)
  const lines = [
    review ? `attend la CI de #${review.card?.number}, puis la fusionne dans la branche` : null,
    waiting ? `lancera #${waiting.card?.number} dès que #${waiting.waitingOn[0]!.number} sera fusionnée` : null,
    asking ? `t'a fait remonter la question de #${asking.card?.number}` : null,
    'fusionne main dans la branche et relance les tests complets',
  ].filter((line): line is string => line !== null)
  return lines[(hash(node.key) + tick) % lines.length]!
}
