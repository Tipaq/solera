import { Cron } from 'croner'
import { z } from 'zod'
import { agentConfigSchema, type AgentConfig } from './agent-config.js'
import { cronScheduleSchema } from './app-settings.js'
import { agentKindSchema, type AgentKind } from './events.js'
import type { TaskGrantDto } from './task-grants.js'

/**
 * Tâches planifiées : un prompt que le daemon rejoue à cadence fixe, chaque tir dans
 * une session neuve.
 *
 * Les bornes sont ici plutôt que dans le serveur parce que le formulaire les affiche et
 * que l'outil MCP `schedule_task` doit refuser la même chose que la route.
 */

/** En deçà, un tir n'a pas fini que le suivant arrive : c'est une boucle, pas une tâche. */
export const MIN_SCHEDULE_INTERVAL_MINUTES = 1
/** Un an : au-delà, c'est une date qu'on veut, pas un intervalle. */
export const MAX_SCHEDULE_INTERVAL_MINUTES = 366 * 24 * 60

export const MIN_SCHEDULE_DURATION_MINUTES = 1
export const MAX_SCHEDULE_DURATION_MINUTES = 24 * 60
/** Assez pour un audit, trop peu pour qu'un agent égaré coûte une nuit. */
export const DEFAULT_SCHEDULE_DURATION_MINUTES = 30
/**
 * Délai de refus d'une session autonome (D15, #687) : une demande restée sans réponse
 * au-delà est refusée, et le run s'arrête. Réglable par tâche, plafonné par sa durée
 * maximale ; une session déléguée (pilotage, `start_session`, revue) prend le défaut.
 */
export const DEFAULT_REPLY_TIMEOUT_MINUTES = 15
export const MIN_REPLY_TIMEOUT_MINUTES = 1
export const MAX_REPLY_TIMEOUT_MINUTES = MAX_SCHEDULE_DURATION_MINUTES

/** Le délai de refus d'un tir : celui de sa tâche, jamais au-delà de sa durée maximale. */
export function effectiveReplyTimeoutMinutes(task: { replyTimeoutMinutes: number; maxDurationMinutes: number }): number {
  return Math.min(task.replyTimeoutMinutes, task.maxDurationMinutes)
}

export const MAX_SCHEDULE_NAME_CHARS = 120
/** Même plafond qu'une mission de `start_session` : au-delà, un fichier que le prompt cite. */
export const MAX_SCHEDULE_PROMPT_CHARS = 20000

/**
 * Vérification avant le tour : un script que le daemon joue avant d'ouvrir la session,
 * pour ne réveiller le LLM que quand il y a quelque chose à faire.
 *
 * Le contrat tient dans le code de sortie : `0` lance le tour, `CHECK_SKIP_EXIT_CODE`
 * l'écarte sans session, tout autre code est une erreur. Un code dédié au « rien à
 * faire » plutôt que `1` : un script qui plante sort souvent en 1, et sa panne passerait
 * pour un « rien de neuf » silencieux.
 */
export const CHECK_SKIP_EXIT_CODE = 10
export const MAX_CHECK_SCRIPT_CHARS = 20000
export const MIN_CHECK_TIMEOUT_SECONDS = 5
export const DEFAULT_CHECK_TIMEOUT_SECONDS = 120
export const MAX_CHECK_TIMEOUT_SECONDS = 1800
/** Ce que la sortie standard peut apporter au prompt ; au-delà, elle est tronquée. */
export const MAX_CHECK_OUTPUT_CHARS = 20000

/**
 * Les fins de ligne d'un script, ramenées à `\n`.
 *
 * Un `\r` n'a rien à faire dans un script shell — il casse `/bin/sh` en fin de ligne —
 * et l'éditeur du formulaire, CodeMirror, le convertit de lui-même. Laissé en base, il
 * ferait diverger le texte affiché du texte enregistré : un simple « Enregistrer »
 * renverrait un script « changé », que l'interface validerait sans que personne l'ait relu.
 */
export function normalizeCheckScript(script: string): string {
  return script.replace(/\r\n?/g, '\n')
}

/** Vide ou null retire la vérification : un champ vidé dans le formulaire veut dire « aucune ». */
export const checkScriptSchema = z
  .string()
  .max(MAX_CHECK_SCRIPT_CHARS)
  .nullable()
  .transform((value) => (value && value.trim() ? normalizeCheckScript(value) : null))
export const checkTimeoutSchema = z.number().int().min(MIN_CHECK_TIMEOUT_SECONDS).max(MAX_CHECK_TIMEOUT_SECONDS)

/**
 * Quand une tâche tire.
 *
 * Trois formes et non le seul motif cron : « toutes les 6 heures » se compte depuis le
 * dernier tir, ce qu'un motif ne sait pas dire, et une date unique n'a pas de motif du
 * tout. Les heures d'un motif se lisent dans le fuseau du serveur.
 */
export const scheduleCadenceSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('interval'),
    minutes: z.number().int().min(MIN_SCHEDULE_INTERVAL_MINUTES).max(MAX_SCHEDULE_INTERVAL_MINUTES),
  }),
  z.object({ kind: z.literal('cron'), expression: cronScheduleSchema }),
  z.object({ kind: z.literal('once'), at: z.number().int().positive() }),
])
export type ScheduleCadence = z.infer<typeof scheduleCadenceSchema>

/**
 * Où s'ouvre la session d'un tir : `root`, à la racine du projet ; `new`, dans un
 * worktree neuf, sur une branche à lui. Le confinement est un réglage à part (`confined`) :
 * on peut tourner confiné à la racine comme dans un worktree.
 */
export const scheduleWorktreeModeSchema = z.enum(['root', 'new'])
export type ScheduleWorktreeMode = z.infer<typeof scheduleWorktreeModeSchema>

/**
 * Ce que vise une tâche, et donc où ses tirs s'ouvrent : `project`, à la racine de son
 * projet (ou dans un worktree neuf) ; `vault`, dans le vault du Savoir ; `instance`,
 * dans le dossier de données de Solera ; `none`, dans un dossier vide à chaque fil,
 * comme un fil libre.
 *
 * `project` si et seulement si la tâche a un projet. Hors projet, ni worktree neuf ni
 * confinement : il n'y a pas de dépôt où ouvrir l'un, ni d'environnement de projet
 * pour l'autre.
 */
export const scheduleScopeSchema = z.enum(['project', 'vault', 'instance', 'none'])
export type ScheduleScope = z.infer<typeof scheduleScopeSchema>

/**
 * Les portées qui ont un dossier à elles hors de tout projet : le vault, le dossier de
 * données. C'est aussi le lieu d'un fil qu'elles ouvrent (`conversations.place`).
 */
export type SchedulePlace = Extract<ScheduleScope, 'vault' | 'instance'>

/** Le lieu d'une portée, ou null : un projet a sa racine, `none` un dossier vide par fil. */
export function schedulePlaceOf(scope: ScheduleScope): SchedulePlace | null {
  return scope === 'vault' || scope === 'instance' ? scope : null
}

/** Où créer une tâche, ou essayer un script, depuis la page Planifiées : la portée, et son projet pour `project`. */
const scheduleTargetShape = {
  scope: scheduleScopeSchema,
  projectId: z.string().min(1).optional(),
}

function refineTarget(target: { scope: ScheduleScope; projectId?: string }, ctx: z.RefinementCtx): void {
  if ((target.scope === 'project') !== (target.projectId !== undefined)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['projectId'], message: 'A project is given for the project scope, and only for it.' })
  }
}

/**
 * Sort d'un tir qui arrive pendant que le précédent tourne encore : `skip` le laisse
 * passer, `wait` le fait partir dès que la place est libre. Jamais deux en parallèle :
 * ils travailleraient le même arbre.
 */
export const scheduleOverlapPolicySchema = z.enum(['skip', 'wait'])
export type ScheduleOverlapPolicy = z.infer<typeof scheduleOverlapPolicySchema>

/** `fresh` : une session neuve par tir. Le mode continu viendra s'ajouter ici. */
export const scheduleExecutionModeSchema = z.enum(['fresh'])
export type ScheduleExecutionMode = z.infer<typeof scheduleExecutionModeSchema>

/** `checking` : la vérification tourne, ou la session démarre juste derrière elle. */
export const scheduleRunStatusSchema = z.enum(['checking', 'running', 'succeeded', 'failed', 'timed_out', 'skipped'])
export type ScheduleRunStatus = z.infer<typeof scheduleRunStatusSchema>

export type ScheduleRunTrigger = 'schedule' | 'manual'

export const createScheduledTaskBodySchema = z.object({
  /** La nature, pour le contrat unique `/api/actions` ; les alias `/api/schedules` l'omettent. */
  type: z.literal('agent').optional(),
  name: z.string().trim().min(1).max(MAX_SCHEDULE_NAME_CHARS),
  agent: agentKindSchema,
  config: agentConfigSchema,
  prompt: z.string().trim().min(1).max(MAX_SCHEDULE_PROMPT_CHARS),
  /** Null : la tâche ne part qu'à la demande, et `onDemand` doit alors être vrai. */
  cadence: scheduleCadenceSchema.nullable(),
  /** Un bouton la lance d'un clic. Au moins l'un des deux : à la demande, ou une cadence. */
  onDemand: z.boolean().default(true),
  worktreeMode: scheduleWorktreeModeSchema.default('root'),
  overlapPolicy: scheduleOverlapPolicySchema.default('skip'),
  /** Tirs confinés ou non (#146) ; null : le réglage du projet, relu à chaque tir. */
  confined: z.boolean().nullable().default(null),
  maxDurationMinutes: z
    .number()
    .int()
    .min(MIN_SCHEDULE_DURATION_MINUTES)
    .max(MAX_SCHEDULE_DURATION_MINUTES)
    .default(DEFAULT_SCHEDULE_DURATION_MINUTES),
  /** Une demande sans réponse au-delà est refusée et le tir s'arrête ; plafonné par `maxDurationMinutes`. */
  replyTimeoutMinutes: z
    .number()
    .int()
    .min(MIN_REPLY_TIMEOUT_MINUTES)
    .max(MAX_REPLY_TIMEOUT_MINUTES)
    .default(DEFAULT_REPLY_TIMEOUT_MINUTES),
  enabled: z.boolean().default(true),
  checkScript: checkScriptSchema.default(null),
  checkTimeoutSeconds: checkTimeoutSchema.default(DEFAULT_CHECK_TIMEOUT_SECONDS),
})

export type CreateScheduledTaskBody = z.infer<typeof createScheduledTaskBodySchema>

/**
 * Création depuis la page Planifiées (`POST /api/schedules`) : le même corps, plus la
 * portée. La portée ne se modifie pas ensuite, comme la nature d'une action.
 */
export const createScopedScheduledTaskBodySchema = createScheduledTaskBodySchema
  .extend(scheduleTargetShape)
  .superRefine(refineTarget)

/** Tout est facultatif : la pause n'envoie que `enabled`. */
export const updateScheduledTaskBodySchema = z
  .object({
    name: z.string().trim().min(1).max(MAX_SCHEDULE_NAME_CHARS),
    agent: agentKindSchema,
    config: agentConfigSchema,
    prompt: z.string().trim().min(1).max(MAX_SCHEDULE_PROMPT_CHARS),
    cadence: scheduleCadenceSchema.nullable(),
    onDemand: z.boolean(),
    worktreeMode: scheduleWorktreeModeSchema,
    overlapPolicy: scheduleOverlapPolicySchema,
    confined: z.boolean().nullable(),
    maxDurationMinutes: z
      .number()
      .int()
      .min(MIN_SCHEDULE_DURATION_MINUTES)
      .max(MAX_SCHEDULE_DURATION_MINUTES),
    replyTimeoutMinutes: z
      .number()
      .int()
      .min(MIN_REPLY_TIMEOUT_MINUTES)
      .max(MAX_REPLY_TIMEOUT_MINUTES),
    enabled: z.boolean(),
    checkScript: checkScriptSchema,
    checkTimeoutSeconds: checkTimeoutSchema,
  })
  .partial()

/**
 * Essai d'un script sans rien lancer, tel qu'il est dans le formulaire, avant même
 * d'être enregistré. `taskId` le joue sur une copie de l'état de cette tâche ; sans
 * lui, sur un état vide, comme un premier tir.
 */
export const testScheduleCheckBodySchema = z.object({
  script: z.string().min(1).max(MAX_CHECK_SCRIPT_CHARS).transform(normalizeCheckScript),
  timeoutSeconds: checkTimeoutSchema.default(DEFAULT_CHECK_TIMEOUT_SECONDS),
  taskId: z.string().optional(),
})

/** L'essai depuis la page Planifiées (`POST /api/schedules/check-test`), joué où la portée tourne. */
export const testScopedScheduleCheckBodySchema = testScheduleCheckBodySchema
  .extend(scheduleTargetShape)
  .superRefine(refineTarget)

/**
 * Validation du script proposé par un agent. Le texte relu est renvoyé : s'il a changé
 * entre l'affichage et le clic, on refuse plutôt que de valider ce qu'on n'a pas lu.
 */
export const approveScheduleCheckBodySchema = z.object({
  script: z.string().min(1).max(MAX_CHECK_SCRIPT_CHARS),
})

/** « Lancer maintenant », avec ou sans la vérification. */
export const runScheduleBodySchema = z.object({ skipCheck: z.boolean().default(false) }).default({})

/** Verdict tiré du code de sortie : la seule chose que le daemon interprète. */
export type ScheduleCheckVerdict = 'launch' | 'skip' | 'error'

export interface ScheduleCheckResultDto {
  verdict: ScheduleCheckVerdict
  /** Null quand le script n'a pas fini : délai dépassé, ou impossible à lancer. */
  exitCode: number | null
  timedOut: boolean
  /** Ce que le prompt reçoit, tronqué à `MAX_CHECK_OUTPUT_CHARS`. */
  stdout: string
  stderr: string
  durationMs: number
}

/** Ce que la vérification a donné pour un tir. */
export interface ScheduledRunCheckDto {
  exitCode: number | null
  stdout: string
  stderr: string
  durationMs: number
}

export interface ScheduledRunDto {
  id: string
  taskId: string
  /** Null quand le tir n'a rien lancé, ou que son fil a été supprimé depuis. */
  conversationId: string | null
  trigger: ScheduleRunTrigger
  status: ScheduleRunStatus
  scheduledFor: number
  startedAt: number
  finishedAt: number | null
  error: string | null
  /** Null quand le tir n'a pas joué de vérification. */
  check: ScheduledRunCheckDto | null
}

/** La vérification d'une tâche, telle que l'interface la montre et la fait valider. */
export interface ScheduledTaskCheckDto {
  script: string
  timeoutSeconds: number
  /** Faux tant qu'un script écrit par un agent n'a pas été relu : les tirs sont écartés. */
  approved: boolean
  /** Conversation de l'agent qui l'a proposé ; null quand il vient de l'interface. */
  proposedBy: string | null
}

export interface ScheduledTaskDto {
  /** Discriminant du contrat unique `/api/actions` (voir `ActionDto`). */
  type: 'agent'
  id: string
  /** Null quand la tâche ne vise aucun projet : portée `vault`, `instance` ou `none`. */
  projectId: string | null
  /** Où ses tirs s'ouvrent ; `project` si et seulement si `projectId` est donné. */
  scope: ScheduleScope
  userId: string
  name: string
  agent: AgentKind
  config: AgentConfig
  prompt: string
  /** Null : la tâche ne part qu'à la demande. */
  cadence: ScheduleCadence | null
  /**
   * Un bouton la lance d'un clic ; vrai pour toute tâche sans cadence. Faux, la tâche
   * n'a pas de bouton, mais « Lancer maintenant » reste permis : c'est un essai.
   */
  onDemand: boolean
  worktreeMode: ScheduleWorktreeMode
  executionMode: ScheduleExecutionMode
  overlapPolicy: ScheduleOverlapPolicy
  /** Tirs confinés ou non (#146) ; null : le réglage du projet. */
  confined: boolean | null
  maxDurationMinutes: number
  /** Délai de refus d'une demande sans réponse ; plafonné au tir par `maxDurationMinutes`. */
  replyTimeoutMinutes: number
  enabled: boolean
  lastRunAt: number | null
  /** Null quand plus rien n'est prévu : en pause, sans cadence, ou ponctuelle déjà tirée. */
  nextRunAt: number | null
  createdAt: number
  updatedAt: number
  /** Les derniers tirs, du plus récent au plus ancien. */
  runs: ScheduledRunDto[]
  /** Le script joué avant chaque tour ; null sans vérification. */
  check: ScheduledTaskCheckDto | null
  /** Les « toujours autoriser » gardés sur la tâche (#689), du plus ancien au plus récent. */
  grants: TaskGrantDto[]
}

/**
 * Prochain tir d'une cadence après `after`, ou null s'il n'y en a plus.
 *
 * Partagé entre le daemon, qui arme, et le formulaire, qui montre ce qu'il va armer :
 * deux calculs finiraient par annoncer une heure et tirer à une autre.
 *
 * `lastRunAt` ne sert qu'à l'intervalle, qui se compte depuis le tir précédent. Sans
 * lui, le premier tir attend un intervalle entier : une tâche « toutes les 6 heures »
 * qui partirait à la création surprendrait, et « lancer maintenant » existe pour ça.
 *
 * `timeZone` ne sert qu'au motif cron. Le daemon l'omet : il lit le motif à son heure.
 * L'interface passe celle du serveur (`InstanceInfo.timeZone`) : à l'heure du
 * navigateur, l'aperçu annoncerait un 9 h qui n'est pas celui où la tâche partira.
 */
export function nextScheduleRun(
  cadence: ScheduleCadence,
  after: number,
  lastRunAt: number | null = null,
  timeZone?: string,
): number | null {
  if (cadence.kind === 'once') return cadence.at > after ? cadence.at : null
  if (cadence.kind === 'interval') {
    const step = cadence.minutes * 60_000
    const next = (lastRunAt ?? after) + step
    // Un daemon resté arrêté plusieurs intervalles ne rattrape pas les tirs manqués.
    return next > after ? next : after + step
  }
  try {
    return new Cron(cadence.expression, { paused: true, timezone: timeZone }).nextRun(new Date(after))?.getTime() ?? null
  } catch {
    return null
  }
}

/**
 * Les `count` prochains tirs d'une cadence après `after`, du plus proche au plus loin :
 * de quoi remplir l'aperçu « Prochains passages » et son mois, avec la même règle que
 * le daemon.
 */
export function upcomingScheduleRuns(
  cadence: ScheduleCadence,
  after: number,
  count: number,
  options: { lastRunAt?: number | null; timeZone?: string } = {},
): number[] {
  const runs: number[] = []
  let next = nextScheduleRun(cadence, after, options.lastRunAt ?? null, options.timeZone)
  while (next !== null && runs.length < count) {
    runs.push(next)
    // Chaque tir compte comme le précédent du suivant : c'est ainsi que l'intervalle avance.
    next = nextScheduleRun(cadence, next, next, options.timeZone)
  }
  return runs
}
