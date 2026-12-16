import type {
  AgentConfig,
  AgentKind,
  ScheduleCadence,
  ScheduleOverlapPolicy,
  ScheduleScope,
  ScheduleWorktreeMode,
} from '@solera/protocol'
import { useInstance } from './instance'

export interface ScheduleInput {
  name: string
  agent: AgentKind
  config: AgentConfig
  prompt: string
  /** Null : la tâche ne part qu'à la demande, et `onDemand` doit être vrai. */
  cadence: ScheduleCadence | null
  /** Absent : vrai à la création, inchangé à la modification. */
  onDemand?: boolean
  /** Absent : à la racine du projet à la création, inchangé à la modification. */
  worktreeMode?: ScheduleWorktreeMode
  overlapPolicy: ScheduleOverlapPolicy
  /** Tirs confinés ou non (#146) ; null : le réglage du projet. */
  confined: boolean | null
  maxDurationMinutes: number
  /** Délai de refus d'une demande sans réponse ; absent : 15 min à la création, inchangé ensuite. */
  replyTimeoutMinutes?: number
  /** Null retire la vérification. */
  checkScript?: string | null
  checkTimeoutSeconds?: number
}

/**
 * Le fuseau où le serveur lit un motif cron : celui où l'aperçu d'une planification
 * calcule et affiche ses passages (`nextScheduleRun`, `formatDateTime` de `format.ts`).
 *
 * Celui du navigateur tant que l'instance n'est pas chargée, ou qu'un serveur plus
 * ancien que l'interface ne le donne pas : c'était l'aperçu d'avant.
 */
export function useServerTimeZone(): string {
  const { data } = useInstance()
  return data?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
}

/**
 * Où créer une tâche d'agent depuis l'onglet Actions : un projet, le vault (Savoir),
 * l'instance (réservée aux administrateurs) ou nulle part. Hors projet, ni worktree neuf
 * ni confinement.
 */
export type ScheduleTarget = { scope: 'project'; projectId: string } | { scope: Exclude<ScheduleScope, 'project'> }
