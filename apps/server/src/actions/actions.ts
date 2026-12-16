import { createHash, randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { and, asc, count, eq, inArray, isNull } from 'drizzle-orm'
import { actions, asCommandAction, conversations, projects, worktrees, type Db, type CommandActionRow } from '@solera/db'
import {
  DEFAULT_ACTION_SCHEDULE_DURATION_MINUTES,
  DEFAULT_REPLY_TIMEOUT_MINUTES,
  MAX_ACTIONS_PER_PROJECT,
  MAX_TRY_TITLE_CHARS,
  nextScheduleRun,
  scheduleCadenceSchema,
  resolveActionUrl,
  type ActionPlacement,
  type ActionRunDto,
  type ActionRunTrigger,
  type CreateProjectActionBody,
  type ProjectActionDto,
  type ProjectActionRunResult,
  type ProjectActionSchedule,
  type ProjectActionServiceState,
  type ScheduleCadence,
  type ServiceActionControl,
  type TerminalDto,
  type UpdateProjectActionBody,
  isConfined,
} from '@solera/protocol'
import type { Config } from '../config.js'
import { HttpError, badRequest, conflict, notFound } from '../http/errors.js'
import { shellQuote } from '../platform/shells.js'
import { systemdUnits, type ServiceUnits, type ServiceUnitState } from '../services/apps.js'
import { processOrigins } from '../services/origins.js'
import type { TerminalCommand, TerminalManager } from '../terminals/terminal-manager.js'
import type { Environments } from '../environments/environments.js'
import type { EnvironmentProvider } from '../environments/provider.js'
import { hostEnvironment } from '../environments/host.js'
import { closeOrphanRuns, finishRun, latestRuns, startRun } from './runs.js'
import { readGitHead } from '../git.js'
import { ServedReader, treeOf, type ProjectTree } from './served.js'

/**
 * Actions de projet : stockage, et exécution dans un terminal ou une unité systemd.
 *
 * Partagé entre les routes et les demandes des agents (`register_action`,
 * `run_action`) : les deux doivent refuser la même chose, et un agent ne doit pas
 * pouvoir faire passer pour relue une commande qu'il vient d'écrire.
 */

/**
 * Nom d'unité tiré de l'identifiant seul : renommer l'action ne perd pas l'unité qui
 * tourne. Une instance par worktree ajoute la clé de son arbre (`treeKey`).
 */
export function actionUnit(actionId: string, treeKey?: string): string {
  return treeKey ? `${instancePrefix(actionId)}${treeKey}.service` : `solera-app-action-${actionId.slice(0, 8)}.service`
}

/** Le début du nom des instances d'une action, une par arbre. */
const instancePrefix = (actionId: string) => `solera-app-action-${actionId.slice(0, 8)}-`

/** La clé d'arbre d'une instance de l'action, relue dans son nom ; null pour une autre unité. */
function instanceKey(actionId: string, unit: string): string | null {
  const prefix = instancePrefix(actionId)
  return unit.startsWith(prefix) && unit.endsWith('.service') ? unit.slice(prefix.length, -'.service'.length) : null
}

/** La clé d'un worktree Solera dans le nom d'une instance. */
const worktreeKey = (worktreeId: string) => worktreeId.slice(0, 8)

/**
 * La clé d'un arbre dans le nom d'une instance : `root`, le début de l'id d'un worktree
 * Solera, ou une empreinte du chemin pour un dossier qu'aucun des deux ne contient.
 */
function treeKey(base: string, tree: ProjectTree | null): string {
  if (tree?.root) return 'root'
  if (tree?.worktreeId) return worktreeKey(tree.worktreeId)
  // `p` : hors de l'hexadécimal d'un id de worktree, pour ne pas s'y confondre.
  return `p${createHash('sha1').update(base).digest('hex').slice(0, 8)}`
}

/**
 * Un port que rien n'écoute, donné à une instance dans `PORT`. Pris au système, hors de
 * ceux déjà donnés : une instance qui démarre n'écoute pas encore le sien.
 */
async function freePort(taken: ReadonlySet<number>): Promise<number> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const port = await new Promise<number>((resolve, reject) => {
      const server = createServer()
      server.unref()
      server.once('error', reject)
      server.listen(0, () => {
        const address = server.address()
        server.close(() => (address && typeof address === 'object' ? resolve(address.port) : reject(new Error('no port'))))
      })
    })
    if (!taken.has(port)) return port
  }
  throw conflict('action_no_free_port', 'No free port for this instance.')
}

/**
 * Le terminal de lecture du journal d'un service se range sous cette clé, à part de
 * l'action ; une instance par worktree a le sien.
 */
const logsKey = (actionId: string, instance: string | null = null) => `${actionId}:logs${instance ? `:${instance}` : ''}`

/** Ce qu'une commande laisse de côté dans la table fusionnée : les colonnes d'une session d'agent. */
const COMMAND_ROW_DEFAULTS = {
  type: 'command',
  scope: 'project',
  userId: null,
  agent: null,
  config: null,
  prompt: null,
  worktreeMode: 'root',
  executionMode: 'fresh',
  overlapPolicy: 'skip',
  confined: null,
  replyTimeoutMinutes: DEFAULT_REPLY_TIMEOUT_MINUTES,
  checkScript: null,
  checkTimeoutSeconds: 120,
  checkApprovedAt: null,
  checkProposedBy: null,
} as const

export function listActionRows(db: Db, projectIds: string[]): CommandActionRow[] {
  if (projectIds.length === 0) return []
  return db
    .select()
    .from(actions)
    .where(and(inArray(actions.projectId, projectIds), eq(actions.type, 'command')))
    .orderBy(asc(actions.createdAt))
    .all()
    .map(asCommandAction)
}

export function loadAction(db: Db, actionId: string): CommandActionRow {
  const row = db
    .select()
    .from(actions)
    .where(and(eq(actions.id, actionId), eq(actions.type, 'command')))
    .get()
  if (!row) throw notFound('action_not_found', 'Action not found.')
  return asCommandAction(row)
}

const SERVICE_RUNNING = ['active', 'activating', 'reloading']

/** Ce qu'une personne vient de relire : la relecture suivante s'y comparera. */
function reviewed(
  row: Pick<CommandActionRow, 'kind' | 'command' | 'subdir' | 'url' | 'cadence' | 'placement' | 'pinnedBranch' | 'stopCadence'>,
  at: number,
) {
  return {
    approvedAt: at,
    approvedKind: row.kind,
    approvedCommand: row.command,
    approvedSubdir: row.subdir,
    approvedUrl: row.url,
    approvedCadence: row.cadence,
    approvedPlacement: row.placement,
    approvedPinnedBranch: row.pinnedBranch,
    approvedStopCadence: row.stopCadence,
  }
}

/**
 * Le placement et sa branche, tels qu'ils s'écrivent : une tâche suit toujours, une
 * branche fixée ne vaut que pour `branch`, qui ne va pas sans elle ; une instance par
 * arbre écoute sur son propre port, que son lien doit pouvoir dire.
 */
function placed(
  kind: CommandActionRow['kind'],
  placement: ActionPlacement,
  pinnedBranch: string | null | undefined,
  url: string | null,
) {
  if (kind === 'task') return { placement: 'follow' as const, pinnedBranch: null }
  if (placement === 'per-worktree' && url && !url.includes('{port}')) {
    throw badRequest('action_url_needs_port', 'One instance per worktree needs {port} in its link.', { token: '{port}' })
  }
  if (placement !== 'branch') return { placement, pinnedBranch: null }
  if (!pinnedBranch) throw badRequest('action_branch_required', 'Choose the branch this service always runs on.')
  return { placement, pinnedBranch }
}

const neverReviewed = {
  approvedAt: null,
  approvedKind: null,
  approvedCommand: null,
  approvedSubdir: null,
  approvedUrl: null,
  approvedCadence: null,
  approvedPlacement: null,
  approvedPinnedBranch: null,
  approvedStopCadence: null,
}

export function readActionCadence(raw: string | null): ScheduleCadence | null {
  return raw === null ? null : scheduleCadenceSchema.parse(JSON.parse(raw))
}

/**
 * Le prochain tir, ou l'erreur qui dit pourquoi il n'y en a pas : une commande planifiée
 * active qui ne partira jamais doit être refusée à l'écriture, pas découverte en silence.
 */
function armedAt(cadence: ScheduleCadence | null, enabled: boolean, lastRunAt: number | null): number | null {
  if (!cadence || !enabled) return null
  const next = nextScheduleRun(cadence, Date.now(), lastRunAt)
  if (next === null) throw badRequest('schedule_never_fires', 'This schedule has no upcoming run.')
  return next
}

/**
 * Le prochain arrêt d'un service planifié. Un arrêt qui ne viendra plus n'est pas refusé :
 * le service tourne alors jusqu'à ce qu'on l'arrête, comme sans cadence d'arrêt.
 */
function stopArmedAt(stopCadence: ScheduleCadence | null, enabled: boolean, now = Date.now()): number | null {
  return stopCadence && enabled ? nextScheduleRun(stopCadence, now, null) : null
}

/** Ce qu'une action doit tenir une fois écrite, quel que soit le chemin qui l'écrit. */
function assertRunnable(row: Pick<CommandActionRow, 'kind' | 'cadence' | 'stopCadence' | 'onDemand'>): void {
  if (row.stopCadence !== null && row.kind !== 'service') {
    throw badRequest('action_stop_service_only', 'Only a service stops on a schedule.')
  }
  if (!row.onDemand && row.cadence === null) {
    throw badRequest('action_never_runs', 'On demand, scheduled, or both.')
  }
}

/** `agentConversationId` null : créée depuis l'interface, donc relue d'office. */
export function createAction(
  db: Db,
  projectId: string,
  body: CreateProjectActionBody,
  agentConversationId: string | null,
): CommandActionRow {
  const existing = db
    .select({ n: count() })
    .from(actions)
    .where(and(eq(actions.projectId, projectId), eq(actions.type, 'command')))
    .get()
  if ((existing?.n ?? 0) >= MAX_ACTIONS_PER_PROJECT) {
    throw conflict('too_many_actions', `At most ${MAX_ACTIONS_PER_PROJECT} actions per project.`, {
      max: MAX_ACTIONS_PER_PROJECT,
    })
  }
  const now = Date.now()
  const schedule = body.schedule ?? null
  const fields = {
    kind: body.kind,
    command: body.command,
    subdir: body.subdir || null,
    url: body.url || null,
    cadence: schedule ? JSON.stringify(schedule.cadence) : null,
  }
  const stopCadence = schedule?.stopCadence ?? null
  const scheduleEnabled = schedule ? (schedule.enabled ?? true) : false
  const where = placed(body.kind, body.placement ?? 'follow', body.pinnedBranch, fields.url)
  const stop = stopCadence ? JSON.stringify(stopCadence) : null
  const row: CommandActionRow = {
    ...COMMAND_ROW_DEFAULTS,
    id: randomUUID(),
    projectId,
    label: body.label,
    description: body.description || null,
    ...fields,
    ...where,
    ...(agentConversationId ? neverReviewed : reviewed({ ...fields, ...where, stopCadence: stop }, now)),
    onDemand: body.onDemand ?? true,
    scheduleEnabled,
    scheduleMaxMinutes: schedule?.maxDurationMinutes ?? DEFAULT_ACTION_SCHEDULE_DURATION_MINUTES,
    lastScheduledAt: null,
    nextRunAt: armedAt(schedule?.cadence ?? null, scheduleEnabled, null),
    stopCadence: stop,
    nextStopAt: stopArmedAt(stopCadence, scheduleEnabled, now),
    agentConversationId,
    createdAt: now,
    updatedAt: now,
  }
  assertRunnable(row)
  db.insert(actions).values(row).run()
  return row
}

/**
 * Une modification par l'interface vaut relecture. Par un agent, elle remet l'action
 * en `proposed` dès qu'elle touche à ce qui s'exécute : renommer un bouton ne change
 * rien au risque, changer sa commande si. Ce qui avait été relu reste noté, pour
 * montrer l'écart et y revenir au refus.
 *
 * La cadence compte avec ce qui s'exécute : une commande planifiée part sans clic, et
 * un agent qui en planifie une, ou en reprend une en pause, la ferait tourner sans que
 * personne l'ait vue. La pause, elle, ne lance rien. Le placement d'un service et son
 * arrêt aussi (#260), posé, changé ou retiré tant que la cadence reste.
 */
export function updateAction(
  db: Db,
  row: CommandActionRow,
  patch: UpdateProjectActionBody,
  agentConversationId: string | null,
): CommandActionRow {
  const cadence =
    patch.schedule === undefined
      ? row.cadence
      : patch.schedule === null
        ? null
        : patch.schedule.cadence
          ? JSON.stringify(patch.schedule.cadence)
          : row.cadence
  // L'arrêt suit la cadence : sans elle, plus rien ne démarre ni n'arrête le service.
  const stopCadence = stopCadenceAfter(row, patch, cadence)
  // Planifier une commande qui ne l'était pas la met en marche, sauf pause demandée.
  const scheduleEnabled =
    cadence === null ? false : (patch.schedule?.enabled ?? (row.cadence === null ? true : row.scheduleEnabled))
  const next: CommandActionRow = {
    ...row,
    label: patch.label ?? row.label,
    description: patch.description === undefined ? row.description : patch.description || null,
    kind: patch.kind ?? row.kind,
    command: patch.command ?? row.command,
    subdir: patch.subdir === undefined ? row.subdir : patch.subdir || null,
    url: patch.url === undefined ? row.url : patch.url || null,
    onDemand: patch.onDemand ?? row.onDemand,
    cadence,
    stopCadence,
    scheduleEnabled,
    scheduleMaxMinutes: patch.schedule?.maxDurationMinutes ?? row.scheduleMaxMinutes,
    ...placed(
      patch.kind ?? row.kind,
      patch.placement ?? row.placement,
      patch.pinnedBranch === undefined ? row.pinnedBranch : patch.pinnedBranch,
      patch.url === undefined ? row.url : patch.url || null,
    ),
    updatedAt: Date.now(),
  }
  assertRunnable(next)
  // Réarmée seulement si la cadence ou la pause ont bougé : renommer une commande ne
  // doit pas repousser un tir par intervalle qui approchait.
  if (next.cadence !== row.cadence || next.scheduleEnabled !== row.scheduleEnabled) {
    next.nextRunAt = armedAt(readActionCadence(next.cadence), next.scheduleEnabled, row.lastScheduledAt)
  }
  if (next.stopCadence !== row.stopCadence || next.scheduleEnabled !== row.scheduleEnabled) {
    next.nextStopAt = stopArmedAt(readActionCadence(next.stopCadence), next.scheduleEnabled)
  }
  // L'URL compte avec ce qui s'exécute : c'est un lien qu'on suivra sans le relire.
  const executionChanged =
    next.kind !== row.kind ||
    next.command !== row.command ||
    next.subdir !== row.subdir ||
    next.url !== row.url ||
    (next.cadence !== null && next.cadence !== row.cadence) ||
    (next.scheduleEnabled && !row.scheduleEnabled) ||
    // Où tourne un service et quand il s'arrête : un agent qui les règle (#260) choisit
    // l'arbre dont le code part, et ce qui tourne sans personne pour le couper.
    next.placement !== row.placement ||
    next.pinnedBranch !== row.pinnedBranch ||
    // Retirer l'arrêt d'un service qui reste planifié le laisse tourner : ça compte aussi.
    (next.cadence !== null && next.stopCadence !== row.stopCadence)
  if (agentConversationId) {
    next.agentConversationId = agentConversationId
    if (executionChanged) next.approvedAt = null
  } else if (!isPauseOnly(patch)) {
    Object.assign(next, reviewed(next, next.updatedAt))
  }
  db.update(actions).set(next).where(eq(actions.id, row.id)).run()
  return next
}

/**
 * L'arrêt d'un service planifié après une modification. Il suit la cadence : sans elle,
 * plus rien ne démarre ni n'arrête le service. Un service devenu tâche le perd, une tâche
 * finit seule ; sinon, celui qu'on envoie, ou celui d'avant.
 */
function stopCadenceAfter(row: CommandActionRow, patch: UpdateProjectActionBody, cadence: string | null): string | null {
  if (cadence === null) return null
  const sent = patch.schedule?.stopCadence
  if (sent !== undefined) return sent && JSON.stringify(sent)
  return (patch.kind ?? row.kind) === 'task' ? null : row.stopCadence
}

/**
 * Mettre en pause ou reprendre n'écrit rien de ce qui s'exécute : ce n'est pas une
 * relecture, et une commande proposée doit le rester jusqu'à ce qu'on la valide.
 */
function isPauseOnly(patch: UpdateProjectActionBody): boolean {
  const keys = Object.keys(patch).filter((key) => patch[key as keyof UpdateProjectActionBody] !== undefined)
  return (
    keys.length === 1 &&
    keys[0] === 'schedule' &&
    patch.schedule !== null &&
    Object.keys(patch.schedule ?? {}).every((key) => key === 'enabled')
  )
}

/** Valider sans lancer : la relecture et le lancement sont deux gestes. */
export function approveAction(db: Db, row: CommandActionRow): CommandActionRow {
  const approval = reviewed(row, Date.now())
  // Gardé par `updatedAt` : un agent qui réécrit la commande pendant qu'on la lit ne
  // doit pas faire valider ce qu'on n'a pas vu.
  const written = db.update(actions)
    .set(approval)
    .where(and(eq(actions.id, row.id), eq(actions.updatedAt, row.updatedAt)))
    .run()
  if (written.changes === 0) throw changedMeanwhile()
  return { ...row, ...approval }
}

/**
 * Refuser ce qu'un agent propose : revenir à la commande relue en dernier. Une action
 * qui n'a jamais été relue n'a rien où revenir, elle disparaît : c'est à l'appelant de
 * la supprimer (null).
 */
export function rejectAction(db: Db, row: CommandActionRow): CommandActionRow | null {
  if (row.approvedAt) throw conflict('action_not_proposed', 'This action has nothing to review.')
  if (row.approvedCommand === null) return null
  const now = Date.now()
  const next: CommandActionRow = {
    ...row,
    kind: row.approvedKind ?? row.kind,
    command: row.approvedCommand,
    subdir: row.approvedSubdir,
    url: row.approvedUrl,
    cadence: row.approvedCadence,
    placement: row.approvedPlacement ?? 'follow',
    pinnedBranch: row.approvedPinnedBranch,
    stopCadence: row.approvedStopCadence,
    approvedAt: now,
    updatedAt: now,
  }
  // Une cadence ajoutée par l'agent s'en va ; la commande redevient alors lançable d'un
  // clic, sans quoi plus rien ne la lancerait.
  if (next.cadence === null) {
    next.scheduleEnabled = false
    next.onDemand = true
    next.stopCadence = null
    next.nextStopAt = null
  }
  if (next.cadence !== row.cadence) {
    next.nextRunAt =
      next.cadence === null || !next.scheduleEnabled
        ? null
        : nextScheduleRun(readActionCadence(next.cadence)!, now, row.lastScheduledAt)
  }
  if (next.stopCadence !== row.stopCadence) {
    next.nextStopAt = stopArmedAt(readActionCadence(next.stopCadence), next.scheduleEnabled, now)
  }
  const written = db.update(actions)
    .set(next)
    .where(and(eq(actions.id, row.id), eq(actions.updatedAt, row.updatedAt)))
    .run()
  if (written.changes === 0) throw changedMeanwhile()
  return next
}

/** La relecture portait sur une version que quelqu'un a réécrite depuis : à relire. */
function changedMeanwhile() {
  return conflict('action_changed', 'This action changed while you were reviewing it.')
}

export function deleteAction(db: Db, actionId: string): void {
  db.delete(actions).where(eq(actions.id, actionId)).run()
}

function toDto(
  row: CommandActionRow,
  { service, instances }: ServiceStates,
  terminal: TerminalDto | null,
  agentConversationTitle: string | null,
  runs: ActionRunDto[],
): ProjectActionDto {
  return {
    type: 'command',
    id: row.id,
    projectId: row.projectId,
    label: row.label,
    description: row.description,
    kind: row.kind,
    command: row.command,
    subdir: row.subdir,
    url: row.url,
    placement: row.placement,
    pinnedBranch: row.pinnedBranch,
    status: row.approvedAt ? 'approved' : 'proposed',
    approved:
      row.approvedCommand === null
        ? null
        : {
            kind: row.approvedKind ?? row.kind,
            command: row.approvedCommand,
            subdir: row.approvedSubdir,
            url: row.approvedUrl,
            cadence: readActionCadence(row.approvedCadence),
          },
    onDemand: row.onDemand,
    schedule: scheduleOf(row),
    agentConversationId: row.agentConversationId,
    agentConversationTitle,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    service,
    instances,
    lastRun: terminal
      ? { terminalId: terminal.id, alive: terminal.alive, exitCode: terminal.exitCode, startedAt: terminal.createdAt }
      : null,
    runs,
  }
}

function scheduleOf(row: CommandActionRow): ProjectActionSchedule | null {
  const cadence = readActionCadence(row.cadence)
  if (!cadence) return null
  return {
    cadence,
    enabled: row.scheduleEnabled,
    nextRunAt: row.nextRunAt,
    lastRunAt: row.lastScheduledAt,
    maxDurationMinutes: row.scheduleMaxMinutes,
    stopCadence: readActionCadence(row.stopCadence),
    nextStopAt: row.nextStopAt,
  }
}

/** L'état d'un service : son unité, et pour une instance par worktree, toutes les siennes. */
interface ServiceStates {
  service: ProjectActionServiceState | null
  instances: ProjectActionServiceState[]
}

const noService: ServiceStates = { service: null, instances: [] }

/** Une unité que systemd ne connaît pas, ou plus : arrêtée. */
const inactive = (unit: string): ProjectActionServiceState => ({
  unit,
  state: 'inactive',
  cwd: null,
  ports: [],
  startedAt: null,
  served: null,
})

/**
 * Ce que décide d'une unité le changement d'une action : un service devenu tâche, ou qui
 * entre dans « une instance par worktree » ou en sort, laisserait tourner des unités que
 * plus aucun bouton n'adresse.
 */
export function unitsOrphanedBy(before: CommandActionRow, after: Pick<CommandActionRow, 'kind' | 'placement'>): boolean {
  if (before.kind !== 'service') return false
  return after.kind !== 'service' || (before.placement === 'per-worktree') !== (after.placement === 'per-worktree')
}

/** Ce qui décide d'un lancement, en plus de l'action et du dossier. */
export interface ActionRunOptions {
  /** Qui l'a lancée : un clic par défaut. */
  trigger?: ActionRunTrigger
  /** Ajoutés à la commande relue, chacun cité pour le shell. */
  args?: string[]
  /** Un service qui tourne depuis un autre arbre y est arrêté, puis démarré ici. */
  switch?: boolean
}

export class ActionRunner {
  private readonly served = new ServedReader()

  constructor(
    private readonly db: Db,
    private readonly config: Config,
    private readonly terminals: TerminalManager,
    private readonly environments: Environments,
    /** systemd, sauf dans les tests. */
    private readonly units: ServiceUnits = systemdUnits,
    /**
     * Le bac à sable où tourne le CLI d'une session, tant qu'il tourne : une commande
     * que son agent lance y est jouée (D11).
     */
    private readonly sessionSandbox: (conversationId: string) => EnvironmentProvider | undefined = () => undefined,
  ) {
    // Construit après la relecture des terminaux : aucun ne tourne plus d'avant.
    closeOrphanRuns(db, terminals.live().map((terminal) => terminal.id))
  }

  private shell(): string {
    return process.env.SHELL || '/bin/sh'
  }

  /**
   * L'état des unités, lu en une passe pour toute la liste, et ce que sert chacune de
   * celles qui tournent. Une instance par worktree : toutes celles de l'action.
   */
  private async serviceStates(rows: CommandActionRow[]): Promise<Map<string, ServiceStates>> {
    const states = new Map<string, ServiceStates>()
    const services = rows.filter((row) => row.kind === 'service')
    if (services.length === 0 || !(await this.units.available())) return states
    const apps = await this.units.scan(processOrigins(this.config.paths.processOrigins))
    const byUnit = new Map<string, ServiceUnitState>(apps.map((app) => [app.unit, app]))
    const trees = this.projectTrees([...new Set(services.map((row) => row.projectId))])
    await Promise.all(services.map(async (row) => {
      const projectTrees = trees.get(row.projectId) ?? []
      if (row.placement !== 'per-worktree') {
        const unit = actionUnit(row.id)
        states.set(row.id, { service: await this.stateOf(unit, byUnit.get(unit), projectTrees), instances: [] })
        return
      }
      const instances = await Promise.all(
        apps.filter((app) => instanceKey(row.id, app.unit) !== null).map((app) => this.stateOf(app.unit, app, projectTrees)),
      )
      instances.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))
      states.set(row.id, {
        service: instances.find((instance) => SERVICE_RUNNING.includes(instance.state)) ?? instances[0] ?? inactive(actionUnit(row.id, 'root')),
        instances,
      })
    }))
    return states
  }

  /** Ce qu'une unité dit d'elle, et ce qu'elle sert quand elle tourne. */
  private async stateOf(unit: string, app: ServiceUnitState | undefined, trees: ProjectTree[]): Promise<ProjectActionServiceState> {
    if (!app) return inactive(unit)
    const running = app.cwd !== null && SERVICE_RUNNING.includes(app.state)
    return {
      unit,
      state: app.state,
      cwd: app.cwd,
      // Le port donné en tête : un serveur de dev en ouvre d'autres, le lien vise le sien.
      ports: app.port !== null && app.ports.includes(app.port) ? [app.port, ...app.ports.filter((port) => port !== app.port)] : app.ports,
      startedAt: app.startedAt,
      served: running ? await this.served.read(app.cwd!, treeOf(app.cwd!, trees)) : null,
    }
  }

  /** L'unité de l'instance d'une action dans l'arbre qui contient `base`. */
  private instanceUnit(row: CommandActionRow, base: string): string {
    return actionUnit(row.id, treeKey(base, treeOf(base, this.projectTrees([row.projectId]).get(row.projectId) ?? [])))
  }

  /** Les arbres de chaque projet : sa racine, puis ses worktrees Solera encore là. */
  private projectTrees(projectIds: string[]): Map<string, ProjectTree[]> {
    const trees = new Map<string, ProjectTree[]>()
    for (const project of this.db
      .select({ id: projects.id, path: projects.workspacePath })
      .from(projects)
      .where(inArray(projects.id, projectIds))
      .all()) {
      trees.set(project.id, [{ path: project.path, worktreeId: null, root: true }])
    }
    for (const worktree of this.db
      .select({ id: worktrees.id, projectId: worktrees.projectId, path: worktrees.path })
      .from(worktrees)
      .where(and(inArray(worktrees.projectId, projectIds), isNull(worktrees.removedAt)))
      .all()) {
      trees.get(worktree.projectId)?.push({ path: worktree.path, worktreeId: worktree.id, root: false })
    }
    return trees
  }

  async toDtos(rows: CommandActionRow[]): Promise<ProjectActionDto[]> {
    const states = await this.serviceStates(rows)
    const authors = [...new Set(rows.map((row) => row.agentConversationId).filter((id) => id !== null))]
    const titles = new Map(
      authors.length === 0
        ? []
        : this.db
            .select({ id: conversations.id, title: conversations.title })
            .from(conversations)
            .where(inArray(conversations.id, authors))
            .all()
            .map((entry) => [entry.id, entry.title]),
    )
    const runs = latestRuns(this.db, rows.map((row) => row.id))
    return rows.map((row) =>
      toDto(
        row,
        states.get(row.id) ?? noService,
        this.terminals.latestForAction(row.projectId, row.id),
        row.agentConversationId ? (titles.get(row.agentConversationId) ?? null) : null,
        runs.get(row.id) ?? [],
      ),
    )
  }

  async toDto(row: CommandActionRow): Promise<ProjectActionDto> {
    return (await this.toDtos([row]))[0]!
  }

  /** Le dossier d'exécution : le worktree donné, plus le sous-dossier de l'action. */
  private async cwdFor(subdir: string | null | undefined, base: string): Promise<string> {
    const cwd = subdir ? join(base, subdir) : base
    const isDir = await stat(cwd).then((s) => s.isDirectory(), () => false)
    if (!isDir) {
      throw new HttpError(409, 'action_cwd_missing', 'The directory {path} does not exist.', { path: cwd })
    }
    return cwd
  }

  /**
   * L'arbre où un service tourne d'après son placement ; pour une tâche, et un service
   * qui suit, celui d'où on le lance. Une branche fixée tourne à la racine quand elle y
   * est. Ailleurs, refus : le worktree d'une session qui l'aurait sortie disparaît à sa
   * fusion, et le service avec ; il faudra un worktree dédié, tenu par Solera.
   */
  private async placedBase(row: CommandActionRow, requested: string): Promise<string> {
    if (row.kind !== 'service' || row.placement === 'follow' || row.placement === 'per-worktree') return requested
    const project = this.db
      .select({ path: projects.workspacePath })
      .from(projects)
      .where(eq(projects.id, row.projectId))
      .get()
    if (!project) throw notFound('project_not_found', 'Project not found.')
    if (row.placement === 'root') return project.path
    const branch = row.pinnedBranch ?? ''
    if ((await readGitHead(project.path))?.branch !== branch) {
      throw conflict('action_branch_needs_worktree', 'The project root is not on {branch}, and no worktree is kept for it yet.', { branch })
    }
    return project.path
  }

  /**
   * Lance l'action. Une exécution qui tourne encore dans le même dossier est rendue
   * telle quelle plutôt que doublée, d'où qu'on l'ait lancée : deux serveurs de dev se
   * disputeraient le port, deux suites de tests la base. Des `args` n'y changent rien :
   * la réponse dit `alreadyRunning`, à l'appelant de le montrer.
   *
   * Une tâche d'un autre worktree ne bloque pas : chacun a son arbre. Un service, si :
   * il n'a qu'une unité, et la rendre en silence ferait croire qu'on voit cet arbre-ci
   * quand il en sert un autre. Il est refusé avec ce qu'il sert, et `switch` le bascule.
   * Une instance par worktree ne bloque pas non plus : chaque arbre a la sienne.
   *
   * Lancée dans un terminal, elle écrit un passage, clos à la sortie du terminal.
   *
   * Lancée par l'utilisateur, elle tourne en son nom, jamais confinée, dans la chaîne
   * d'outils de la session (D11). Lancée par l'agent d'une session confinée, elle tourne
   * dans son bac à sable, par des pipes : un service n'y passe pas par systemd, qui l'en
   * ferait sortir.
   */
  async run(
    row: CommandActionRow,
    requested: string,
    conversationId: string | null,
    { trigger = 'manual', args = [], switch: switching = false }: ActionRunOptions = {},
  ): Promise<ProjectActionRunResult> {
    // « Relancer seulement les échecs » vise une commande qui finit ; un service relancé
    // avec d'autres arguments serait une autre commande que celle relue.
    if (args.length > 0 && row.kind === 'service') {
      throw conflict('action_args_task_only', 'Extra arguments only apply to a task.')
    }
    // Une commande qui ne part qu'à sa cadence n'a pas de bouton : la lancer à la main
    // doublerait ce que la cadence fait déjà.
    if (!row.onDemand) {
      throw conflict('action_not_on_demand', 'This command only runs on its schedule.')
    }
    const base = await this.placedBase(row, requested)
    const cwd = await this.cwdFor(row.subdir, base)
    const command = args.length > 0 ? `${row.command} ${args.map(shellQuote).join(' ')}` : row.command
    const origin = processOrigins(this.config.paths.processOrigins).environment(row.projectId, conversationId)

    const sandboxed = trigger === 'agent' && conversationId !== null && isConfined(this.environments.ofConversation(conversationId))
    if (row.kind === 'service' && !sandboxed && (await this.units.available())) {
      return this.startUnit(row, base, cwd, origin, switching)
    }

    const previous = this.terminals.liveForAction(row.projectId, row.id, cwd)
    if (previous) return { terminal: previous, service: null, alreadyRunning: true }
    // Le passage est écrit juste après l'ouverture, dans le même tour de boucle : la
    // sortie du terminal, même immédiate, arrive après.
    let runId: string | null = null
    const run: TerminalCommand = {
      command,
      title: row.label,
      actionId: row.id,
      env: origin,
      onExit: (end) => {
        if (runId) finishRun(this.db, runId, end)
      },
    }
    const terminal = sandboxed
      ? this.openInSandbox(row.projectId, cwd, conversationId, run)
      : await this.openAsUser(row.projectId, cwd, conversationId, run)
    runId = startRun(this.db, { actionId: row.id, projectId: row.projectId, trigger, conversationId, terminalId: terminal.id, cwd })
    return { terminal, service: null, alreadyRunning: false }
  }

  /** Démarre l'unité d'un service sous systemd, ou rend celle qui tourne déjà là. */
  private async startUnit(
    row: CommandActionRow,
    base: string,
    cwd: string,
    env: Record<string, string>,
    switching: boolean,
  ): Promise<ProjectActionRunResult> {
    if (row.placement === 'per-worktree') return this.startInstance(row, base, cwd, env)
    const current = (await this.serviceStates([row])).get(row.id)!.service!
    if (SERVICE_RUNNING.includes(current.state)) {
      if (current.cwd === cwd) return { terminal: null, service: current, alreadyRunning: true }
      if (!switching) throw runningElsewhere(row, current)
      await this.units.stop(current.unit)
    }
    await this.units.start({ unit: current.unit, description: row.label, cwd, shell: this.shell(), command: row.command, env })
    return { terminal: null, service: (await this.serviceStates([row])).get(row.id)!.service, alreadyRunning: false }
  }

  /**
   * L'instance de l'arbre qui contient `base`, sur un port libre passé dans `PORT`. Celle
   * qui tourne dans le même dossier est rendue ; dans un autre sous-dossier du même
   * arbre, c'est la sienne : elle est remplacée sans demander.
   */
  private async startInstance(
    row: CommandActionRow,
    base: string,
    cwd: string,
    env: Record<string, string>,
  ): Promise<ProjectActionRunResult> {
    const unit = this.instanceUnit(row, base)
    const apps = await this.units.scan(processOrigins(this.config.paths.processOrigins))
    const current = apps.find((app) => app.unit === unit)
    if (current && SERVICE_RUNNING.includes(current.state)) {
      if (current.cwd === cwd) return { terminal: null, service: await this.instanceState(row, unit), alreadyRunning: true }
      await this.units.stop(unit)
    }
    const taken = new Set(apps.flatMap((app) => (app.port === null ? app.ports : [app.port, ...app.ports])))
    const port = await freePort(taken)
    await this.units.start({
      unit,
      description: row.label,
      cwd,
      shell: this.shell(),
      command: row.command,
      env: { ...env, PORT: String(port) },
    })
    return { terminal: null, service: await this.instanceState(row, unit), alreadyRunning: false }
  }

  private async instanceState(row: CommandActionRow, unit: string): Promise<ProjectActionServiceState> {
    return (await this.serviceStates([row])).get(row.id)?.instances.find((instance) => instance.unit === unit) ?? inactive(unit)
  }

  /**
   * Le démarrage d'un service planifié (AC-06), sans personne pour choisir un arbre : à
   * la racine du projet, ou là où son placement le met. Déjà en marche, d'où que ce soit,
   * il est laissé tel quel : quelqu'un s'en sert. Rend le dossier où il a démarré, null
   * s'il tournait déjà ; lève ce qui l'a empêché de démarrer.
   */
  async startOnSchedule(row: CommandActionRow, root: string): Promise<string | null> {
    if (!(await this.units.available())) {
      throw conflict('action_no_systemd', 'A scheduled service needs systemd.')
    }
    const base = await this.placedBase(row, root)
    const cwd = await this.cwdFor(row.subdir, base)
    const origin = processOrigins(this.config.paths.processOrigins).environment(row.projectId, null)
    try {
      const result = await this.startUnit(row, base, cwd, origin, false)
      return result.alreadyRunning ? null : cwd
    } catch (err) {
      if (err instanceof HttpError && err.code === 'service_running_elsewhere') return null
      throw err
    }
  }

  /**
   * « Essayer » une commande de l'éditeur, sans l'enregistrer : toujours dans un
   * terminal, même un service, puisqu'on veut voir sa sortie et pouvoir l'arrêter. Pas
   * de passage : rien n'est enregistré.
   *
   * Un essai remplace le précédent de la même personne dans le projet, même s'il
   * tourne encore et d'où qu'il ait été lancé : c'est la même commande retouchée, et
   * un serveur de dev oublié garderait son port.
   */
  async tryCommand(
    projectId: string,
    attempt: { command: string; subdir?: string; title?: string },
    base: string,
    conversationId: string | null,
    userId: string,
  ): Promise<TerminalDto> {
    const cwd = await this.cwdFor(attempt.subdir, base)
    this.terminals.closeTrials(projectId, userId)
    return this.openAsUser(projectId, cwd, conversationId, {
      command: attempt.command,
      title: attempt.title ?? attempt.command.split('\n')[0]!.trim().slice(0, MAX_TRY_TITLE_CHARS),
      actionId: null,
      trialOf: userId,
      env: processOrigins(this.config.paths.processOrigins).environment(projectId, conversationId),
    })
  }

  /**
   * Dans la chaîne d'outils de la session qui lance, et hors session dans celle du
   * projet, sans confinement : comme le terminal de l'utilisateur (D11).
   */
  private async openAsUser(
    projectId: string,
    cwd: string,
    conversationId: string | null,
    run: TerminalCommand,
  ): Promise<TerminalDto> {
    const environment = await this.environments.userTerminal(projectId, conversationId, cwd)
    const runsAs = this.environments.confinedPlace(projectId, conversationId) ? 'user' : null
    return this.openTerminal(projectId, cwd, { environment, conversationId, runsAs }, run)
  }

  /**
   * Dans le bac à sable de la session confinée dont l'agent lance la commande, par des
   * pipes (D11) : elle meurt avec lui. Refusée si son CLI ne tourne pas, plutôt que
   * jouée ailleurs.
   */
  private openInSandbox(projectId: string, cwd: string, conversationId: string, run: TerminalCommand): TerminalDto {
    const environment = this.sessionSandbox(conversationId)
    if (!environment) {
      throw conflict('action_sandbox_stopped', 'The sandbox of this session is not running: the command cannot run in it.')
    }
    return this.openTerminal(projectId, cwd, { environment, conversationId, runsAs: 'agent', piped: true }, run)
  }

  private openTerminal(...args: Parameters<TerminalManager['open']>) {
    try {
      return this.terminals.open(...args)
    } catch (err) {
      if (err instanceof Error && 'code' in err && err.code === 'too_many_terminals') {
        throw conflict('too_many_terminals', err.message)
      }
      throw err
    }
  }

  /**
   * Arrêter ou relancer un service ; repli sur son terminal sans systemd. Une instance par
   * worktree : celle de l'arbre d'où on le demande.
   */
  async control(row: CommandActionRow, op: ServiceActionControl, base: string): Promise<ProjectActionRunResult> {
    if (row.kind !== 'service') throw conflict('action_not_service', 'Only service actions can be stopped or restarted.')
    if (await this.units.available()) {
      const current =
        row.placement === 'per-worktree'
          ? await this.instanceState(row, this.instanceUnit(row, base))
          : (await this.serviceStates([row])).get(row.id)!.service!
      if (current.state === 'inactive' || current.state === 'failed') {
        if (op === 'stop') return { terminal: null, service: current, alreadyRunning: false }
        return this.run(row, base, null)
      }
      await this.units.control(current.unit, op)
      return { terminal: null, service: current, alreadyRunning: false }
    }
    const previous = this.terminals.latestForAction(row.projectId, row.id)
    if (previous) this.terminals.close(previous.id)
    if (op === 'stop') return { terminal: null, service: null, alreadyRunning: false }
    return this.run(row, previous?.cwd ?? base, null)
  }

  /** Le journal d'un service, suivi dans un terminal du panneau ; d'une instance, celle de l'arbre. */
  async logs(row: CommandActionRow, base: string): Promise<ProjectActionRunResult> {
    if (row.kind !== 'service' || !(await this.units.available())) {
      throw conflict('action_no_logs', 'Only services run by systemd have a journal.')
    }
    const instance = row.placement === 'per-worktree' ? this.instanceUnit(row, base) : null
    const key = logsKey(row.id, instance)
    const previous = this.terminals.latestForAction(row.projectId, key)
    if (previous?.alive) return { terminal: previous, service: null, alreadyRunning: true }
    // Le journal d'une unité de l'hôte se lit sur l'hôte, quel que soit l'environnement.
    const terminal = this.openTerminal(row.projectId, base, { environment: hostEnvironment, conversationId: null }, {
      command: `journalctl --user -u ${instance ?? actionUnit(row.id)} -f -n 200 -o cat`,
      title: `${row.label} · logs`,
      actionId: key,
    })
    return { terminal, service: null, alreadyRunning: false }
  }

  /**
   * À la suppression : une unité orpheline tournerait sans bouton pour l'arrêter. Toutes
   * celles de l'action, son unité et ses instances par worktree. Sert aussi à l'arrêt
   * d'un service planifié.
   */
  async forget(row: CommandActionRow): Promise<void> {
    if (row.kind !== 'service' || !(await this.units.available())) return
    const instances = (await this.units.scan(processOrigins(this.config.paths.processOrigins)))
      .filter((app) => instanceKey(row.id, app.unit) !== null)
      .map((app) => app.unit)
    await Promise.all(
      [actionUnit(row.id), ...instances].map((unit) => this.units.control(unit, 'stop').catch(() => undefined)),
    )
  }

  /**
   * Arrête les instances dont l'arbre n'est plus là : un worktree retiré (fusionné,
   * supprimé hors de Solera), ou un dossier disparu. Elles garderaient leur port sans
   * plus rien servir. Appelé par le balayage des commandes planifiées.
   */
  async retireStrayInstances(): Promise<void> {
    const rows = this.db
      .select()
      .from(actions)
      .where(and(eq(actions.type, 'command'), eq(actions.kind, 'service'), eq(actions.placement, 'per-worktree')))
      .all()
      .map(asCommandAction)
    if (rows.length === 0 || !(await this.units.available())) return
    const apps = (await this.units.scan(processOrigins(this.config.paths.processOrigins))).filter((app) => SERVICE_RUNNING.includes(app.state))
    const trees = this.projectTrees([...new Set(rows.map((row) => row.projectId))])
    for (const row of rows) {
      const worktreeKeys = new Set(
        (trees.get(row.projectId) ?? []).flatMap((tree) => (tree.worktreeId ? [worktreeKey(tree.worktreeId)] : [])),
      )
      for (const app of apps) {
        const key = instanceKey(row.id, app.unit)
        if (key === null) continue
        const present = app.cwd !== null && (await stat(app.cwd).then((s) => s.isDirectory(), () => false))
        // Un worktree se reconnaît à sa clé, même rangé sous la racine ; la racine et un
        // dossier hors des arbres connus, à leur dossier.
        const stray = !present || (key !== 'root' && !key.startsWith('p') && !worktreeKeys.has(key))
        if (stray) await this.units.control(app.unit, 'stop').catch(() => undefined)
      }
    }
  }
}

/**
 * Le refus d'un service qui tourne depuis un autre arbre, avec de quoi dire lequel et
 * ouvrir celui qui tourne plutôt que de le basculer.
 */
function runningElsewhere(row: CommandActionRow, current: ProjectActionServiceState): HttpError {
  const served = current.served
  // Des chaînes, comme tout `params` : vide quand on ne sait pas.
  return conflict('service_running_elsewhere', '{label} already runs from {cwd}: switch it to run it here.', {
    label: row.label,
    cwd: current.cwd ?? '',
    worktreeId: served?.worktreeId ?? '',
    root: served?.root ? 'true' : '',
    branch: served?.branch ?? '',
    head: served?.head ?? '',
    dirtyFiles: served?.dirtyFiles ?? 0,
    ports: current.ports.map((port) => `:${port}`).join(' '),
    href: resolveActionUrl(row.url, current.ports) ?? '',
  })
}

