import { randomUUID } from 'node:crypto'
import { and, desc, eq, inArray, isNull, lt, ne } from 'drizzle-orm'
import type { FastifyBaseLogger } from 'fastify'
import {
  cardBlocks,
  cardReviews,
  cards,
  conversations,
  cardRunCards,
  cardRuns,
  projects,
  worktrees,
  writeTransaction,
  type CardRow,
  type CardRunCardRow,
  type CardRunRow,
  type ProjectRow,
} from '@solera/db'
import {
  cardBranchName,
  parseAgentConfig,
  DEFAULT_CARD_RUN_CONCURRENCY,
  CARD_RUN_BUSY_STATUSES,
  type AgentConfig,
  CARD_CLOSED_COLUMNS,
  type ConversationStatus,
  isConfined,
  type LaunchCardRunCardBody,
  type CardRunBlockReason,
  type CardRunBlockerDto,
  type CardRunExcludedReason,
  type CardRunPlanCardDto,
  type CardRunPlanDto,
  type CardRunCardDto,
  type CardRunDto,
  type StartCardRunBody,
  type UpdateCardRunBody,
} from '@solera/protocol'
import type { AgentRegistry } from '../agents/registry.js'
import { advanceCardOnLaunch } from '../cards/create.js'
import { addCardNote } from '../cards/notes.js'
import { ensureParentBranch, parentBranchOf } from '../cards/parent-branch.js'
import { hasOwnSession } from '../cards/tree.js'
import { createConversation } from '../conversations/create.js'
import { readGitStatus } from '../git.js'
import type { AppContext } from '../http/context.js'
import { badRequest, conflict, HttpError } from '../http/errors.js'
import type { Notifications } from '../notifications/dispatcher.js'
import type { SessionManager } from '../sessions/session-manager.js'
import { inheritedConfig } from '../conversations/config-inheritance.js'
import { errorMessage } from '../text.js'
import { createWorktree } from '../worktrees/create.js'
import { deriveStatus, layerCards, type DerivedStatus } from './graph.js'

/** Le pilotage relit ses jalons à ce rythme : assez pour enchaîner sans qu'on attende. */
const POLL_MS = 2_000

/** Au-delà, un lancement resté en plan est réputé interrompu par un redémarrage. */
const STALE_LAUNCH_MS = 5 * 60_000

/** Ce que ce module attend de l'aiguillage des notifications. */
export type CardRunNotifier = Pick<Notifications, 'dispatch'>

/** Pourquoi une carte attend, en clair, pour la note et la notification. */
const BLOCK_WORDS: Record<CardRunBlockReason, string> = {
  to_clarify: 'elle est « à préciser » : sa session attend tes réponses',
  awaiting_input: 'sa session attend une permission ou une réponse',
  error: 'sa session est en erreur',
  interrupted: 'sa session a été interrompue',
  idle: 'sa session est au repos sans PR à fusionner',
  escalated: 'sa revue a atteint son plafond de tours, et tu tranches',
  merge_failed: 'sa fusion dans la branche de la carte mère a échoué',
  review_closed: 'sa revue est close sans fusion',
}

/**
 * Raisons déjà signalées par ailleurs : une demande de permission notifie d'elle-même,
 * et le plafond de revue dépose une décision.
 */
const ALREADY_NOTIFIED: ReadonlySet<CardRunBlockReason> = new Set(['awaiting_input', 'escalated'])

interface Facts {
  run: CardRunRow
  parent: CardRow
  project: ProjectRow
  rows: CardRunCardRow[]
  cards: Map<string, CardRow>
  blockers: Map<string, CardRunBlockerDto[]>
  layers: Map<string, number>
  sessions: Map<string, { id: string; title: string; status: ConversationStatus; worktreeName: string | null }>
  derived: Map<string, DerivedStatus>
}

/**
 * Le pilotage des jalons lancés (#72) : c'est le serveur qui conduit, pas une session.
 *
 * Chaque tour relit les jalons vivants, déduit l'état de leurs cartes, et lance celles
 * dont les bloqueurs sont terminés tant qu'il reste des places. Une carte bloquée
 * (« à préciser », session en erreur, revue au plafond…) libère sa place et n'arrête que
 * celles qui en dépendent ; le propriétaire du jalon est prévenu une fois par raison.
 *
 * Une carte se lance comme une personne l'aurait fait depuis le board : sa propre
 * branche, partie de celle du jalon (qui porte déjà le travail de ses bloqueurs), une
 * session rattachée à la carte, et la consigne de livraison de #68, qui finit par la
 * fusion dans la branche du jalon. La fin d'une carte, c'est cette fusion.
 *
 * À la main (#186), le tour ne lance rien : une personne lance les cartes une à une
 * (`launchByHand`), et le pilotage fait le reste, adoption, blocages et fin compris.
 *
 * Les limites de `start_session` (lancements par heure, profondeur de chaîne) ne
 * s'appliquent pas : elles gardent d'un agent qui s'emballe, et ici c'est une personne
 * qui a lancé, avec une concurrence bornée par `MAX_CARD_RUN_CONCURRENCY`.
 */
export class CardRuns {
  private timer: NodeJS.Timeout | null = null
  private running: Promise<void> | null = null
  private logger: FastifyBaseLogger | null = null

  constructor(
    private readonly ctx: AppContext,
    private readonly sessions: SessionManager,
    private readonly registry: AgentRegistry,
    private readonly notifications?: CardRunNotifier,
  ) {}

  start(logger: FastifyBaseLogger): void {
    this.logger = logger
    this.timer = setInterval(() => void this.sweep(), POLL_MS)
    this.timer.unref()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  // --- l'aperçu et le lancement -----------------------------------------------------

  /** Ce que ferait le lancement de ce jalon, sans rien lancer. */
  plan(parent: CardRow): CardRunPlanDto {
    const children = this.children(parent.id)
    const childIds = children.map((child) => child.id)
    const running = this.currentSessions(childIds)
    const { layers, cycle } = layerCards(childIds, this.edgesInto(childIds))
    const blockers = this.unfinishedBlockers(childIds)

    const planned: CardRunPlanCardDto[] = children.map((child) => {
      const excludedReason = exclusionOf(child)
      const blockedBy = blockers.get(child.id) ?? []
      return {
        cardId: child.id,
        number: child.number,
        title: child.title,
        layer: layers.get(child.id) ?? -1,
        status: excludedReason ? 'excluded' : running.has(child.id) ? 'running' : blockedBy.length > 0 ? 'waiting' : 'ready',
        excludedReason,
        blockedBy,
      }
    })
    planned.sort((a, b) => a.layer - b.layer || a.number - b.number)
    const byId = new Map(children.map((child) => [child.id, child]))
    return {
      cardId: parent.id,
      cards: planned,
      cycle: cycle.map((id) => byId.get(id)!.number).sort((a, b) => a - b),
      branch: parentBranchOf(parent),
    }
  }

  /**
   * Lance un jalon : enregistre le pilotage et ses cartes, puis laisse le prochain tour
   * lancer ce qui est prêt. Refusé s'il en tourne déjà un, s'il y a un cycle de
   * blocages, ou s'il n'y a rien à lancer.
   */
  async launch(parent: CardRow, project: ProjectRow, userId: string, body: StartCardRunBody): Promise<CardRunDto> {
    return this.read(await this.open(parent, project, userId, body))
  }

  private async open(parent: CardRow, project: ProjectRow, userId: string, body: StartCardRunBody): Promise<CardRunRow> {
    if (this.activeRun(parent.id)) throw conflict('card_run_running', 'This card run is already running.')
    if (!(await readGitStatus(project.workspacePath))) {
      throw badRequest('not_a_repository', 'This project is not a git repository.')
    }
    const plan = this.plan(parent)
    if (plan.cycle.length > 0) {
      throw conflict('card_run_cycle', 'Cards {cards} block each other.', { cards: plan.cycle.map((n) => `#${n}`).join(', ') })
    }
    const taken = plan.cards.filter((card) => card.status !== 'excluded')
    if (taken.length === 0) throw badRequest('card_run_empty', 'This card has no child left to launch.')

    // Un confinement que ce serveur ne sait pas donner refuse le jalon d'emblée, plutôt
    // que chacune de ses cartes à son tour.
    const environment = this.sessions.environments.forAutonomous(project.id, body.confined, 'delegated')
    await this.sessions.environments.assertAvailable(project.id, environment)
    const config = body.config ?? this.defaultConfig(project, userId)
    const running = this.currentSessions(taken.map((card) => card.cardId))
    const now = Date.now()
    const runId = randomUUID()
    writeTransaction(this.ctx.db, (tx) => {
      tx.insert(cardRuns)
        .values({
          id: runId,
          projectId: project.id,
          cardId: parent.id,
          state: 'running',
          mode: body.mode,
          concurrency: body.concurrency,
          confined: body.confined,
          config: JSON.stringify(config),
          startedBy: userId,
          createdAt: now,
          updatedAt: now,
        })
        .run()
      for (const card of taken) {
        // Une carte déjà au travail est suivie, pas relancée : sa session compte parmi
        // les places, et sa fin débloque les autres comme n'importe quelle carte.
        const session = running.get(card.cardId)
        const override = body.cards[card.cardId]
        tx.insert(cardRunCards)
          .values({
            runId,
            cardId: card.cardId,
            config: override ? JSON.stringify(override) : null,
            launch: session ? 'launched' : 'queued',
            conversationId: session?.id ?? null,
            launchedAt: session ? now : null,
            updatedAt: now,
          })
          .run()
      }
    })
    const confined = isConfined(environment) ? ', confinées et sans demandes d\'autorisation' : ''
    this.note(
      parent.id,
      userId,
      body.mode === 'auto'
        ? `Pilotage lancé : ${taken.length} étape(s), ${body.concurrency} session(s) en parallèle au plus${confined}. Les étapes se fusionnent dans \`${plan.branch}\`.`
        : `Pilotage lancé à la main : ${taken.length} étape(s) suivie(s), lancées une à une${confined}. Les étapes se fusionnent dans \`${plan.branch}\`.`,
    )
    // Le premier tour sans attendre : l'aperçu promettait des départs immédiats.
    void this.sweep()
    return this.runRow(runId)
  }

  /**
   * Lance une carte du jalon à la main (LCH-8), par le même chemin que le tour : sa
   * branche partie de celle du jalon, sa mission, la carte « en cours ». Sans pilotage
   * vivant, un pilotage à la main s'ouvre, avec les refus du lancement ; un pilotage
   * vivant la prend telle quelle, sans regarder ni la concurrence ni la pause : la pause
   * arrête les lancements du serveur, et ici c'est une personne qui décide. La session
   * est à elle.
   *
   * Refusé si la carte n'est pas une enfant ouverte, acceptée, sans bloqueur ouvert, ou si une session la porte déjà.
   */
  async launchByHand(parent: CardRow, project: ProjectRow, userId: string, cardId: string, body: LaunchCardRunCardBody): Promise<CardRunDto> {
    const card = this.ctx.db.select().from(cards).where(eq(cards.id, cardId)).get()
    const ready =
      card !== undefined &&
      card.parentId === parent.id &&
      exclusionOf(card) === null &&
      !this.unfinishedBlockers([card.id]).has(card.id)
    if (!ready) throw conflict('card_run_card_not_ready', 'This card is not an open, accepted child of the run without open blockers.')
    if (this.currentSessions([card.id]).has(card.id)) throw conflict('card_run_card_running', 'This card already has a session.')

    const run =
      this.activeRun(parent.id) ??
      (await this.open(parent, project, userId, { mode: 'manual', concurrency: DEFAULT_CARD_RUN_CONCURRENCY, cards: {}, confined: body.confined }))
    // Une enfant arrivée depuis le lancement n'est peut-être pas encore dans la file.
    this.adoptNewChildren(run, Date.now())
    // Pris comme le tour le prend, pour qu'un tour en cours ne la lance pas une seconde
    // fois ; mais aussi depuis un échec ou une session archivée, que le tour ne relance pas.
    const claimed = this.ctx.db
      .update(cardRunCards)
      .set({ launch: 'launching', updatedAt: Date.now() })
      .where(and(eq(cardRunCards.runId, run.id), eq(cardRunCards.cardId, card.id), ne(cardRunCards.launch, 'launching')))
      .run()
    if (claimed.changes === 0) throw conflict('card_run_card_running', 'This card already has a session.')
    const facts = this.gather(run)!
    const row = facts.rows.find((entry) => entry.cardId === card.id)!
    const failure = await this.startCard(run, facts, row, userId)
    if (failure !== null) {
      throw new HttpError(500, 'card_run_card_launch_failed', 'Card #{number} could not be launched: {error}', { number: card.number, error: failure })
    }
    this.note(parent.id, userId, `Carte #${card.number} lancée à la main.`)
    return this.read(this.runRow(run.id))
  }

  /** Pause, reprise, arrêt, concurrence, mode et confinement. */
  async update(run: CardRunRow, userId: string, body: UpdateCardRunBody): Promise<CardRunDto> {
    if (run.state !== 'running' && run.state !== 'paused') {
      throw conflict('card_run_ended', 'This card run has ended.')
    }
    const now = Date.now()
    const patch: Partial<CardRunRow> = { updatedAt: now }
    // Revérifié avant toute écriture : un confinement que ce serveur ne sait pas donner
    // ne change rien, pas même le reste de la demande.
    const confinedChanged = body.confined !== undefined && body.confined !== run.confined
    const environment = confinedChanged ? this.sessions.environments.forAutonomous(run.projectId, body.confined ?? null, 'delegated') : null
    if (environment) await this.sessions.environments.assertAvailable(run.projectId, environment)
    if (body.concurrency !== undefined) patch.concurrency = body.concurrency
    if (body.state !== undefined && body.state !== run.state) {
      patch.state = body.state
      if (body.state === 'stopped') patch.endedAt = now
      const words = { running: 'Pilotage repris.', paused: 'Pilotage en pause : plus aucun lancement, les sessions en cours continuent.', stopped: 'Pilotage arrêté : les étapes qui attendaient ne partiront pas, les sessions en cours continuent.' }
      this.note(run.cardId, userId, words[body.state])
    }
    if (body.mode !== undefined && body.mode !== run.mode) {
      patch.mode = body.mode
      this.note(
        run.cardId,
        userId,
        body.mode === 'manual'
          ? 'Pilotage repassé à la main : plus aucun lancement, les sessions en cours continuent.'
          : (patch.state ?? run.state) === 'paused'
            ? 'Pilotage passé en autonome : les lancements reprendront avec lui.'
            : `Pilotage passé en autonome : Solera lance les étapes prêtes, ${patch.concurrency ?? run.concurrency} session(s) en parallèle au plus.`,
      )
    }
    if (environment) {
      patch.confined = body.confined ?? null
      const how = isConfined(environment) ? 'confinées, sans demandes d\'autorisation' : 'non confinées'
      this.note(
        run.cardId,
        userId,
        body.confined === null || body.confined === undefined
          ? `Les prochaines sessions du pilotage suivront le paramètre du projet : ${how}.`
          : `Les prochaines sessions du pilotage seront ${how}.`,
      )
    }
    this.ctx.db.update(cardRuns).set(patch).where(eq(cardRuns.id, run.id)).run()
    if (patch.state === 'running' || patch.mode === 'auto') void this.sweep()
    return this.read(this.runRow(run.id))
  }

  /** Le pilotage vivant d'une parente, ou à défaut le dernier ; null si elle n'a jamais été lancée. */
  latestRun(parentId: string): CardRunRow | null {
    return (
      this.activeRun(parentId) ??
      this.ctx.db.select().from(cardRuns).where(eq(cardRuns.cardId, parentId)).orderBy(desc(cardRuns.createdAt)).limit(1).get() ??
      null
    )
  }

  /** Les pilotages vivants d'un projet, en marche ou en pause, le plus ancien d'abord (#116). */
  activeRuns(projectId: string): CardRunRow[] {
    return this.ctx.db
      .select()
      .from(cardRuns)
      .where(and(eq(cardRuns.projectId, projectId), inArray(cardRuns.state, ['running', 'paused'])))
      .orderBy(cardRuns.createdAt)
      .all()
  }

  read(run: CardRunRow): CardRunDto {
    const facts = this.gather(run)
    const config = parseAgentConfig(run.config)
    const list: CardRunCardDto[] = facts
      ? facts.rows.map((row) => {
          const card = facts.cards.get(row.cardId)!
          const derived = facts.derived.get(row.cardId)!
          const session = facts.sessions.get(row.cardId) ?? null
          const own = row.config ? parseAgentConfig(row.config) : null
          return {
            cardId: row.cardId,
            number: card.number,
            title: card.title,
            layer: facts.layers.get(row.cardId) ?? -1,
            status: derived.status,
            blockReason: derived.blockReason,
            blockedBy: facts.blockers.get(row.cardId) ?? [],
            conversationId: session?.id ?? row.conversationId,
            conversationTitle: session?.title ?? null,
            conversationStatus: session?.status ?? null,
            worktreeName: session?.worktreeName ?? null,
            agent: own?.agent ?? null,
            model: own?.model ?? null,
            error: row.error,
          }
        })
      : []
    list.sort((a, b) => a.layer - b.layer || a.number - b.number)
    return {
      id: run.id,
      cardId: run.cardId,
      cardNumber: facts?.parent.number ?? 0,
      cardTitle: facts?.parent.title ?? '',
      state: run.state,
      mode: run.mode,
      concurrency: run.concurrency,
      confined: run.confined,
      agent: config.agent,
      model: config.model,
      branch: facts ? parentBranchOf(facts.parent) : '',
      busy: list.filter((card) => CARD_RUN_BUSY_STATUSES.includes(card.status)).length,
      cards: list,
      createdAt: run.createdAt,
      endedAt: run.endedAt,
    }
  }

  // --- le tour ----------------------------------------------------------------------

  /**
   * Un tour. Un appel pendant qu'un tour tourne rend celui-ci plutôt que d'en empiler
   * un second : qui attend le tour (le lancement, un test) attend bien le travail fait.
   */
  sweep(now = Date.now()): Promise<void> {
    this.running ??= this.round(now).finally(() => {
      this.running = null
    })
    return this.running
  }

  private async round(now: number): Promise<void> {
    // Un lancement resté en plan par un redémarrage repart en file.
    this.ctx.db
      .update(cardRunCards)
      .set({ launch: 'queued', updatedAt: now })
      .where(and(eq(cardRunCards.launch, 'launching'), lt(cardRunCards.updatedAt, now - STALE_LAUNCH_MS)))
      .run()

    const runs = this.ctx.db.select().from(cardRuns).where(inArray(cardRuns.state, ['running', 'paused'])).all()
    for (const run of runs) {
      try {
        await this.tick(run, now)
      } catch (err) {
        this.logger?.error({ err, run: run.id }, 'tour de pilotage en echec')
      }
    }
  }

  private async tick(run: CardRunRow, now: number): Promise<void> {
    this.adoptNewChildren(run, now)
    const facts = this.gather(run, now)
    if (!facts) {
      this.ctx.db.update(cardRuns).set({ state: 'stopped', endedAt: now, updatedAt: now }).where(eq(cardRuns.id, run.id)).run()
      return
    }

    // Une carte prise en main ailleurs (une session ouverte depuis le board) est adoptée.
    for (const row of facts.rows) {
      const session = facts.sessions.get(row.cardId)
      if (row.launch === 'queued' && session) {
        this.ctx.db
          .update(cardRunCards)
          .set({ launch: 'launched', conversationId: session.id, launchedAt: now, updatedAt: now })
          .where(and(eq(cardRunCards.runId, run.id), eq(cardRunCards.cardId, row.cardId)))
          .run()
        row.launch = 'launched'
        row.launchedAt = now
        facts.derived.set(row.cardId, this.derive(facts, row, now))
      }
    }

    await this.signalBlocks(facts)

    const statuses = [...facts.derived.values()].map((entry) => entry.status)
    if (statuses.every((status) => status === 'done' || status === 'abandoned')) {
      this.ctx.db.update(cardRuns).set({ state: 'finished', endedAt: now, updatedAt: now }).where(eq(cardRuns.id, run.id)).run()
      this.note(run.cardId, null, 'Pilotage terminé : toutes les étapes sont closes. Solera ouvre la PR de sa branche vers la branche par défaut.')
      return
    }
    // À la main, une personne lance : le tour adopte, suit et termine, sans rien lancer.
    if (run.state !== 'running' || run.mode !== 'auto') return

    let free = run.concurrency - statuses.filter((status) => CARD_RUN_BUSY_STATUSES.includes(status)).length
    const ready = facts.rows
      .filter((row) => facts.derived.get(row.cardId)?.status === 'queued')
      .sort((a, b) => {
        const left = facts.cards.get(a.cardId)!
        const right = facts.cards.get(b.cardId)!
        return (facts.layers.get(a.cardId) ?? 0) - (facts.layers.get(b.cardId) ?? 0) || left.number - right.number
      })
    for (const row of ready) {
      if (free <= 0) break
      // Relu juste avant : une pause posée pendant un lancement lent doit l'emporter.
      const state = this.ctx.db.select({ state: cardRuns.state }).from(cardRuns).where(eq(cardRuns.id, run.id)).get()?.state
      if (state !== 'running') break
      // Relue aussi : la session de la mère a pu terminer l'étape elle-même pendant un
      // lancement précédent (#451), ou une session s'y rattacher (#468) — celle d'une
      // personne qui la reprend, ou un `startCard` du même tour. Le tour suivant l'adopte.
      // Passée « en cours » à la main sans session, elle part quand même : sinon le jalon
      // ne finirait jamais. Sans `await` d'ici à la prise, la mère ne peut plus la ranger
      // ensuite : une étape « en lancement » appartient à sa future session.
      const column = this.ctx.db.select({ column: cards.column }).from(cards).where(eq(cards.id, row.cardId)).get()?.column
      if (column === undefined || CARD_CLOSED_COLUMNS.includes(column) || hasOwnSession(this.ctx.db, row.cardId)) continue
      const claimed = this.ctx.db
        .update(cardRunCards)
        .set({ launch: 'launching', updatedAt: Date.now() })
        .where(and(eq(cardRunCards.runId, run.id), eq(cardRunCards.cardId, row.cardId), eq(cardRunCards.launch, 'queued')))
        .run()
      if (claimed.changes === 0) continue
      free -= 1
      await this.startCard(run, facts, row)
    }
  }

  /**
   * Lance la session d'une carte, dans sa branche partie de celle du jalon, au nom de
   * `userId` (celui qui a lancé le jalon, ou qui lance la carte à la main). Rend la raison
   * si elle n'a pas pu partir : la carte est en échec, notée, et le propriétaire prévenu.
   */
  private async startCard(run: CardRunRow, facts: Facts, row: CardRunCardRow, userId = run.startedBy): Promise<string | null> {
    const card = facts.cards.get(row.cardId)!
    const where = and(eq(cardRunCards.runId, run.id), eq(cardRunCards.cardId, row.cardId))
    try {
      const base = await ensureParentBranch(this.ctx.db, facts.project, facts.parent)
      const worktreeId = await this.cardWorktree(facts.project, userId, card, base)
      const wanted = parseAgentConfig(row.config ?? run.config)
      const config = await this.registry.adapter(wanted.agent).resolveDefaults(wanted)
      const conversation = await createConversation(this.ctx.db, this.sessions, {
        projectId: facts.project.id,
        userId,
        agent: config.agent,
        config,
        worktreeId,
        cardId: card.id,
        title: card.title,
        origin: null,
        autonomous: { confined: run.confined, launch: 'delegated' },
        firstMessage: {
          clientMessageId: randomUUID(),
          text: mission(card, facts.parent, base),
          attachments: [],
          mentions: [],
          skills: [],
        },
      })
      advanceCardOnLaunch(this.ctx, card.id, userId)
      const now = Date.now()
      this.ctx.db
        .update(cardRunCards)
        .set({ launch: 'launched', conversationId: conversation.id, launchedAt: now, error: null, updatedAt: now })
        .where(where)
        .run()
      this.sessions.statusBus.emit('lists', { conversationId: conversation.id })
      return null
    } catch (err) {
      const reason = errorMessage(err)
      this.ctx.db.update(cardRunCards).set({ launch: 'failed', error: reason, updatedAt: Date.now() }).where(where).run()
      this.note(run.cardId, null, `La carte #${card.number} n'a pas pu être lancée : ${reason}`)
      this.note(card.id, null, `Session non lancée par le pilotage : ${reason}`)
      await this.notify(facts, card, `n'a pas pu être lancée : ${reason}`)
      this.logger?.warn({ err, card: card.id }, 'carte du pilotage non lancee')
      return reason
    }
  }

  /**
   * L'arbre de la carte : celui qu'elle a déjà s'il n'a pas été retiré, sinon un neuf sur
   * sa branche (reprise telle quelle si elle existe, sinon partie de celle du jalon).
   */
  private async cardWorktree(project: ProjectRow, userId: string, card: CardRow, base: string): Promise<string> {
    const name = cardBranchName(card.number, card.title)
    const existing = this.ctx.db
      .select({ id: worktrees.id })
      .from(worktrees)
      .where(and(eq(worktrees.projectId, project.id), eq(worktrees.name, name), isNull(worktrees.removedAt)))
      .get()
    if (existing) return existing.id
    return (await createWorktree(this.ctx, project, userId, name, base, card.id)).id
  }

  /** Prévient une fois par raison quand une carte se bloque ; oublie la raison quand elle repart. */
  private async signalBlocks(facts: Facts): Promise<void> {
    for (const row of facts.rows) {
      const derived = facts.derived.get(row.cardId)!
      const reason = derived.status === 'blocked' ? derived.blockReason : null
      if (reason === row.notifiedBlock) continue
      this.ctx.db
        .update(cardRunCards)
        .set({ notifiedBlock: reason })
        .where(and(eq(cardRunCards.runId, facts.run.id), eq(cardRunCards.cardId, row.cardId)))
        .run()
      if (!reason) continue
      const card = facts.cards.get(row.cardId)!
      const waiting = this.dependents(facts, row.cardId)
      const tail = waiting.length > 0 ? ` ${waiting.map((n) => `#${n}`).join(', ')} l'attend(ent) ; les autres continuent.` : ' Aucune autre carte ne l’attend.'
      this.note(facts.run.cardId, null, `Carte #${card.number} bloquée : ${BLOCK_WORDS[reason]}.${tail}`)
      if (!ALREADY_NOTIFIED.has(reason)) await this.notify(facts, card, BLOCK_WORDS[reason], facts.sessions.get(row.cardId)?.id)
    }
  }

  /** Les cartes du jalon qui attendent celle-ci, directement ou non. */
  private dependents(facts: Facts, cardId: string): number[] {
    const inside = new Set(facts.rows.map((row) => row.cardId))
    const edges = this.edgesInto([...inside])
    const seen = new Set<string>()
    const stack = [cardId]
    while (stack.length > 0) {
      const id = stack.pop()!
      for (const edge of edges) {
        if (edge.sourceId === id && inside.has(edge.targetId) && !seen.has(edge.targetId)) {
          seen.add(edge.targetId)
          stack.push(edge.targetId)
        }
      }
    }
    return [...seen].map((id) => facts.cards.get(id)!.number).sort((a, b) => a - b)
  }

  private async notify(facts: Facts, card: CardRow, what: string, conversationId?: string): Promise<void> {
    await this.notifications
      ?.dispatch(facts.run.startedBy, {
        kind: 'decision',
        push: {
          title: `#${facts.parent.number} : étape #${card.number} bloquée`,
          body: `${card.title} : ${what}`,
          url: conversationId ? `/p/${facts.project.id}/c/${conversationId}` : `/p/${facts.project.id}/board`,
          tag: `card-run-${facts.run.id}-${card.id}`,
        },
      })
      .catch((err: unknown) => this.logger?.warn({ err }, 'notification du pilotage en echec'))
  }

  /** Les enfants acceptées et ouvertes ajoutées après le lancement entrent dans la file. */
  private adoptNewChildren(run: CardRunRow, now: number): void {
    const known = new Set(
      this.ctx.db.select({ cardId: cardRunCards.cardId }).from(cardRunCards).where(eq(cardRunCards.runId, run.id)).all().map((row) => row.cardId),
    )
    const fresh = this.children(run.cardId).filter(
      (child) => !known.has(child.id) && child.acceptedAt !== null && child.column !== 'done' && child.column !== 'abandoned',
    )
    if (fresh.length === 0) return
    for (const child of fresh) {
      this.ctx.db
        .insert(cardRunCards)
        .values({ runId: run.id, cardId: child.id, config: null, launch: 'queued', updatedAt: now })
        .onConflictDoNothing()
        .run()
    }
  }

  // --- lectures ---------------------------------------------------------------------

  /** Tout ce que le tour et la vue lisent d'un jalon ; null si la parente ou le projet ont disparu. */
  private gather(run: CardRunRow, now = Date.now()): Facts | null {
    const parent = this.ctx.db.select().from(cards).where(eq(cards.id, run.cardId)).get()
    const project = this.ctx.db.select().from(projects).where(eq(projects.id, run.projectId)).get()
    if (!parent || !project) return null
    // Une carte sortie du jalon (rattachée ailleurs) n'en fait plus partie.
    const rows = this.ctx.db
      .select({ row: cardRunCards })
      .from(cardRunCards)
      .innerJoin(cards, eq(cards.id, cardRunCards.cardId))
      .where(and(eq(cardRunCards.runId, run.id), eq(cards.parentId, parent.id)))
      .all()
      .map(({ row }) => row)
    const ids = rows.map((row) => row.cardId)
    const cardRows = ids.length > 0 ? this.ctx.db.select().from(cards).where(inArray(cards.id, ids)).all() : []
    const facts: Facts = {
      run,
      parent,
      project,
      rows,
      cards: new Map(cardRows.map((card) => [card.id, card])),
      blockers: this.unfinishedBlockers(ids),
      layers: layerCards(ids, this.edgesInto(ids)).layers,
      sessions: this.currentSessions(ids),
      derived: new Map(),
    }
    const reviews = this.latestReviews(ids)
    for (const row of rows) facts.derived.set(row.cardId, this.derive(facts, row, now, reviews.get(row.cardId)))
    return facts
  }

  private derive(facts: Facts, row: CardRunCardRow, now: number, review?: string): DerivedStatus {
    const card = facts.cards.get(row.cardId)!
    const session = facts.sessions.get(row.cardId)
    return deriveStatus(
      {
        column: card.column,
        toClarify: card.toClarifySince !== null,
        launch: row.launch,
        launchedAt: row.launchedAt,
        blocked: (facts.blockers.get(row.cardId) ?? []).length > 0,
        session: session ? { status: session.status } : null,
        review: review ?? this.latestReviews([row.cardId]).get(row.cardId) ?? null,
      },
      now,
    )
  }

  private children(parentId: string): CardRow[] {
    return this.ctx.db.select().from(cards).where(eq(cards.parentId, parentId)).all()
  }

  private edgesInto(ids: string[]): Array<{ sourceId: string; targetId: string }> {
    if (ids.length === 0) return []
    return this.ctx.db
      .select({ sourceId: cardBlocks.sourceId, targetId: cardBlocks.targetId })
      .from(cardBlocks)
      .where(inArray(cardBlocks.targetId, ids))
      .all()
  }

  /**
   * Les bloqueurs pas encore terminés de chaque carte, dans le jalon ou ailleurs. Un
   * bloqueur abandonné bloque toujours : son travail n'est pas dans la branche, et c'est
   * à une personne de retirer le lien si la carte peut s'en passer.
   */
  private unfinishedBlockers(ids: string[]): Map<string, CardRunBlockerDto[]> {
    const result = new Map<string, CardRunBlockerDto[]>()
    if (ids.length === 0) return result
    const inside = new Set(ids)
    const rows = this.ctx.db
      .select({ targetId: cardBlocks.targetId, sourceId: cards.id, number: cards.number, title: cards.title, column: cards.column, parentId: cards.parentId })
      .from(cardBlocks)
      .innerJoin(cards, eq(cards.id, cardBlocks.sourceId))
      .where(inArray(cardBlocks.targetId, ids))
      .all()
    for (const row of rows) {
      if (row.column === 'done') continue
      const list = result.get(row.targetId) ?? []
      list.push({ number: row.number, title: row.title, outside: !inside.has(row.sourceId), abandoned: row.column === 'abandoned' })
      result.set(row.targetId, list)
    }
    for (const list of result.values()) list.sort((a, b) => a.number - b.number)
    return result
  }

  /**
   * La session qui porte chaque carte : la plus récente qui n'est ni archivée, ni une
   * session de revue. C'est elle qui compte, même si une personne l'a ouverte à la main
   * pour reprendre la carte.
   */
  private currentSessions(ids: string[]): Facts['sessions'] {
    const result: Facts['sessions'] = new Map()
    if (ids.length === 0) return result
    const reviewers = new Set(
      this.ctx.db
        .select({ id: cardReviews.reviewerConversationId })
        .from(cardReviews)
        .where(inArray(cardReviews.cardId, ids))
        .all()
        .flatMap((row) => (row.id ? [row.id] : [])),
    )
    const rows = this.ctx.db
      .select({ id: conversations.id, cardId: conversations.cardId, title: conversations.title, status: conversations.status, worktreeName: worktrees.name })
      .from(conversations)
      .leftJoin(worktrees, eq(worktrees.id, conversations.worktreeId))
      .where(and(inArray(conversations.cardId, ids), isNull(conversations.archivedAt)))
      .orderBy(conversations.createdAt)
      .all()
    for (const row of rows) {
      if (!row.cardId || reviewers.has(row.id)) continue
      result.set(row.cardId, { id: row.id, title: row.title, status: row.status, worktreeName: row.worktreeName })
    }
    return result
  }

  /** L'état de la revue la plus récente de chaque carte. */
  private latestReviews(ids: string[]): Map<string, string> {
    const result = new Map<string, string>()
    if (ids.length === 0) return result
    const rows = this.ctx.db
      .select({ cardId: cardReviews.cardId, state: cardReviews.state })
      .from(cardReviews)
      .where(inArray(cardReviews.cardId, ids))
      .orderBy(cardReviews.updatedAt)
      .all()
    for (const row of rows) result.set(row.cardId, row.state)
    return result
  }

  private runRow(id: string): CardRunRow {
    return this.ctx.db.select().from(cardRuns).where(eq(cardRuns.id, id)).get()!
  }

  private activeRun(parentId: string): CardRunRow | null {
    return (
      this.ctx.db
        .select()
        .from(cardRuns)
        .where(and(eq(cardRuns.cardId, parentId), inArray(cardRuns.state, ['running', 'paused'])))
        .get() ?? null
    )
  }

  /** La configuration d'une session neuve dans ce projet : celle du projet, puis du compte. */
  private defaultConfig(project: ProjectRow, userId: string): AgentConfig {
    return inheritedConfig(this.ctx.db, { userId, projectId: project.id, agent: 'claude' })
  }

  private note(cardId: string, userId: string | null, body: string): void {
    addCardNote(this.ctx.db, { cardId, userId, body })
  }
}

/**
 * Pourquoi une enfant ne part pas avec sa parente, ni à la main ; null si rien ne l'écarte.
 * Une enfant qui a ses propres sous-cartes part comme les autres : sa session traite ses
 * étapes, et donne aux plus grosses leur propre session.
 */
function exclusionOf(child: CardRow): CardRunExcludedReason | null {
  if (child.acceptedAt === null) return 'not_accepted'
  if (child.column === 'done' || child.column === 'abandoned') return 'closed'
  return null
}

/**
 * Le premier message d'une étape lancée par le pilotage de sa carte mère : la phrase du
 * board, puis ce que la session ne peut pas deviner. La livraison (PR vers la branche de
 * la mère, revue, fusion) est dans son briefing, comme pour toute carte enfant ; ses
 * propres étapes, s'il y en a, aussi (`agents/overview.ts`).
 */
export function mission(card: CardRow, parent: CardRow, base: string): string {
  return [
    `Prends en charge la carte #${card.number} de ce projet.`,
    '',
    `C'est une étape de la carte #${parent.number} « ${parent.title} », dont l'utilisateur a lancé le pilotage : Solera en fait partir les étapes en parallèle, chacune dans son worktree, dans l'ordre de leurs liens « bloque ». Ton arbre part de \`${base}\`, qui contient déjà le travail des étapes qui bloquaient celle-ci ; d'autres sessions travaillent en même temps sur leurs propres branches.`,
    "Si quelque chose t'empêche d'avancer, dis-le et attends : seules les étapes qui dépendent de la tienne attendront avec toi.",
  ].join('\n')
}
