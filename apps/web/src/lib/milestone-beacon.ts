import { DEFAULT_MILESTONE_CONCURRENCY, type AgentKind, type CardDto } from '@solera/protocol'
import { cardState, isOpen, liveSessions, loadedStatus, type CardState, type StatusOf } from './card-state'
import { wavesOf, type Maturity, type MilestoneEntry } from './milestone-model'
import type { LiveState } from './session-state'

/*
 * Le phare des jalons de l'Aperçu (#174, `projet.md` A-3) : le jalon courant en grand,
 * les suivants en file. Pur : `MilestoneBeacon` lui passe les jalons de `useMilestones`.
 */

/** Le rang d'un jalon dans le phare (A-3.3) : ce qui avance d'abord, l'idée en dernier. */
export const MATURITY_RANK: Record<Maturity, number> = {
  launched: 0,
  ready: 1,
  split: 2,
  refine: 3,
  idea: 4,
  delivered: 5,
}

export interface Beacon {
  /** Le premier jalon non livré par rang, puis par numéro. */
  current: MilestoneEntry | null
  /** Ce qui part ensuite : prêts, à régler, et les lancés au-delà du premier. */
  next: MilestoneEntry[]
  /** À affiner et idées. */
  later: MilestoneEntry[]
  delivered: number
}

export function beaconOf(entries: readonly MilestoneEntry[]): Beacon {
  const open = entries
    .filter((entry) => entry.maturity !== 'delivered')
    .sort((a, b) => MATURITY_RANK[a.maturity] - MATURITY_RANK[b.maturity] || a.card.number - b.card.number)
  const [current = null, ...rest] = open
  return {
    current,
    next: rest.filter((entry) => MATURITY_RANK[entry.maturity] <= MATURITY_RANK.split),
    later: rest.filter((entry) => MATURITY_RANK[entry.maturity] > MATURITY_RANK.split),
    delivered: entries.length - open.length,
  }
}

/** Combien de cartes le pilotage fait tourner à la fois ; sans pilotage, le défaut du lancement. */
export function concurrencyOf(entry: MilestoneEntry): number {
  return entry.run?.concurrency ?? DEFAULT_MILESTONE_CONCURRENCY
}

/**
 * L'avancement du jalon (A-3.4) : ses faites sur ses cartes non abandonnées — les mêmes
 * que ses vagues, pour que l'anneau atteigne 100 % quand elles sont toutes cochées.
 */
export function beaconProgress(entry: MilestoneEntry): { done: number; total: number; share: number } {
  const total = entry.children.filter((card) => card.column !== 'abandoned').length
  return { done: entry.done, total, share: total === 0 ? 0 : entry.done / total }
}

/* ------------------------------------------------------------------ vagues */

export interface BeaconWave {
  cards: { card: CardDto; state: CardState }[]
  open: number
  done: number
}

/** Les vagues du jalon (A-3.7), comptées : ce qui reste à faire et ce qui est fait. */
export function beaconWaves(entry: MilestoneEntry): BeaconWave[] {
  return wavesOf(entry.children).map((wave) => {
    const open = wave.filter(isOpen).length
    return { cards: wave.map((card) => ({ card, state: cardState(card) })), open, done: wave.length - open }
  })
}

/** La vague en cours : la première qui a encore du travail ; -1 quand tout est fait. */
export function currentWave(waves: readonly BeaconWave[]): number {
  return waves.findIndex((wave) => wave.open > 0)
}

/* ------------------------------------------------------------------ sessions */

export interface BeaconSession {
  id: string
  agent: AgentKind
  tone: Extract<LiveState, 'working' | 'awaiting'>
  cardNumber: number
  /** Le titre de sa carte : la session se nomme par ce qu'elle fait. */
  title: string
}

const toneOf = (status: string) => (status === 'awaiting_input' ? ('awaiting' as const) : ('working' as const))

/**
 * Les sessions vivantes du jalon (A-3.6) : son affinage, celles de la carte-jalon, puis
 * celles de ses cartes, dans leur ordre. La session d'affinage n'est pas rattachée à la
 * carte : son CLI vient de la liste des conversations (`agents`), et sans lui elle ne se
 * montre pas.
 */
export function beaconSessions(
  entry: MilestoneEntry,
  statusOf: StatusOf = loadedStatus,
  agents: ReadonlyMap<string, AgentKind> = new Map(),
): BeaconSession[] {
  const { card } = entry
  const sessions: BeaconSession[] = []
  const refinement = card.refinement
  const agent = refinement ? agents.get(refinement.conversationId) : undefined
  if (refinement && agent && !card.conversations.some((session) => session.id === refinement.conversationId)) {
    const status = statusOf({ id: refinement.conversationId, status: refinement.status })
    if (status === 'running' || status === 'awaiting_input') {
      sessions.push({ id: refinement.conversationId, agent, tone: toneOf(status), cardNumber: card.number, title: card.title })
    }
  }
  for (const owner of [card, ...entry.children]) {
    for (const session of liveSessions(owner, statusOf)) {
      sessions.push({ id: session.id, agent: session.agent, tone: toneOf(statusOf(session)), cardNumber: owner.number, title: owner.title })
    }
  }
  return sessions
}
