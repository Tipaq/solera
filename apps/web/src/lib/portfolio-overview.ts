import type { CardDto, JournalEntryDto, CardRunDto, ProjectDto } from '@solera/protocol'
import type { LiveState } from './session-state'
import { beaconOf, beaconProgress } from './milestone-beacon'
import { horizonOf } from './milestone-model'
import { openLeafCount } from './place'

/** Le jalon en cours d'un projet, tel que sa carte le montre. */
export interface SummaryMilestone {
  number: number
  title: string
  done: number
  total: number
  dueAt: number | null
}

/** La carte d'un projet (PF-10). */
export interface ProjectSummary {
  project: ProjectDto
  /** Ses sessions qui attendent une réponse ou se sont arrêtées en erreur. */
  waiting: number
  /** Ses sessions vivantes : qui travaillent, attendent ou sont en erreur. */
  live: number
  /** Ses cartes ouvertes, feuilles seulement : le compte de l'onglet Tableau. */
  open: number
  milestone: SummaryMilestone | null
  /** Son dernier événement du journal, null s'il n'en a pas dans la fenêtre. */
  lastAt: number | null
}

export interface SummarySources {
  projects: readonly ProjectDto[]
  cards: readonly CardDto[]
  /** Les jalons lancés des projets : un jalon lancé passe devant un jalon prêt, comme au phare. */
  runs: readonly CardRunDto[]
  /** Les sessions des projets, avec leur ton ; null : au repos. */
  sessions: readonly { projectId: string; tone: LiveState | null }[]
  /** Les entrées du journal, tous projets, la plus récente d'abord ou non. */
  events: readonly Pick<JournalEntryDto, 'projectId' | 'at'>[]
}

/**
 * Le jalon en cours : celui que le phare de l'Aperçu du projet met en grand (#174). Les
 * demandes ouvertes n'y changent rien : elles ne jouent pas sur la maturité.
 */
function currentMilestone(cards: readonly CardDto[], runs: readonly CardRunDto[]): SummaryMilestone | null {
  const { current } = beaconOf(horizonOf({ cards, runs, requests: new Map() }))
  if (!current) return null
  const { done, total } = beaconProgress(current)
  return { number: current.card.number, title: current.card.title, done, total, dueAt: current.card.dueAt }
}

/**
 * Une carte par projet, triées par ce qui réclame Tim : le plus de sessions qui
 * attendent, puis le plus de sessions vivantes, puis l'activité la plus récente, puis
 * le nom.
 */
export function projectSummaries({ projects, cards, runs, sessions, events }: SummarySources): ProjectSummary[] {
  return projects
    .map((project): ProjectSummary => {
      const mine = cards.filter((entry) => entry.projectId === project.id)
      const tones = sessions.filter((entry) => entry.projectId === project.id && entry.tone !== null)
      const lastAt = events.reduce<number | null>(
        (max, entry) => (entry.projectId === project.id && (max === null || entry.at > max) ? entry.at : max),
        null,
      )
      return {
        project,
        waiting: tones.filter((entry) => entry.tone !== 'working').length,
        live: tones.length,
        open: openLeafCount(mine),
        milestone: currentMilestone(mine, runs),
        lastAt,
      }
    })
    .sort(
      (a, b) =>
        b.waiting - a.waiting ||
        b.live - a.live ||
        (b.lastAt ?? 0) - (a.lastAt ?? 0) ||
        a.project.name.localeCompare(b.project.name),
    )
}
