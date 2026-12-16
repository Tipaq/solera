import { randomUUID } from 'node:crypto'
import { and, desc, eq, inArray, isNotNull, isNull, lte, notInArray } from 'drizzle-orm'
import type { FastifyBaseLogger } from 'fastify'
import {
  conversations,
  projects,
  scheduledRuns,
  actions,
  asAgentAction,
  users,
  worktrees,
  type ScheduledRunRow,
  type AgentActionRow,
  type WorktreeRow,
} from '@solera/db'
import { effectiveReplyTimeoutMinutes, nextScheduleRun, parseAgentConfig, schedulePlaceOf, slugifyProjectName, type ScheduleRunTrigger } from '@solera/protocol'
import type { AgentRegistry } from '../agents/registry.js'
import { findAgentAction } from './tasks.js'
import { createConversation } from '../conversations/create.js'
import { listBranches } from '../git.js'
import type { EventLog } from '../events/event-log.js'
import type { AppContext } from '../http/context.js'
import { HttpError, conflict, describeHttpError } from '../http/errors.js'
import { REPLY_TIMEOUT_CODE } from '../sessions/reply-timeouts.js'
import type { SessionManager } from '../sessions/session-manager.js'
import { vaultRoot } from '../settings/app-settings.js'
import { clip } from '../text.js'
import { placeDirectory } from '../workspace.js'
import { directoryGone } from '../worktrees/gone.js'
import { defaultBase } from '../worktrees/assess.js'
import { createWorktree } from '../worktrees/create.js'
import type { WorktreeCleanup } from '../worktrees/cleanup.js'
import { discardWorktree, worktreeUntouched } from '../worktrees/retire.js'
import type { CommandScheduler } from '../actions/scheduled.js'
import { checkStateDir, firstLine, runCheck } from './check.js'
import { readCadence } from './tasks.js'

/**
 * Tire les tâches planifiées : à l'heure voulue, ouvre une session neuve dans le projet
 * avec le prompt de la tâche, puis la suit jusqu'à sa fin ou jusqu'à sa durée maximale.
 *
 * Un balayage de la base plutôt qu'un `Cron` armé par tâche, comme le `Scheduler` des
 * ménages : l'état vit dans `next_run_at`, donc une tâche créée, modifiée ou mise en
 * pause par une route ou par l'outil MCP est prise en compte au balayage suivant sans
 * rien avoir à réarmer, et un tir manqué pendant un arrêt du daemon se voit au
 * redémarrage au lieu d'être perdu.
 */

const TICK_MS = 5000

/** Résumé du tir précédent recopié dans le prompt du suivant. */
const SUMMARY_MAX_CHARS = 2000

/** Les branches qu'ouvre un tir en « Nouveau worktree » : les seules qu'il range seul (#249). */
const RUN_BRANCH_PREFIX = 'planifiee/'

export class TaskScheduler {
  private timer: NodeJS.Timeout | null = null
  private busy = false
  private logger: FastifyBaseLogger | null = null
  /**
   * Tâches dont un tir est en train de partir. Le lancement attend le CLI plusieurs
   * secondes, pendant lesquelles « lancer maintenant » ne doit pas en ouvrir un second.
   */
  private readonly firing = new Set<string>()
  /** Les commandes planifiées, tirées dans la même passe (AC-03). */
  private commands: Pick<CommandScheduler, 'tick'> | null = null
  private cleanup: Pick<WorktreeCleanup, 'run'> | null = null

  constructor(
    private readonly ctx: AppContext,
    private readonly sessions: SessionManager,
    private readonly registry: AgentRegistry,
    private readonly log: EventLog,
  ) {}

  start(logger: FastifyBaseLogger): void {
    this.logger = logger
    // Une vérification coupée par le redémarrage ne finira jamais : son script est mort
    // avec le process précédent. La laisser en cours bloquerait la tâche pour toujours.
    this.ctx.db
      .update(scheduledRuns)
      .set({ status: 'failed', finishedAt: Date.now(), error: 'Interrompu par un redémarrage de Solera pendant la vérification.' })
      .where(eq(scheduledRuns.status, 'checking'))
      .run()
    this.timer = setInterval(() => void this.tick(), TICK_MS)
    this.timer.unref()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  setCommands(commands: Pick<CommandScheduler, 'tick'>): void {
    this.commands = commands
  }

  /** Le nettoyage du chantier, par lequel un tir rend l'arbre qu'il n'a pas utilisé (#249). */
  setCleanup(cleanup: Pick<WorktreeCleanup, 'run'>): void {
    this.cleanup = cleanup
  }

  async tick(now = Date.now()): Promise<void> {
    if (this.busy) return
    this.busy = true
    try {
      // Les tirs en cours d'abord : un tir qui vient de finir libère la place pour
      // celui qui attendait derrière lui, dans le même balayage.
      await this.settleRuns(now)
      await this.fireDue(now)
    } catch (err) {
      this.logger?.error({ err }, 'balayage des tâches planifiées en échec')
    }
    // À part : une tâche qui fait échouer le balayage ne doit pas retenir les commandes.
    try {
      await this.commands?.tick(now)
    } catch (err) {
      this.logger?.error({ err }, 'balayage des commandes planifiées en échec')
    } finally {
      this.busy = false
    }
  }

  /**
   * « Lancer maintenant ». Ne décale pas le prochain tir prévu : c'est un essai, pas un
   * changement de cadence. La vérification joue aussi, sauf si on demande de la passer :
   * c'est ce qui permet d'essayer la tâche entière, script compris.
   */
  async runNow(taskId: string, options: { skipCheck?: boolean } = {}): Promise<ScheduledRunRow> {
    const task = findAgentAction(this.ctx.db, taskId)
    if (!task) throw new HttpError(404, 'schedule_not_found', 'Scheduled task not found.')
    if (this.firing.has(task.id) || this.openRun(task.id)) {
      throw conflict('schedule_already_running', 'A run of this task is still in progress.')
    }
    const now = Date.now()
    if (task.checkScript && !options.skipCheck) return this.startChecked(task, 'manual', now, now)
    return this.fire(task, 'manual', now, now)
  }

  // --- Tirs à l'heure ------------------------------------------------------------

  private async fireDue(now: number): Promise<void> {
    const due = this.ctx.db
      .select({ task: actions })
      .from(actions)
      // Externe : une tâche sans projet n'a pas de projet qui pourrait être rangé, et une
      // jointure interne l'empêcherait simplement de partir, sans rien dire.
      .leftJoin(projects, eq(projects.id, actions.projectId))
      .where(
        and(
          eq(actions.type, 'agent'),
          eq(actions.scheduleEnabled, true),
          isNotNull(actions.nextRunAt),
          lte(actions.nextRunAt, now),
          // Un projet rangé ne travaille plus : ses tâches attendent son retour.
          isNull(projects.archivedAt),
        ),
      )
      .all()
      .map((row) => ({ task: asAgentAction(row.task) }))

    for (const { task } of due) {
      if (this.firing.has(task.id)) continue
      const scheduledFor = task.nextRunAt ?? now

      if (this.openRun(task.id)) {
        // `wait` : la tâche reste due, et partira au balayage qui trouvera la place
        // libre. Une ponctuelle attend toujours, la sauter reviendrait à la perdre.
        if (task.overlapPolicy === 'wait' || readCadence(task.cadence)?.kind === 'once') continue
        this.ctx.db
          .insert(scheduledRuns)
          .values({
            id: randomUUID(),
            taskId: task.id,
            conversationId: null,
            trigger: 'schedule',
            status: 'skipped',
            scheduledFor,
            startedAt: now,
            finishedAt: now,
            error: 'Le tir précédent tournait encore.',
            summary: null,
          })
          .run()
        this.advance(task, now)
        continue
      }

      if (task.checkScript) {
        // Pas attendu : un script peut prendre des minutes, et le balayage porte aussi
        // les autres tâches.
        this.startChecked(task, 'schedule', scheduledFor, now)
        continue
      }
      await this.fire(task, 'schedule', scheduledFor, now)
    }
  }

  // --- Vérification avant le tour --------------------------------------------------

  /**
   * Ouvre le tir d'une tâche qui a une vérification : la ligne existe dès maintenant, en
   * `checking`, pour que l'historique montre qu'il se passe quelque chose et qu'un second
   * tir ne parte pas par-dessus. Le script et la session suivent sans être attendus.
   */
  private startChecked(
    task: AgentActionRow,
    trigger: 'schedule' | 'manual',
    scheduledFor: number,
    startedAt: number,
  ): ScheduledRunRow {
    this.firing.add(task.id)
    this.ctx.db.update(actions).set({ lastScheduledAt: startedAt }).where(eq(actions.id, task.id)).run()
    if (trigger === 'schedule') this.advance(task, startedAt)

    const run: ScheduledRunRow = {
      id: randomUUID(),
      taskId: task.id,
      conversationId: null,
      trigger,
      status: 'checking',
      scheduledFor,
      startedAt,
      finishedAt: null,
      error: null,
      summary: null,
      checkExitCode: null,
      checkOutput: null,
      checkStderr: null,
      checkDurationMs: null,
    }
    // Un script écrit par un agent et pas encore relu ne tourne pas, et le LLM non plus :
    // la tâche comptait sur lui pour filtrer, la lancer sans reviendrait à l'ignorer.
    if (task.checkApprovedAt === null) {
      run.status = 'skipped'
      run.finishedAt = startedAt
      run.error = "Vérification proposée par un agent, en attente de validation : rien n'a été lancé."
      this.ctx.db.insert(scheduledRuns).values(run).run()
      this.firing.delete(task.id)
      return run
    }
    this.ctx.db.insert(scheduledRuns).values(run).run()
    void this.completeCheck(task, run)
    return run
  }

  private async completeCheck(task: AgentActionRow, run: ScheduledRunRow): Promise<void> {
    const update = (patch: Partial<ScheduledRunRow>) =>
      this.ctx.db.update(scheduledRuns).set(patch).where(eq(scheduledRuns.id, run.id)).run()
    try {
      const stateDir = checkStateDir(this.ctx.config.paths.scheduleState, task.id)
      // Le script joue où le tir s'ouvrira : la racine du projet, le vault, le dossier de
      // données. Sans projet ni lieu, dans son dossier d'état : il n'y a rien d'autre où le poser.
      const placeDir = this.placeDirectoryOf(task)
      const project = task.projectId
        ? this.ctx.db
            .select({ workspacePath: projects.workspacePath })
            .from(projects)
            .where(eq(projects.id, task.projectId))
            .get()
        : { workspacePath: placeDir ?? stateDir }
      if (!project) throw new Error('Le projet a disparu.')
      const previous = this.previousRun(task.id)
      const result = await runCheck(task.checkScript ?? '', {
        taskId: task.id,
        taskName: task.label,
        projectId: task.projectId ?? '',
        cwd: project.workspacePath,
        stateDir,
        firedAt: run.startedAt,
        trigger: run.trigger === 'manual' ? 'manual' : 'schedule',
        previous: previous && { startedAt: previous.startedAt, status: previous.status },
        timeoutMs: task.checkTimeoutSeconds * 1000,
      })
      const now = Date.now()
      update({
        checkExitCode: result.exitCode,
        checkOutput: result.stdout,
        checkStderr: result.stderr,
        checkDurationMs: result.durationMs,
      })

      if (result.verdict === 'skip') {
        update({ status: 'skipped', finishedAt: now, error: firstLine(result.stdout) ?? 'Rien à faire selon la vérification.' })
        return
      }
      if (result.verdict === 'error') {
        const detail = firstLine(result.stderr)
        update({
          status: 'failed',
          finishedAt: now,
          error: result.timedOut
            ? `Vérification interrompue au bout de ${task.checkTimeoutSeconds} s.`
            : `Vérification en échec (code ${result.exitCode ?? '?'})${detail ? ` : ${detail}` : ''}.`,
        })
        return
      }

      // La tâche a pu être supprimée ou modifiée pendant que le script tournait : on
      // lance avec ce qu'elle est maintenant, ou pas du tout.
      const current = findAgentAction(this.ctx.db, task.id)
      if (!current) return
      const conversationId = await this.openSession(current, run.trigger, run.startedAt, result.stdout)
      update({ status: 'running', conversationId })
    } catch (err) {
      update({
        status: 'failed',
        finishedAt: Date.now(),
        error: `Lancement impossible : ${describeHttpError(err)}`,
      })
      this.logger?.warn({ err, task: task.id }, 'tir planifié en échec à la vérification')
    } finally {
      this.firing.delete(task.id)
    }
  }

  private openRun(taskId: string): ScheduledRunRow | undefined {
    return this.ctx.db
      .select()
      .from(scheduledRuns)
      .where(and(eq(scheduledRuns.taskId, taskId), inArray(scheduledRuns.status, ['running', 'checking'])))
      .get()
  }

  /** Arme le tir suivant ; une ponctuelle a fait son office et se met en pause. */
  private advance(task: AgentActionRow, now: number): void {
    const cadence = readCadence(task.cadence)
    // Sa cadence retirée entre le balayage et le tir : plus rien à armer, et rien à mettre en pause.
    if (cadence === null) {
      this.ctx.db.update(actions).set({ nextRunAt: null }).where(eq(actions.id, task.id)).run()
      return
    }
    const nextRunAt = cadence.kind === 'once' ? null : nextScheduleRun(cadence, now, now)
    this.ctx.db
      .update(actions)
      .set({ nextRunAt, scheduleEnabled: nextRunAt !== null && task.scheduleEnabled })
      .where(eq(actions.id, task.id))
      .run()
  }

  private async fire(
    task: AgentActionRow,
    trigger: ScheduleRunTrigger,
    scheduledFor: number,
    /**
     * L'instant du balayage, et non une seconde lecture de l'horloge : le tir suivant
     * s'arme depuis la même date que celle qui a jugé celui-ci dû.
     */
    startedAt: number,
  ): Promise<ScheduledRunRow> {
    this.firing.add(task.id)
    const run: ScheduledRunRow = {
      id: randomUUID(),
      taskId: task.id,
      conversationId: null,
      trigger,
      status: 'running',
      scheduledFor,
      startedAt,
      finishedAt: null,
      error: null,
      summary: null,
      checkExitCode: null,
      checkOutput: null,
      checkStderr: null,
      checkDurationMs: null,
    }

    try {
      // Avancée avant le lancement : si le CLI refuse de démarrer, la tâche ne doit pas
      // rester due et retenter toutes les cinq secondes.
      this.ctx.db.update(actions).set({ lastScheduledAt: startedAt }).where(eq(actions.id, task.id)).run()
      if (trigger === 'schedule') this.advance(task, startedAt)

      run.conversationId = await this.openSession(task, trigger, startedAt)
    } catch (err) {
      run.status = 'failed'
      run.finishedAt = Date.now()
      run.error = `Lancement impossible : ${describeHttpError(err)}`
      this.logger?.warn({ err, task: task.id }, 'tir planifié en échec au lancement')
    } finally {
      this.firing.delete(task.id)
    }

    this.ctx.db.insert(scheduledRuns).values(run).run()
    return run
  }

  /** Ouvre la session d'un tir et rend son identifiant. */
  private async openSession(
    task: AgentActionRow,
    trigger: ScheduleRunTrigger,
    startedAt: number,
    /** Sortie de la vérification, quand le tir en a joué une. */
    checkOutput?: string,
  ): Promise<string> {
    // Vérifié avant d'ouvrir le fil : sans son vault, une tâche Savoir n'aurait nulle part
    // où tourner, et le fil le découvrirait au lancement du CLI.
    this.placeDirectoryOf(task)
    const config = await this.registry.adapter(task.agent).resolveDefaults(parseAgentConfig(task.config))
    const tree = task.worktreeMode === 'new' ? await this.openWorktree(task, startedAt) : null
    try {
      const row = await createConversation(this.ctx.db, this.sessions, {
        projectId: task.projectId,
        place: schedulePlaceOf(task.scope),
        userId: task.userId,
        agent: task.agent,
        config,
        worktreeId: tree?.id ?? null,
        cardId: null,
        // Le nom de la tâche et l'heure : sous sa tâche, c'est la date qui distingue
        // un tir du précédent, et ailleurs (recherche, favoris) c'est le nom.
        title: `${task.label} · ${stamp(startedAt)}`,
        origin: null,
        scheduleId: task.id,
        autonomous: { confined: task.confined, launch: 'task' },
        firstMessage: {
          clientMessageId: randomUUID(),
          text: buildRunPrompt({
            task,
            trigger,
            firedAt: startedAt,
            previous: this.previousRun(task.id),
            publicUrl: this.ctx.config.server.publicUrl,
            checkOutput,
            worktree: tree && { branch: tree.name, base: tree.baseRef },
          }),
          attachments: [],
          mentions: [],
          skills: [],
        },
      })
      return row.id
    } catch (err) {
      // Le fil n'a pas pu naître : son arbre resterait là sans personne pour le citer.
      const repo = tree && this.projectPathOf(tree)
      if (tree && repo) await discardWorktree(this.ctx.db, repo, tree)
      throw err
    }
  }

  /**
   * Le worktree neuf d'un tir, sur une branche nommée d'après la tâche et l'heure,
   * partie de la branche par défaut du projet.
   *
   * Jamais celle d'un tir précédent : `createWorktree` reprend une branche qui existe
   * déjà, et le tir hériterait du travail de l'autre. D'où le suffixe quand deux tirs
   * tombent dans la même minute, ou qu'une branche de ce nom traîne encore.
   */
  private async openWorktree(task: AgentActionRow, startedAt: number): Promise<WorktreeRow> {
    const project = task.projectId
      ? this.ctx.db.select().from(projects).where(eq(projects.id, task.projectId)).get()
      : undefined
    if (!project) throw new Error("La tâche n'a pas de projet où ouvrir un worktree.")

    const stem = `${RUN_BRANCH_PREFIX}${slugifyProjectName(task.label).slice(0, 40).replace(/-+$/, '') || 'tache'}-${branchStamp(startedAt)}`
    // Hors dépôt, la liste est vide et `createWorktree` dira pourquoi il refuse.
    const branches = new Set(await listBranches(project.workspacePath).catch(() => []))
    const trees = new Set(
      this.ctx.db
        .select({ name: worktrees.name })
        .from(worktrees)
        .where(eq(worktrees.projectId, project.id))
        .all()
        .map((tree) => tree.name),
    )
    let name = stem
    for (let suffix = 2; branches.has(name) || trees.has(name); suffix++) name = `${stem}-${suffix}`

    // Un tir ne travaille pour aucune carte : son arbre n'est rattaché à aucune.
    const base = (await defaultBase(project.workspacePath)) ?? 'HEAD'
    return createWorktree(this.ctx, project, task.userId, name, base, null)
  }

  /**
   * Le dossier du lieu d'une tâche Savoir ou Instance, ou l'erreur rédigée pour son tir ;
   * null pour une tâche de projet ou sans projet, qui n'ont pas de lieu à elles.
   *
   * Le droit d'administrateur d'une tâche Instance est relu à chaque tir, pas seulement à
   * la création : un compte qui l'a perdu ne garde pas un agent dans le dossier de données.
   */
  private placeDirectoryOf(task: Pick<AgentActionRow, 'scope' | 'userId'>): string | null {
    const place = schedulePlaceOf(task.scope)
    if (place === null) return null
    if (place === 'instance') {
      const owner = this.ctx.db.select({ isAdmin: users.isAdmin }).from(users).where(eq(users.id, task.userId)).get()
      if (!owner?.isAdmin) throw new Error("son créateur n'est plus administrateur, une tâche de l'instance ne tourne plus en son nom.")
    }
    if (place === 'vault' && vaultRoot(this.ctx.db, this.ctx.config) === null) {
      throw new Error("aucun vault n'est configuré, une tâche du Savoir n'a pas où tourner.")
    }
    const directory = placeDirectory(this.ctx.db, this.ctx.config, place)
    if (directoryGone(directory)) throw new Error(`le dossier ${directory} n'existe plus.`)
    return directory
  }

  /** Le dernier tir qui a réellement ouvert une session, celui dont le suivant hérite. */
  private previousRun(taskId: string): ScheduledRunRow | null {
    return (
      this.ctx.db
        .select()
        .from(scheduledRuns)
        .where(
          and(
            eq(scheduledRuns.taskId, taskId),
            // Un tir écarté ou arrêté par sa vérification n'a rien laissé à transmettre.
            isNotNull(scheduledRuns.conversationId),
            notInArray(scheduledRuns.status, ['running', 'checking']),
          ),
        )
        .orderBy(desc(scheduledRuns.startedAt))
        .limit(1)
        .get() ?? null
    )
  }

  // --- Suivi des tirs en cours ---------------------------------------------------

  /**
   * Clôt les tirs dont la session a fini, et coupe ceux qui débordent.
   *
   * « Fini » se lit comme pour `notify_when_done` : plus de tour, de travail de fond ni
   * de boucle. Une sollicitation en attente n'est pas une fin : personne n'est là pour
   * y répondre, mais quelqu'un peut passer, et la durée maximale tranchera sinon.
   */
  private async settleRuns(now: number): Promise<void> {
    const open = this.ctx.db
      .select({ run: scheduledRuns, maxDurationMinutes: actions.scheduleMaxMinutes })
      .from(scheduledRuns)
      .innerJoin(actions, eq(actions.id, scheduledRuns.taskId))
      .where(eq(scheduledRuns.status, 'running'))
      .all()

    for (const { run, maxDurationMinutes } of open) {
      const thread = run.conversationId
        ? this.ctx.db
            .select({
              status: conversations.status,
              background: conversations.backgroundCount,
              loops: conversations.loopCount,
            })
            .from(conversations)
            .where(eq(conversations.id, run.conversationId))
            .get()
        : undefined

      if (!run.conversationId || !thread) {
        await this.close(run, 'failed', now, 'La session du tir a été supprimée avant sa fin.')
        continue
      }

      const working =
        thread.status === 'running' ||
        thread.status === 'awaiting_input' ||
        thread.background > 0 ||
        thread.loops > 0
      // Le dernier mot du journal, pour un fil au repos : entre la création et le
      // premier statut du CLI, le fil est `idle` sans avoir rien fait, et le prendre
      // pour fini clôturerait le tir à sa naissance.
      const dead = thread.status === 'interrupted' || thread.status === 'error'
      const [verdict] = working ? [] : this.log.latest(run.conversationId, ['turn.completed', 'error'], 1)

      if (working || (!verdict && !dead)) {
        if (now - run.startedAt < maxDurationMinutes * 60_000) continue
        const reason = `Durée maximale atteinte (${maxDurationMinutes} min) : le tir a été interrompu.`
        this.log.append(run.conversationId, {
          type: 'error',
          code: 'schedule_timeout',
          message: reason,
          recoverable: true,
        })
        await this.sessions.terminate(run.conversationId)
        await this.close(run, 'timed_out', now, reason)
        continue
      }

      // Arrêté par le délai de refus (#687), quel que soit le statut où l'interruption a
      // laissé le fil (`idle` pour Claude) et même si un `turn.completed` a suivi : le fil
      // en garde la raison, le bilan aussi. Une session neuve par tir : l'erreur est la sienne.
      const timedOut = this.log
        .latest(run.conversationId, ['error'], 20)
        .find((entry) => entry.event.type === 'error' && entry.event.code === REPLY_TIMEOUT_CODE)
      if (timedOut?.event.type === 'error') {
        await this.close(run, 'failed', now, timedOut.event.message)
      } else if (thread.status === 'interrupted') {
        await this.close(run, 'failed', now, 'Tir interrompu avant sa fin (arrêt manuel ou redémarrage de Solera).')
      } else if (thread.status === 'error' || verdict?.event.type === 'error') {
        const message = verdict?.event.type === 'error' ? verdict.event.message : 'Le CLI a terminé en erreur.'
        await this.close(run, 'failed', now, message)
      } else {
        await this.close(run, 'succeeded', now, null)
      }
    }
  }

  private async close(
    run: ScheduledRunRow,
    status: 'succeeded' | 'failed' | 'timed_out',
    now: number,
    error: string | null,
  ): Promise<void> {
    const reply = run.conversationId ? this.log.lastAssistantText(run.conversationId) : null
    this.ctx.db
      .update(scheduledRuns)
      .set({
        status,
        finishedAt: now,
        error,
        summary: reply ? clip(reply, SUMMARY_MAX_CHARS) : null,
      })
      .where(eq(scheduledRuns.id, run.id))
      .run()
    if (run.conversationId) await this.retireRunTree(run.conversationId)
  }

  /**
   * Retire l'arbre d'un tir clos s'il n'a rien produit (#249). Au mieux : un arbre qui
   * résiste reste au nettoyage du chantier, et le tir est clos quoi qu'il arrive.
   */
  private async retireRunTree(conversationId: string): Promise<void> {
    if (!this.cleanup) return
    try {
      const found = this.ctx.db
        .select({ tree: worktrees, project: projects })
        .from(conversations)
        .innerJoin(worktrees, eq(worktrees.id, conversations.worktreeId))
        .innerJoin(projects, eq(projects.id, worktrees.projectId))
        .where(eq(conversations.id, conversationId))
        .get()
      if (!found?.tree.name.startsWith(RUN_BRANCH_PREFIX)) return
      // Une autre session ouverte depuis dans l'arbre le garde : on ne le retire pas sous elle.
      const residents = this.ctx.db
        .select({ id: conversations.id })
        .from(conversations)
        .where(and(eq(conversations.worktreeId, found.tree.id), isNull(conversations.archivedAt)))
        .all()
      if (residents.some((entry) => entry.id !== conversationId)) return
      if (!(await worktreeUntouched(found.tree))) return
      // Le nettoyage du chantier, comme d'un clic : il arrête ce qui tourne dans l'arbre,
      // range le fil du tir (archivé, toujours lisible depuis sa tâche), libère son CLI
      // et ses captures, puis retire le dossier et la branche.
      await this.cleanup.run(found.project, { path: found.tree.path, deleteBranch: true, stopServices: true })
    } catch (err) {
      this.logger?.warn({ err, conversationId }, 'arbre du tir planifié non retiré')
    }
  }

  /** Le dépôt d'un arbre : le dossier de son projet. */
  private projectPathOf(tree: WorktreeRow): string | null {
    return this.ctx.db.select({ path: projects.workspacePath }).from(projects).where(eq(projects.id, tree.projectId)).get()?.path ?? null
  }
}

/** Date et heure locales du serveur, compactes : c'est ce qui titre un tir. */
function stamp(ts: number): string {
  const date = new Date(ts)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** La même heure, réduite à ce qu'un nom de branche accepte : `20261111-0930`. */
function branchStamp(ts: number): string {
  const date = new Date(ts)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`
}

/** Ce que l'agent d'un tir hors projet doit savoir du dossier où il s'ouvre. */
const PLACE_LINES: Record<AgentActionRow['scope'], string | null> = {
  project: null,
  vault: "Tu travailles dans le vault de Solera, le Savoir : des notes markdown liées entre elles, que d'autres lisent et écrivent aussi. Ne déplace ni ne renomme une note sans que la consigne le demande.",
  instance: "Tu travailles dans le dossier de données de cette instance Solera : sa base, ses journaux et ses paramètres. Lis autant qu'il faut, mais n'écris ni ne supprime rien que la consigne ne nomme : le serveur s'en sert pendant que tu tournes.",
  none: null,
}

const RUN_OUTCOMES: Record<ScheduledRunRow['status'], string> = {
  checking: 'en vérification',
  running: 'encore en cours',
  succeeded: 'terminé normalement',
  failed: 'en échec',
  timed_out: 'interrompu pour durée maximale dépassée',
  skipped: 'sauté',
}

/**
 * Le premier message d'un tir : ce que l'agent doit savoir de sa situation, puis le
 * prompt de la tâche.
 *
 * Rédigé pour le modèle, en français comme le reste de ce que Solera injecte. Il dit
 * d'abord que personne n'est au clavier : un agent qui pose une question ou attend une
 * permission resterait suspendu jusqu'à la durée maximale, pour rien.
 *
 * Une session neuve ne sait rien du tir précédent. Sa date, son fil et sa dernière
 * réponse sont la continuité minimale ; le reste passe par la mémoire du projet et les
 * cartes. Le prompt peut aussi les citer où il veut par `{{date}}`,
 * `{{previous_run_date}}`, `{{previous_run_url}}` et `{{previous_run_summary}}`.
 */
export function buildRunPrompt(input: {
  task: Pick<AgentActionRow, 'label' | 'prompt' | 'projectId' | 'scope' | 'scheduleMaxMinutes' | 'replyTimeoutMinutes'>
  trigger: ScheduleRunTrigger
  firedAt: number
  previous: Pick<ScheduledRunRow, 'startedAt' | 'status' | 'conversationId' | 'summary' | 'error'> | null
  publicUrl: string
  /** Ce que la vérification a écrit, quand elle a laissé partir ce tour. */
  checkOutput?: string | null
  /** Le worktree neuf où le tir s'ouvre ; absent à la racine du projet. */
  worktree?: { branch: string; base: string } | null
}): string {
  const { task, trigger, firedAt, previous, publicUrl } = input
  const checkOutput = input.checkOutput?.trim() ?? ''
  const date = stamp(firedAt)
  const previousDate = previous ? stamp(previous.startedAt) : ''
  const previousUrl = previous?.conversationId
    ? `${publicUrl.replace(/\/+$/, '')}${task.projectId ? `/p/${task.projectId}` : ''}/c/${previous.conversationId}`
    : ''
  const previousSummary = previous?.summary ?? ''

  const header = [
    `[Tâche planifiée Solera « ${task.label} » — tir du ${date}${trigger === 'manual' ? ', lancé à la main' : ''}]`,
    '',
    `Tu tournes seul, dans une session neuve ouverte par le planificateur de Solera : personne n'est au clavier. Ne pose pas de question et ne demande pas de confirmation, personne n'y répondrait : décide, et note tes hypothèses dans ta réponse finale. Ce qui demande un accord ou sort de la consigne, ouvre une carte (\`write_cards\` (type \`create\`)) plutôt que de le faire. Le tir est interrompu au bout de ${task.scheduleMaxMinutes} min, et une demande de permission restée ${effectiveReplyTimeoutMinutes({ replyTimeoutMinutes: task.replyTimeoutMinutes, maxDurationMinutes: task.scheduleMaxMinutes })} min sans réponse est refusée et arrête le tir. Ta dernière réponse sera transmise au tir suivant : fais-en un compte rendu court de ce que tu as trouvé et fait.`,
    '',
  ]

  const place = PLACE_LINES[task.scope]
  if (place) header.push(place, '')

  if (input.worktree) {
    header.push(
      `Tu travailles dans un worktree neuf, sur la branche \`${input.worktree.branch}\`, partie de \`${input.worktree.base}\` : rien de ce que tu y fais ne touche la racine du projet. Ce que tu veux garder, commite-le sur cette branche.`,
      '',
    )
  }

  if (previous) {
    header.push(
      `Tir précédent : ${previousDate}, ${RUN_OUTCOMES[previous.status]}${previous.error ? ` (${previous.error})` : ''}.`,
    )
    if (previous.conversationId) {
      header.push(`Sa session : ${previousUrl} (read_conversation avec l'id ${previous.conversationId} pour le lire).`)
    }
    header.push(
      previousSummary
        ? `Sa dernière réponse :\n${previousSummary.replace(/^/gm, '> ')}`
        : "Il n'a laissé aucune réponse.",
    )
  } else {
    header.push("C'est le premier tir de cette tâche.")
  }

  // Ce que la vérification a trouvé est la raison de ce tour : l'agent le reçoit même
  // si la consigne ne le cite pas, sans doublon si elle le cite.
  if (checkOutput && !/\{\{\s*check_output\s*\}\}/.test(task.prompt)) {
    header.push('', 'Le script de vérification de la tâche a laissé partir ce tour. Sa sortie :', '```', checkOutput, '```')
  }

  const variables: Record<string, string> = {
    date,
    previous_run_date: previousDate,
    previous_run_url: previousUrl,
    previous_run_summary: previousSummary,
    check_output: checkOutput,
  }
  const prompt = task.prompt.replace(/\{\{\s*(\w+)\s*\}\}/g, (whole, key: string) => variables[key] ?? whole)

  return `${header.join('\n')}\n\n---\n\n${prompt}`
}
