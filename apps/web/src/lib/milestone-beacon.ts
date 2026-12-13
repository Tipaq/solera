import { type Maturity, type MilestoneEntry } from './milestone-model'

/*
 * Le phare des jalons de l'Aperçu (#174, `projet.md` A-3) : le jalon courant en grand,
 * les suivants en file. Pur : `projectSummaries` (`portfolio-overview.ts`) lui passe les jalons.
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

/**
 * L'avancement du jalon (A-3.4) : ses faites sur ses cartes non abandonnées — les mêmes
 * que ses vagues, pour que l'anneau atteigne 100 % quand elles sont toutes cochées.
 */
export function beaconProgress(entry: MilestoneEntry): { done: number; total: number; share: number } {
  const total = entry.children.filter((card) => card.column !== 'abandoned').length
  return { done: entry.done, total, share: total === 0 ? 0 : entry.done / total }
}
