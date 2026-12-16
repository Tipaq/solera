import { randomUUID } from 'node:crypto'
import { resolve, sep } from 'node:path'
import { Cron } from 'croner'
import { and, asc, count, eq, gt, inArray, isNotNull, isNull, max, ne, or, sql } from 'drizzle-orm'
import type { FastifyBaseLogger } from 'fastify'
import {
  agentRequests,
  cardBlocks,
  conversationPaths,
  cards,
  conversations,
  projects,
  actions,
  users,
  worktrees,
  writeTransaction,
  type AgentRequestRow,
  type ConversationRow,
  type CommandActionRow,
  type ProjectRow,
} from '@solera/db'
import {
  DEFAULT_CHECK_TIMEOUT_SECONDS,
  DEFAULT_SCHEDULE_DURATION_MINUTES,
  DEFAULT_REPLY_TIMEOUT_MINUTES,
  MAX_REPLY_TIMEOUT_MINUTES,
  MIN_REPLY_TIMEOUT_MINUTES,
  effectiveReplyTimeoutMinutes,
  MAX_CHECK_SCRIPT_CHARS,
  MAX_CHECK_TIMEOUT_SECONDS,
  MIN_CHECK_TIMEOUT_SECONDS,
  checkScriptSchema,
  checkTimeoutSchema,
  MAX_SCHEDULE_DURATION_MINUTES,
  MAX_SCHEDULE_NAME_CHARS,
  MAX_SCHEDULE_PROMPT_CHARS,
  MIN_SCHEDULE_DURATION_MINUTES,
  MAX_SESSION_TITLE_CHARS,
  renameSessionBodySchema,
  taskReplyBodySchema,
  agentConfigSchema,
  createProjectActionBodySchema,
  updateProjectActionBodySchema,
  agentKindSchema,
  cardColumnSchema,
  formatSessionMessage,
  parseAgentConfig,
  scheduleCadenceSchema,
  scheduleWorktreeModeSchema,
  type ScheduleCadence,
  type AgentConfig,
  type AgentKind,
  type AgentModelDto,
  type CardColumn,
  type SoleraEvent,
  type WorktreeState,
  type ActionSchedulePatch,
  actionPlacementSchema,
  type ProjectActionRunResult,
  allowsRequest,
  type AgentRequestPolicy,
  isConfined,
  runsUnattended,
} from '@solera/protocol'
import type { ZodError } from 'zod'
import {
  createAction,
  deleteAction,
  loadAction,
  readActionCadence,
  unitsOrphanedBy,
  updateAction,
  type ActionRunner,
} from '../actions/actions.js'
import type { AgentRegistry } from '../agents/registry.js'
import { isCloseTarget, type CardClosure } from '../cards/close.js'
import { readAgentDraft } from '../cards/drafts.js'
import { advanceCardOnLaunch } from '../cards/create.js'
import { addCardNote } from '../cards/notes.js'
import { parentBranchFor } from '../cards/parent-branch.js'
import { recordCardMove } from '../cards/moves.js'
import { STEP_TO_COLUMNS, stepRefusal } from '../cards/steps.js'
import { resolveParent, setToClarify } from '../cards/tree.js'
import { createConversation } from '../conversations/create.js'
import { environmentOf } from '../environments/environments.js'
import { EnvironmentUnavailableError } from '../environments/provider.js'
import { inheritedConfig } from '../conversations/config-inheritance.js'
import { canSeeProject } from '../projects/scope.js'
import { acceptCardFiling, acceptDraft, acceptFiling, type AcceptDeps } from './request-accept.js'
import { adoptSessionTitle } from '../conversations/title.js'
import { moveConversation, planSessionCarry } from '../conversations/move.js'
import { conversationVisibleTo, inProject } from '../conversations/scope.js'
import type { EventLog } from '../events/event-log.js'
import { readGitStatus } from '../git.js'
import type { DecisionDeposit, Decisions } from '../decisions/decisions.js'
import type { AppContext } from '../http/context.js'
import { describeHttpError, HttpError } from '../http/errors.js'
import { Refusal } from './refusal.js'
import type { Forge } from '../reviews/forge.js'
import { ParentPullRequests, type ParentNotifier } from '../reviews/parent-pr.js'
import { Reviews } from '../reviews/reviews.js'
import { BranchBroker } from '../reviews/branch-broker.js'
import {
  appendOwnDescription,
  rewriteOwnCard,
  ownCardIdOf,
  PREPARING_TARGETS,
  cardByNumber,
  cardNumbers,
  createCardFor,
  linkOwnConversation,
  parseDueDay,
  relateCardsFor,
} from './card-gestures.js'
import { assertUsableWorkspace, insertProject } from '../projects/create.js'
import { defaultBase } from '../worktrees/assess.js'
import type { WorktreeStatusService } from '../worktrees/status-service.js'
import { createScheduledTask, findAgentAction, updateScheduledTask, type ScheduledTaskInput } from '../scheduler/tasks.js'
import { readUserSettings } from '../settings/user-settings.js'
import { createWorktree } from '../worktrees/create.js'
import { resolveConversationCwd } from '../workspace.js'
import {
  AWAITING_KINDS,
  describeCardFilingOutcome,
  describeDraftOutcome,
  describeFilingOutcome,
  filingTargetId,
  recheck,
  tellOutcome,
  type StaleReason,
} from './request-lifecycle.js'
import type { SessionManager } from './session-manager.js'

/**
 * Traite les demandes que les sessions adressent au daemon par leurs outils MCP :
 * lancer une autre session, créer une carte, planifier une tâche, lire le catalogue des
 * modèles, déclarer un projet, demander le rangement d'une conversation ou celui de
 * cartes du board, demander une décision.
 *
 * L'outil MCP appelle `perform`, qui traite la demande tout de suite (ADR 0004). La
 * table ne garde que ce qui doit survivre à l'appel : les lancements, les projets
 * déclarés, et les demandes qui attendent une personne.
 *
 * Les rangements sont de celles-là : l'agent apprend tout de suite que sa demande est
 * déposée, et c'est un clic, plus tard, qui l'accorde.
 *
 * Pour une **conversation**, la promesse vit alors dans la ligne (`accepted_at`) et non
 * en mémoire, pour survivre à un redémarrage du serveur, et c'est le balayage qui
 * l'applique — il tente, et le refus de `releaseRunner` devient la condition de réessai :
 * le déplacement a lieu dès que la conversation se tait.
 *
 * Une **décision** aussi : déposée tout de suite, tranchée plus tard par la route, et
 * c'est le balayage qui la fait échoir ou la retire d'une session archivée
 * (`decisions/decisions.ts`).
 *
 * Pour des **cartes**, rien à attendre ni à relâcher : le clic applique lui-même, dans
 * une transaction, et le balayage ne revoit jamais la demande. C'est le seul écart de
 * fond entre les deux, et il vient de ce qu'une carte n'héberge aucun process.
 *
 * Toutes les réponses sont du texte rédigé pour le modèle, en français comme le reste
 * des outils : c'est lui qui les lit, et une erreur doit lui dire quoi corriger.
 */

/** Le rythme du balayage : les rangements accordés, les décisions échues, les PR à fusionner. */
const SWEEP_MS = 500

/** Les genres qui, une fois déposés, attendent le clic d'une personne. */
const AWAITS_CLICK = new Set<AgentRequestRow['kind']>(AWAITING_KINDS)

/**
 * Profondeur maximale d'une chaîne de lancements : l'utilisateur ouvre une session, qui
 * en lance une, qui peut en lancer une dernière. Au-delà, chaque étage s'éloigne d'une
 * personne qui regarde, et c'est ainsi qu'un essaim se forme sans que personne l'ait voulu.
 */
const MAX_LAUNCH_DEPTH = 2

/**
 * Lancements réussis par heure et par compte, pour ce qui vient hors session. Une session
 * de Solera n'a pas de cadence : celle qui orchestre un jalon lance autant de cartes qu'il
 * en faut, et la profondeur des chaînes reste gardée par MAX_LAUNCH_DEPTH.
 */
export const LAUNCHES_PER_HOUR = 6

/** Une mission plus longue tient dans un fichier que la mission cite. */
export const MAX_LAUNCH_PROMPT_CHARS = 20000

const HOUR_MS = 60 * 60 * 1000

/**
 * Cadence la plus serrée qu'un agent peut poser. L'interface descend plus bas, mais là
 * une personne a choisi : une tâche à la minute créée sur un malentendu brûlerait un
 * quota entier avant que quiconque la voie.
 */
export const MIN_AGENT_SCHEDULE_MINUTES = 15

/** Tâches par projet au-delà desquelles un agent n'en ajoute plus. */
const MAX_AGENT_SCHEDULES_PER_PROJECT = 20

/**
 * Projets qu'une session peut déclarer en une heure.
 *
 * La borne sert ici et nulle part ailleurs, parce que `create_project` est la seule des
 * deux écritures de rangement qui n'attend pas de clic : un agent pris dans une boucle
 * d'erreur poserait cinquante projets avant que quiconque les voie. Le déplacement, lui,
 * est tenu par son invariant — une demande en attente à la fois.
 */
const PROJECTS_PER_HOUR = 1

/**
 * Cartes qu'une seule demande de changement peut porter. L'outil `update_cards`
 * (`apps/server/src/cards/mcp-tools.ts`) le dit à l'agent.
 *
 * Une liste existe pour le cas qui a ouvert la carte #54 — treize cartes finies restées
 * en « en cours » — et vingt le couvre largement. Au-delà, ce n'est plus une proposition
 * qu'une personne relit avant de cliquer.
 */
export const MAX_CARD_CHANGES = 20

/** Au-delà, la raison n'est plus une phrase et la demande ne se lit plus d'un coup. */
const MAX_CARD_MOVE_REASON_CHARS = 500

/** Les colonnes en toutes lettres, pour le texte rendu à l'agent. */
const COLUMN_WORDS: Record<CardColumn, string> = {
  todo: 'à faire',
  in_progress: 'en cours',
  review: 'à vérifier',
  done: 'terminé',
  abandoned: 'abandonné',
}

/** Une ligne de `request_card_change`, en clair, pour le texte rendu à l'agent. */
function describeCardChange(line: Extract<SoleraEvent, { type: 'card_filing.requested' }>['cards'][number]): string {
  const day = (ts: number | null) => (ts === null ? 'aucune' : new Date(ts).toLocaleDateString('fr-FR'))
  return [
    line.toColumn ? `vers « ${COLUMN_WORDS[line.toColumn]} »` : null,
    line.close ? 'clore : archiver ses sessions, retirer ses worktrees, supprimer ses branches fusionnées' : null,
    line.close?.abandon.length ? `abandonner ${line.close.abandon.map((card) => `#${card.number}`).join(', ')}` : null,
    line.parent ? (line.parent.to ? `sous #${line.parent.to.number}` : 'détachée de sa parente') : null,
    line.dueAt ? `échéance ${day(line.dueAt.to)}` : null,
    line.blocks ? `bloque ${line.blocks.map((card) => `#${card.number}`).join(', ')}` : null,
    line.unblocks ? `ne bloque plus ${line.unblocks.map((card) => `#${card.number}`).join(', ')}` : null,
  ]
    .filter((part) => part !== null)
    .join(', ')
}

/** Les genres dont le résultat change une liste de l'interface. */
const CHANGES_LISTS = new Set<AgentRequestRow['kind']>([
  'start_session',
  'create_card',
  'create_project',
  'move_conversation',
  'request_card_change',
  'move_card',
  'move_step_card',
  'append_card_description',
  'rewrite_card',
  'link_card',
  'relate_cards',
  'propose_cards',
])

/**
 * Les colonnes où un agent range sa carte seul, par `update_cards`, dans un sens comme
 * dans l'autre. L'outil (`apps/server/src/cards/mcp-tools.ts`) le dit à l'agent.
 *
 * Elles disent où en est le travail, et se reprennent d'un geste. `done` et `abandoned`
 * n'y sont pas, ni à l'arrivée ni au départ : ce sont des verdicts, et une personne les
 * pose — par l'interface, ou en accordant la demande que `update_cards` dépose.
 */
export const AGENT_CARD_COLUMNS: readonly CardColumn[] = ['todo', 'in_progress', 'review']

/**
 * Ce que `update_cards` applique seul sur sa carte : ces colonnes, plus « à préciser », qui n'en est pas une
 * mais un état de « à faire » (#83). La session y met sa carte quand elle attend des
 * réponses avant d'écrire du code (#67), et l'en sort en reprenant le travail.
 */
export const AGENT_CARD_TARGETS = [...AGENT_CARD_COLUMNS, 'to_clarify'] as const



/**
 * Qui demande : une session, ou un compte sans session.
 *
 * Le second cas est celui du MCP en mode global, un client branché de l'extérieur sur
 * toute l'instance (`docs/mcp.md`) : la demande porte un `user_id` et une conversation
 * vide. Il a l'`id` vide, pas de worktree ni de tâche d'origine, et tout ce qui tient à
 * une session (chaîne de lancements, note de provenance) ne s'y applique pas. Un `Pick`
 * et non la ligne entière, pour que le type dise ce que les traitements lisent vraiment ;
 * ceux qui ne valent que pour une session (rangements, décisions) gardent la ligne.
 */
type Requester = Pick<ConversationRow, 'id' | 'projectId' | 'userId' | 'agent' | 'worktreeId' | 'scheduleId' | 'title'>

/** Les genres qu'un compte sans session peut déposer : ni rangement ni décision, qui se proposent à lui. */
const GLOBAL_KINDS = new Set<AgentRequestRow['kind']>([
  'start_session',
  'create_card',
  'schedule_task',
  'list_models',
  'list_worktrees',
  'message_session',
  'interrupt_session',
  'reply_session',
])

/**
 * Les genres dont la ligne survit à l'appel, et qu'un outil servi par le serveur écrit
 * donc quand même : ceux qui attendent un clic, la chaîne et la cadence des lancements,
 * la cadence des projets déclarés.
 */
const RECORDED_KINDS = new Set<AgentRequestRow['kind']>([...AWAITING_KINDS, 'start_session', 'create_project'])

/** Qui demande, pour une demande qui ne passe pas par la table. */
export interface AgentRequestOrigin {
  /** Vide pour un compte sans session (mode global). */
  conversationId: string
  projectId: string | null
  userId: string | null
}

/** Ce que l'outil rend à l'agent. */
export interface AgentRequestOutcome {
  text: string
  isError: boolean
}

/** Une demande traitée : son texte, la session née d'un lancement, et ce qui suit l'écriture. */
interface Settled {
  text: string
  launchedId?: string
  announce?: () => void
}

/** Les gestes sur une session existante, réservés au mode global. */
type SessionGesture = 'message_session' | 'interrupt_session' | 'reply_session'

/** Doit rester d'accord avec `createWorktreeBodySchema` du protocole : le nom sert aussi de dossier. */
function assertWorktreeName(name: string): void {
  if (!/^[A-Za-z0-9._/-]+$/.test(name) || name.split('/').includes('..') || name.startsWith('/') || name.endsWith('/')) {
    throw new Refusal(`Nom de worktree invalide « ${name} » : lettres, chiffres, . _ - / seulement, comme une branche git.`)
  }
}

/** L'état d'un arbre dit à un agent, avec ce qu'il implique pour lui. */
const WORKTREE_STATE_WORDS: Record<WorktreeState, string> = {
  missing: 'introuvable (dossier disparu)',
  unreadable: 'illisible (git n’a pas pu le juger)',
  dirty: 'non commité',
  unmerged: 'commité, à fusionner',
  empty: 'sans travail encore (aucun commit propre)',
  merged: 'fusionné, rien à garder (à nettoyer)',
}

interface StartSessionPayload {
  prompt?: unknown
  title?: unknown
  agent?: unknown
  model?: unknown
  effort?: unknown
  worktree?: unknown
  card?: unknown
  confined?: unknown
}

export class AgentRequests {
  private timer: NodeJS.Timeout | null = null
  private busy = false
  private logger: FastifyBaseLogger | null = null

  constructor(
    private readonly ctx: AppContext,
    private readonly sessions: SessionManager,
    private readonly registry: AgentRegistry,
    private readonly log: EventLog,
    /** Les décisions ; sans elles, `request_decision` est refusé. */
    private readonly decisions?: Decisions,
    /** Avancement des worktrees ; sans lui, `list_worktrees` est refusé. */
    private readonly worktreeStatus?: WorktreeStatusService,
    /** Absent des tests qui n'en ont pas l'usage : `run_action` y est alors refusé. */
    private readonly actions?: ActionRunner,
    /** La forge où lire les PR ; sans elle, `request_review` et `submit_review` sont refusés. */
    review?: {
      forge: Forge
      token?: (userId: string) => string | undefined
      notifications?: ParentNotifier
      /** La clôture d'une carte (#69) ; sans elle, `close` est refusé. */
      closure?: CardClosure
    },
  ) {
    this.closure = review?.closure
    this.broker = review ? new BranchBroker(ctx.db, review.forge, review.token, () =>
          // Lu à l'appel : seul un push de CI en a besoin.
          ctx.config.mcp.decisions ? decisions : undefined,
        ) : undefined
    this.parentPullRequests = review
      ? new ParentPullRequests(ctx, review.forge, review.token, review.notifications)
      : undefined
    this.reviews = review
      ? new Reviews(
          ctx,
          sessions,
          review.forge,
          (agent, project, userId) => this.launchConfig(agent, project, userId, {}),
          review.token,
        )
      : undefined
  }

  private readonly reviews: Reviews | undefined
  private readonly broker: BranchBroker | undefined
  private readonly closure: CardClosure | undefined
  private readonly parentPullRequests: ParentPullRequests | undefined

  start(logger: FastifyBaseLogger): void {
    this.logger = logger
    this.decisions?.setLogger(logger)
    this.parentPullRequests?.setLogger(logger)
    this.closeInterrupted()
    this.timer = setInterval(() => void this.sweep(), SWEEP_MS)
    this.timer.unref()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  async sweep(): Promise<void> {
    if (this.busy) return
    this.busy = true
    try {
      this.withdrawOrphans()
      await this.applyFilings()
      // Les échéances des décisions, sur le même balayage que les rangements accordés :
      // une requête indexée sur le genre et la clôture, vide la plupart du temps.
      this.decisions?.sweep()
      // Les PR de cartes enfants au vert, fusionnées quand leur auteure se tait.
      await this.reviews?.mergeReady()
      // Et la PR d'une parente vers la branche par défaut, quand ses enfants sont closes.
      await this.parentPullRequests?.sweep()
      // Et la fusion de ces PR sur la forge, sans retenir le balayage : voir `checkMerged`.
      void this.parentPullRequests?.checkMerged().catch((err: unknown) => this.logger?.warn({ err }, 'PR de parente non relues'))
    } finally {
      this.busy = false
    }
  }

  /**
   * Traite la demande d'un outil MCP, et rend le texte que l'agent lira.
   *
   * La ligne n'est écrite que pour les genres dont la base garde la trace après coup
   * (`RECORDED_KINDS`).
   */
  async perform(
    origin: AgentRequestOrigin,
    kind: AgentRequestRow['kind'],
    payload: Record<string, unknown>,
  ): Promise<AgentRequestOutcome> {
    const request: AgentRequestRow = {
      id: randomUUID(),
      projectId: origin.projectId,
      conversationId: origin.conversationId,
      userId: origin.userId,
      kind,
      payload: JSON.stringify(payload),
      createdAt: Date.now(),
      settledAt: null,
      result: null,
      isError: false,
      launchedConversationId: null,
      acceptedAt: null,
      resolvedAt: null,
      expiresAt: null,
      answer: null,
      worktreePath: null,
    }
    if (RECORDED_KINDS.has(kind)) this.ctx.db.insert(agentRequests).values(request).run()
    return this.run(request)
  }

  /**
   * Ferme les demandes qu'un arrêt du serveur a laissées en cours de traitement. Une
   * demande qui attend un clic se ferme aussi : sans `resolved_at`, elle tiendrait pour
   * toujours la place de l'unique demande en attente de la conversation, sans jamais
   * apparaître nulle part (#119).
   */
  private closeInterrupted(): void {
    const interrupted = this.ctx.db.select().from(agentRequests).where(isNull(agentRequests.settledAt)).all()
    for (const request of interrupted) {
      if (AWAITS_CLICK.has(request.kind)) this.closeFiling(request.id)
      this.settle(request, 'Demande interrompue par un redémarrage de Solera.', true)
    }
  }

  /** Traite la demande et y écrit le résultat ; une erreur devient le texte rendu à l'agent. */
  private async run(request: AgentRequestRow): Promise<AgentRequestOutcome> {
    try {
      const payload = JSON.parse(request.payload) as Record<string, unknown>
      const done = request.conversationId === '' ? await this.handleGlobal(request, payload) : await this.dispatch(request, payload)
      this.settle(request, done.text, false, done.launchedId ?? null)
      done.announce?.()
      return { text: done.text, isError: false }
    } catch (err) {
      if (!(err instanceof Refusal) && !(err instanceof HttpError)) {
        this.logger?.warn({ err, request: request.id, kind: request.kind }, 'demande d’agent en échec')
      }
      // Un rangement refusé d'entrée n'attend plus rien : sans cette clôture il tiendrait
      // indéfiniment la place de l'unique demande en attente de la conversation.
      if (AWAITS_CLICK.has(request.kind)) this.closeFiling(request.id)
      const text = describeHttpError(err)
      this.settle(request, text, true)
      return { text, isError: true }
    }
  }

  /** Une demande d'une session, ou d'un fil libre. */
  private async dispatch(request: AgentRequestRow, payload: Record<string, unknown>): Promise<Settled> {
    // La conversation d'abord, son projet ensuite et seulement pour les genres qui en
    // ont besoin : un fil libre dépose lui aussi des demandes, et `project_id` est
    // alors nul des deux côtés. `inProject` et non `eq`, parce que `project_id = NULL`
    // ne rend jamais vrai en SQL — la demande semblerait venir d'une autre session.
    const requester = this.ctx.db
      .select()
      .from(conversations)
      .where(and(eq(conversations.id, request.conversationId), inProject(request.projectId)))
      .get()
    if (!requester) throw new Refusal("La session qui demande n'existe plus dans ce projet.")

    // Les trois genres qui ne parlent pas d'un projet passent avant qu'on en exige
    // un : un fil libre en dépose aussi. Les mettre après `requireProject` les lui
    // refuserait, alors que déclarer un projet est justement ce qu'il a à faire.
    if (request.kind === 'create_card') {
      return { text: createCardFor(this.ctx.db, requester, payload) }
    }
    if (request.kind === 'create_project') {
      return { text: await this.createProject(request, requester, payload) }
    }
    if (request.kind === 'move_conversation') {
      return { text: await this.requestFiling(request, requester, payload) }
    }

    // Avant `requireProject` lui aussi : un fil libre se nomme comme les autres.
    if (request.kind === 'rename_session') {
      return { text: this.renameOwnSession(requester, payload) }
    }

    if (request.kind === 'request_decision') {
      const deposit = this.requestDecision(request, requester, payload)
      return { text: deposit.text, announce: () => deposit.announce() }
    }

    const project = this.requireProject(request.projectId)
    // Après `requireProject`, à la différence des trois ci-dessus : une carte
    // appartient à un projet, et un fil libre n'a aucun board à proposer de ranger.
    // C'est aussi pourquoi `update_cards` n'est pas offert à un fil libre.
    if (request.kind === 'request_card_change') {
      return { text: await this.requestCardChange(request, requester, project, payload) }
    }
    if (request.kind === 'request_review' || request.kind === 'submit_review') {
      if (!this.reviews) throw new Refusal("La revue des PR n'est pas branchée sur cette instance.")
      return {
        text:
          request.kind === 'request_review'
            ? await this.reviews.request(requester, project, payload)
            : this.reviews.submit(requester, project, payload),
      }
    }
    if (request.kind === 'push_branch' || request.kind === 'open_pr') {
      if (!this.broker) throw new Refusal("Le push par Solera n'est pas branché sur cette instance.")
      return {
        text:
          request.kind === 'push_branch'
            ? await this.broker.push(requester, project, payload)
            : await this.broker.openPullRequest(requester, project, payload),
      }
    }
    if (request.kind === 'move_card') {
      return { text: this.moveOwnCard(requester, project, payload) }
    }
    if (request.kind === 'move_step_card') {
      return { text: this.moveStepCard(requester, project, payload) }
    }
    if (request.kind === 'append_card_description') {
      return { text: appendOwnDescription(this.ctx.db, requester, project.id, payload) }
    }
    if (request.kind === 'rewrite_card') {
      return { text: rewriteOwnCard(this.ctx.db, requester, project.id, payload) }
    }
    // Les cases des descriptions sont devenues des sous-cartes (#450) : ces genres ne
    // restent dans le schéma que pour l'historique.
    if (request.kind === 'edit_subtasks' || request.kind === 'promote_subtask') {
      throw new Refusal('Les sous-tâches en cases n’existent plus : une étape est une carte enfant, à créer avec `write_cards` (type `create`) et `parent`.')
    }
    if (request.kind === 'link_card') {
      return { text: linkOwnConversation(this.ctx.db, requester, project.id, payload) }
    }
    if (request.kind === 'relate_cards') {
      return { text: relateCardsFor(this.ctx.db, requester, project.id, payload) }
    }
    if (request.kind === 'propose_cards') {
      return { text: this.proposeCards(request, requester, project, payload) }
    }
    if (request.kind === 'start_session') return await this.startSession(request, requester, project, payload)
    if (request.kind === 'schedule_task') return { text: await this.scheduleTask(requester, project, payload) }
    if (request.kind === 'create_worktree') return { text: await this.createWorktreeFor(requester, project, payload) }
    if (request.kind === 'list_worktrees') return { text: await this.listWorktrees(requester, project) }
    if (request.kind === 'register_action') return { text: this.registerAction(requester, project, payload) }
    if (request.kind === 'remove_action') return { text: await this.removeAction(requester, payload) }
    if (request.kind === 'run_action') return { text: await this.runAction(requester, project, payload) }
    return { text: await this.listModels(requester, project, payload) }
  }

  /**
   * Une demande du mode global : un compte, pas de session.
   *
   * L'outil a déjà borné le compte aux projets du jeton (`globalVariant`) ; le service
   * revérifie ce que la base seule peut garantir, à savoir que le compte voit le projet visé, comme le fait
   * `loadProjectForToken` pour l'API. Voir suffit, comme dans l'interface : un membre
   * d'un projet partagé y crée des cartes, y lance des sessions et y planifie des tâches
   * sans en être propriétaire. Les rangements et les décisions sont refusés : ce
   * sont des propositions qui attendent le clic d'une personne, et l'appelant est cette
   * personne.
   */
  private async handleGlobal(request: AgentRequestRow, payload: Record<string, unknown>): Promise<Settled> {
    const requester = this.principal(request)
    if (!GLOBAL_KINDS.has(request.kind)) {
      throw new Refusal("Cet outil n'existe que dans une session Solera : hors session, il n'y a personne à qui proposer ce geste.")
    }
    if (request.kind === 'message_session' || request.kind === 'interrupt_session' || request.kind === 'reply_session') {
      return { text: await this.actOnSession(request.kind, requester, payload) }
    }

    const project = this.requireProject(request.projectId)
    if (project.archivedAt !== null || !canSeeProject(project, requester.userId)) {
      throw new Refusal("Ce projet n'existe pas pour ce compte. list_projects donne ceux qu'il voit.")
    }
    if (request.kind === 'start_session') return await this.startSession(request, requester, project, payload)
    if (request.kind === 'create_card') return { text: createCardFor(this.ctx.db, requester, payload) }
    if (request.kind === 'schedule_task') return { text: await this.scheduleTask(requester, project, payload) }
    if (request.kind === 'list_worktrees') return { text: await this.listWorktrees(requester, project) }
    return { text: await this.listModels(requester, project, payload) }
  }

  /**
   * Le demandeur d'une demande sans session : le compte qu'elle nomme.
   *
   * Le CLI par défaut est Claude, comme pour un projet neuf dans l'interface ; le client
   * global passe `agent` quand il en veut un autre, et la description de l'outil le lui
   * dit.
   */
  /** Le chemin d'accord que partagent le clic et le réglage « Automatique » (#120). */
  private acceptDeps(): AcceptDeps {
    return {
      db: this.ctx.db,
      config: this.ctx.config,
      log: this.log,
      closure: this.closure,
      warn: (err, card) => this.logger?.warn({ err, card }, 'clôture de carte en échec'),
    }
  }

  private principal(request: AgentRequestRow): Requester {
    if (!request.userId) {
      throw new Refusal("La demande ne vient d'aucune session ni d'aucun compte : Solera ne sait pas pour qui agir.")
    }
    const user = this.ctx.db.select().from(users).where(eq(users.id, request.userId)).get()
    if (!user) throw new Refusal("Le compte au nom duquel agir n'existe plus.")
    return {
      id: '',
      projectId: request.projectId,
      userId: user.id,
      agent: 'claude',
      worktreeId: null,
      scheduleId: null,
      title: user.displayName,
    }
  }

  /**
   * Ce qu'un client hors session fait à une session existante, comme l'utilisateur le
   * ferait dans l'interface : lui écrire, arrêter son tour, répondre à ce qu'elle demande.
   *
   * Les bornes sont celles de `loadTaskForToken` côté API : la session appartient au
   * compte, l'écriture restant réservée au propriétaire du fil même dans un projet
   * partagé. Le projet de la demande n'entre pas en compte, la session le porte.
   */
  private async actOnSession(kind: SessionGesture, requester: Requester, payload: Record<string, unknown>): Promise<string> {
    const id = typeof payload.session === 'string' ? payload.session.trim() : ''
    if (!id) throw new Refusal('Le paramètre `session` est requis : l’identifiant que list_sessions donne.')
    const target = this.ctx.db
      .select()
      .from(conversations)
      .where(and(eq(conversations.id, id), isNull(conversations.archivedAt)))
      .get()
    if (!target || target.userId !== requester.userId) {
      throw new Refusal(`Aucune session « ${id} » à toi. list_sessions donne celles qui existent.`)
    }

    if (kind === 'interrupt_session') {
      if (target.status !== 'running') {
        return `La session « ${target.title} » ne travaille pas (${target.status}) : rien à interrompre.`
      }
      await this.sessions.interrupt(target.id)
      return `Tour de « ${target.title} » interrompu. Elle garde son contexte : send_session_message la fait reprendre.`
    }

    if (kind === 'reply_session') return this.replyToSession(target, requester, payload)

    const body = typeof payload.body === 'string' ? payload.body.trim() : ''
    if (!body) throw new Refusal('Le paramètre `body` est requis.')
    if (body.length > MAX_LAUNCH_PROMPT_CHARS) {
      throw new Refusal(`Message trop long (${body.length} caractères, ${MAX_LAUNCH_PROMPT_CHARS} au plus).`)
    }
    // Comme un message entre sessions : glissé dans le tour en cours s'il y en a un,
    // sinon il ouvre un tour. L'inflexion n'existe que pendant un tour et l'appelant
    // perd souvent la course ; le texte repart alors en message ordinaire.
    if (target.status === 'running' && (await this.sessions.steer(target.id, randomUUID(), body, [], []))) {
      return `Message glissé dans le tour en cours de « ${target.title} » : son CLI le lit tout de suite. read_conversation avec wait_seconds pour voir la suite.`
    }
    const busy = target.status === 'running'
    await this.sessions.sendMessage(target.id, randomUUID(), body, [], [])
    return busy
      ? `Message mis en file pour « ${target.title} » : son CLI ne sait pas infléchir un tour, il lui sera remis à la fin de celui-ci. read_conversation avec wait_seconds pour voir sa réponse.`
      : `Message remis à « ${target.title} » : elle reprend avec son contexte, comme si tu l'avais tapé dans Solera. read_conversation avec wait_seconds pour voir sa réponse.`
  }

  /** Répond à la sollicitation ouverte, selon sa nature, comme la route `replies` de l'API. */
  private async replyToSession(
    target: ConversationRow,
    requester: Requester,
    payload: Record<string, unknown>,
  ): Promise<string> {
    const requestId = typeof payload.request_id === 'string' ? payload.request_id.trim() : ''
    const open = this.log.openPrompts(target.id)
    const pending = requestId ? open.find((prompt) => prompt.requestId === requestId) : open[0]
    if (!pending) {
      throw new Refusal(
        requestId
          ? `Aucune sollicitation ouverte « ${requestId} » sur cette session : read_conversation dit ce qu'elle attend.`
          : `La session « ${target.title} » n'attend aucune réponse.`,
      )
    }
    if (!requestId && open.length > 1) {
      throw new Refusal(`« ${target.title} » attend ${open.length} réponses : précise \`request_id\`, que read_conversation donne.`)
    }
    // Les champs en trop (`session`, `request_id`) tombent au passage : zod ne garde que
    // ceux du genre de sollicitation.
    const parsed = taskReplyBodySchema.safeParse({ ...payload, kind: pending.kind })
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      throw new Refusal(
        `Réponse mal formée pour une sollicitation de type ${pending.kind} : ${issue ? `${issue.path.join('.') || 'corps'} — ${issue.message}` : 'invalide'}.`,
      )
    }
    const body = parsed.data
    // L'id du compte, comme un clic dans l'interface : `permission_requests` référence
    // `users.id`.
    const decidedBy = requester.userId
    const resolved = await this.sessions.reply(target.id, pending.requestId, body, decidedBy)
    if (!resolved) {
      throw new Refusal("Cette sollicitation a expiré : la session s'est arrêtée entre-temps. send_session_message la fait reprendre.")
    }
    return `Réponse (${body.kind}) remise à « ${target.title} » : elle continue. read_conversation avec wait_seconds pour la suite.`
  }

  /**
   * Le projet d'une demande qui en exige un.
   *
   * Séparé du préambule depuis que `project_id` est nullable : les genres d'avant le fil
   * libre parlent tous d'un projet, et c'est à eux de le réclamer plutôt qu'à la colonne
   * de l'imposer à ceux qui viendront.
   */
  private requireProject(projectId: string | null): ProjectRow {
    const project = projectId
      ? this.ctx.db.select().from(projects).where(eq(projects.id, projectId)).get()
      : null
    if (!project) {
      throw new Refusal(
        projectId
          ? "Le projet n'existe plus."
          : "Cette session n'appartient à aucun projet, et cet outil en demande un. Range-la dans un projet pour t'en servir.",
      )
    }
    return project
  }

  /**
   * Écrit la réponse rendue à l'agent, et signale les listes que la demande a changées.
   *
   * `lists` plutôt que `lists-changed` du hub : ce dernier est posé par un hook indexé
   * sur des URL de routes, que le daemon ne traverse pas. Sans ce signal, une carte ou un
   * projet créés par un agent n'apparaissent qu'au prochain rechargement.
   */
  private settle(
    request: AgentRequestRow,
    result: string,
    isError: boolean,
    launchedId: string | null = null,
  ): void {
    this.ctx.db
      .update(agentRequests)
      .set({ settledAt: Date.now(), result, isError, launchedConversationId: launchedId })
      .where(eq(agentRequests.id, request.id))
      .run()
    if (!isError && CHANGES_LISTS.has(request.kind)) this.notifyLists(request.conversationId)
  }

  private notifyLists(conversationId: string): void {
    this.sessions.statusBus.emit('lists', { conversationId })
  }

  /** La section « À décider » de ces comptes se relit : une demande les attend. */
  private notifyAwaiting(userIds: string[]): void {
    if (userIds.length > 0) this.sessions.statusBus.emit('awaiting', { userIds })
  }

  // --- start_session -------------------------------------------------------------

  private async startSession(
    request: AgentRequestRow,
    requester: Requester,
    project: ProjectRow,
    payload: StartSessionPayload,
  ): Promise<{ text: string; launchedId: string }> {
    const prompt = typeof payload.prompt === 'string' ? payload.prompt.trim() : ''
    if (!prompt) throw new Refusal('Le paramètre `prompt` est requis : la mission de la nouvelle session.')
    if (prompt.length > MAX_LAUNCH_PROMPT_CHARS) {
      throw new Refusal(
        `Mission trop longue (${prompt.length} caractères, ${MAX_LAUNCH_PROMPT_CHARS} au plus). Mets le détail dans un fichier et cite-le.`,
      )
    }

    this.assertLaunchAllowed(requester, request.id)
    const confined = this.launchConfinement(requester, payload.confined)

    const agent = this.parseAgent(payload.agent, requester.agent)
    const config = await this.launchConfig(agent, project, requester.userId, payload)
    const card = this.launchCard(project.id, payload.card)
    const worktreeId = await this.launchTree(requester, project, payload.worktree, card?.id ?? null)
    const title =
      typeof payload.title === 'string' && payload.title.trim() ? payload.title.trim().slice(0, 200) : undefined

    let row: ConversationRow
    try {
      row = await createConversation(this.ctx.db, this.sessions, {
        projectId: project.id,
        userId: requester.userId,
        agent,
        config,
        // Une session confinée ne lance que des sessions confinées : sinon elle écrirait la
        // mission d'un agent libre de tout l'hôte.
        ...(this.confined(requester) ? { environment: this.sessions.environments.ofConversation(requester.id!) } : {}),
        autonomous: { confined, launch: 'delegated' },
        worktreeId,
        cardId: card?.id ?? null,
        title,
        titleSource: prompt,
        origin: null,
        firstMessage: {
          clientMessageId: randomUUID(),
          // Lancée par un compte et non par une session : la mission arrive nue, comme si
          // l'utilisateur l'avait tapée, sans note qui renverrait à une session inexistante.
          text: requester.id
            ? formatSessionMessage({
                kind: 'launch',
                from: requester.id,
                title: requester.title,
                agent: requester.agent,
                messageId: request.id,
                body: prompt,
              })
            : prompt,
          attachments: [],
          mentions: [],
          skills: [],
        },
      })
    } catch (err) {
      // Le refus se lit aussi sur la carte, pas seulement dans la réponse à l'agent.
      if (card && err instanceof EnvironmentUnavailableError) {
        addCardNote(this.ctx.db, {
          cardId: card.id,
          conversationId: requester.id,
          body: `Session non lancée : ${err.message}`,
        })
      }
      throw err
    }
    if (card) advanceCardOnLaunch(this.ctx, card.id, requester.userId)

    const tree = worktreeId
      ? (this.ctx.db.select({ name: worktrees.name }).from(worktrees).where(eq(worktrees.id, worktreeId)).get()
          ?.name ?? worktreeId)
      : null
    const lines = [
      `Session lancée : « ${row.title} », id ${row.id}.`,
      `CLI ${agent}, modèle ${describeModel(config)}, effort ${describeEffort(config)}.`,
      tree ? `Elle travaille dans le worktree « ${tree} ».` : 'Elle travaille à la racine du projet.',
      card ? `Rattachée à la carte #${card.number} « ${card.title} ».` : null,
      isConfined(environmentOf(row)) ? 'Elle est confinée, en auto mode : elle tourne sans demandes d\'autorisation.' : null,
      // Celle qu'elle a reçue : seule, elle est passée en auto mode (D15).
      describePermissions(parseAgentConfig(row.config)),
      requester.id
        ? "L'utilisateur la voit dans Solera. Pour être prévenu de sa fin : notify_when_done avec ce même id, puis termine ton tour si tu n'as rien d'autre à faire."
        : 'Elle apparaît dans Solera comme les autres. Pour lire sa réponse : read_conversation avec ce même id et `wait_seconds`.',
    ]
    return { text: lines.filter(Boolean).join('\n'), launchedId: row.id }
  }

  /**
   * Garde-fous d'un lancement : profondeur de la chaîne et cadence.
   *
   * La chaîne se remonte par les demandes elles-mêmes, qui gardent la session née de
   * chacune : pas de colonne à ajouter aux conversations pour une question que seul ce
   * module pose.
   */
  private assertLaunchAllowed(requester: Requester, requestId: string): void {
    let depth = 0
    let current = requester.id
    while (depth <= MAX_LAUNCH_DEPTH) {
      const parent = this.ctx.db
        .select({ from: agentRequests.conversationId })
        .from(agentRequests)
        .where(eq(agentRequests.launchedConversationId, current))
        .get()
      if (!parent) break
      depth += 1
      current = parent.from
    }
    if (depth >= MAX_LAUNCH_DEPTH) {
      throw new Refusal(
        `Refusé : cette session a elle-même été lancée par une session qui l'avait été (${depth} niveaux). Au-delà de ${MAX_LAUNCH_DEPTH}, plus de lancement en chaîne. Crée plutôt une carte avec \`write_cards\` (type \`create\`), ou propose à l'utilisateur de lancer la session lui-même.`,
      )
    }

    if (requester.id) return
    const [recent] = this.ctx.db
      .select({ total: count() })
      .from(agentRequests)
      .where(
        and(
          eq(agentRequests.conversationId, requester.id),
          // Hors session, la cadence se compte par compte : tous ses clients extérieurs
          // ensemble, et pas ceux d'un autre compte de l'instance.
          eq(agentRequests.userId, requester.userId),
          eq(agentRequests.kind, 'start_session'),
          eq(agentRequests.isError, false),
          ne(agentRequests.id, requestId),
          gt(agentRequests.createdAt, Date.now() - HOUR_MS),
        ),
      )
      .all()
    if ((recent?.total ?? 0) >= LAUNCHES_PER_HOUR) {
      throw new Refusal(
        `Refusé : ce compte a déjà lancé ${LAUNCHES_PER_HOUR} sessions dans l'heure depuis un client MCP. Crée des cartes avec \`write_cards\` (type \`create\`) pour le reste, ou lance-les depuis Solera.`,
      )
    }
  }

  private parseAgent(value: unknown, fallback: AgentKind): AgentKind {
    if (value === undefined || value === null || value === '') return fallback
    const parsed = agentKindSchema.safeParse(typeof value === 'string' ? value.toLowerCase() : value)
    if (!parsed.success) {
      throw new Refusal(`CLI inconnu « ${String(value)} ». Valeurs possibles : ${agentKindSchema.options.join(', ')}.`)
    }
    return parsed.data
  }

  /**
   * La configuration d'une session lancée : celle que l'interface proposerait pour ce
   * CLI dans ce projet, préréglage du projet puis défauts du compte, avec le modèle et
   * l'effort demandés par-dessus.
   *
   * Rien d'autre n'est réglable par l'agent, et surtout pas les permissions : une
   * session lancée par une autre n'a pas plus de latitude que celle que l'utilisateur
   * aurait ouverte d'un clic.
   */
  private async launchConfig(
    agent: AgentKind,
    project: ProjectRow,
    userId: string,
    payload: StartSessionPayload,
  ): Promise<AgentConfig> {
    const base = inheritedConfig(this.ctx.db, { userId, projectId: project.id, agent })

    const requestedModel = typeof payload.model === 'string' ? payload.model.trim() : ''
    const requestedEffort = typeof payload.effort === 'string' ? payload.effort.trim().toLowerCase() : ''
    if (!requestedModel && !requestedEffort) {
      return this.registry.adapter(agent).resolveDefaults(base)
    }

    const catalog = await this.registry
      .adapter(agent)
      .models()
      .then((listing) => listing.models)
      .catch((): AgentModelDto[] => [])

    let config: AgentConfig = { ...base }
    if (requestedModel) {
      const model = matchModel(catalog, requestedModel)
      if (!model && catalog.length > 0) {
        throw new Refusal(
          `Modèle « ${requestedModel} » inconnu pour ${agent}. Disponibles : ${catalog.map(nameModel).join(', ')}.`,
        )
      }
      config = { ...config, model: model?.value ?? requestedModel }
    }

    // Le modèle effectif, une fois les défauts résolus : c'est lui qui dit quels
    // niveaux d'effort existent.
    config = await this.registry.adapter(agent).resolveDefaults(config)

    const model = catalog.find((entry) => entry.value === config.model) ?? catalog.find((entry) => entry.isDefault)
    const efforts = model?.efforts.map((entry) => entry.value) ?? []
    const current = effortOf(config)
    if (!requestedEffort && model?.defaultEffort && efforts.length > 0 && !efforts.includes(current)) {
      // Le modèle demandé ne connaît pas l'effort des défauts : son propre défaut, comme
      // le fait le sélecteur de l'interface, plutôt qu'un lancement qui échouerait.
      config = withEffort(config, model.defaultEffort)
    }

    if (requestedEffort) {
      const effort = matchEffort(efforts, requestedEffort)
      if (!effort) {
        throw new Refusal(
          efforts.length === 0
            ? `Le modèle ${config.model} ne règle pas d'effort : omets le paramètre \`effort\`.`
            : `Effort « ${requestedEffort} » inconnu pour ${config.model}. Niveaux : ${efforts.join(', ')}.`,
        )
      }
      config = withEffort(config, effort)
    }

    const parsed = agentConfigSchema.safeParse(config)
    if (!parsed.success) throw new Refusal(`Configuration refusée : ${parsed.error.issues[0]?.message ?? 'invalide'}.`)
    return parsed.data
  }

  /**
   * Où travaille la session lancée.
   *
   * Par défaut dans le même arbre que celle qui lance : c'est ce qu'on attend pour
   * « continue ça dans une autre session ». Un bug sans rapport mérite souvent son
   * worktree, que l'agent nomme ; `@root` désigne la racine du projet.
   */
  private async launchTree(
    requester: Requester,
    project: ProjectRow,
    value: unknown,
    /** La carte de la session lancée : un arbre neuf part de la branche de sa parente. */
    cardId: string | null,
  ): Promise<string | null> {
    if (value === undefined || value === null || value === '') return requester.worktreeId
    if (typeof value !== 'string') throw new Refusal('Le paramètre `worktree` doit être une chaîne.')
    const name = value.trim()
    if (name === '@root') return null

    const { row } = await this.ensureWorktree(requester, project, name, null, cardId)
    return row.id
  }

  /**
   * Le worktree de ce nom, créé s'il n'existe pas : le geste commun de `start_session`
   * (`worktree`) et de `create_worktree`. Une branche neuve part de `base`, sinon de la
   * branche de la carte mère, sinon de la branche par défaut du projet : le demandeur est
   * souvent dans l'arbre principal, resté sur une autre branche que celle qu'on croit.
   */
  private async ensureWorktree(
    requester: Pick<Requester, 'userId'>,
    project: ProjectRow,
    name: string,
    base: string | null,
    cardId: string | null,
  ) {
    const existing = this.ctx.db
      .select()
      .from(worktrees)
      .where(and(eq(worktrees.projectId, project.id), eq(worktrees.name, name), isNull(worktrees.removedAt)))
      .get()
    if (existing) return { row: existing, created: false, base: existing.baseRef }
    assertWorktreeName(name)
    const from = base ?? (await parentBranchFor(this.ctx.db, project, cardId)) ?? (await defaultBase(project.workspacePath)) ?? 'HEAD'
    const row = await createWorktree(this.ctx, project, requester.userId, name, from, cardId)
    this.worktreeStatus?.forget(project.id)
    return { row, created: true, base: from }
  }

  // --- create_worktree, list_worktrees ---------------------------------------------

  /**
   * Crée un worktree pour la session qui le demande, au même endroit et de la même façon
   * que l'interface, puis l'y rattache.
   *
   * Le rattachement passe par `conversation_paths`, comme une écriture dans l'arbre, et
   * jamais par `conversations.worktree_id` : ce dernier décide du cwd à la reprise, et
   * Claude range ses transcripts par dossier de travail, si bien qu'une session dont on
   * changerait le cwd après coup ne se retrouverait plus. Le cwd reste donc où il est,
   * et l'agent travaille dans l'arbre par chemins absolus.
   *
   * Une branche neuve part de la branche par défaut du projet et non de HEAD : la
   * session qui demande est souvent dans l'arbre principal, resté sur une autre branche
   * que celle qu'on croit.
   */
  private async createWorktreeFor(requester: ConversationRow, project: ProjectRow, payload: Record<string, unknown>): Promise<string> {
    const branch = typeof payload.branch === 'string' ? payload.branch.trim() : ''
    if (!branch) throw new Refusal('Le paramètre `branch` est requis : le nom de la branche, par exemple `fix/titre-tronque`.')
    const requested = typeof payload.base === 'string' ? payload.base.trim() : ''
    // Passée telle quelle à `git worktree add` : un tiret en tête serait lu comme une option.
    if (requested && (!/^[A-Za-z0-9._/@{}^~-]+$/.test(requested) || requested.startsWith('-'))) {
      throw new Refusal(`Base invalide « ${requested} » : un nom de branche, de tag ou de commit.`)
    }
    const { row, created, base } = await this.ensureWorktree(requester, project, branch, requested || null, requester.cardId)
    const origin = !created
      ? 'Il existait déjà : Solera te le rend tel quel.'
      : row.baseRef === branch
        ? `La branche « ${branch} » existait : elle est reprise telle quelle.`
        : `Branche neuve, partie de ${base}.`

    const now = Date.now()
    this.ctx.db
      .insert(conversationPaths)
      .values({ conversationId: requester.id, path: row.path, lastTs: now })
      .onConflictDoUpdate({
        target: [conversationPaths.conversationId, conversationPaths.path],
        set: { lastTs: sql`max(${conversationPaths.lastTs}, ${now})` },
      })
      .run()
    this.worktreeStatus?.forget(project.id)

    const path = this.seenBy(requester, row.path)
    return [
      `Worktree « ${branch} » prêt dans ${path}. ${origin}`,
      "Ta session y est rattachée : l'utilisateur retrouve l'arbre et ta session dans la vue Chantiers du projet, d'où il le nettoiera une fois fusionné.",
      `Ton répertoire de travail ne change pas. Travaille dans l'arbre par chemins absolus : édite les fichiers sous ${path}, et lance tes commandes avec \`cd ${path} && …\` ou \`git -C ${path} …\`.`,
      `Pour qu'une autre session y travaille directement, start_session avec \`worktree: "${branch}"\`.`,
    ].join('\n')
  }

  /**
   * Les arbres du projet et leur avancement, tels que la vue Chantiers les montre.
   *
   * Attend un calcul à jour plutôt que de rendre la liste périmée que l'interface
   * accepte : un agent qui demande s'il peut reprendre un arbre décide sur la réponse.
   */
  private async listWorktrees(requester: Requester, project: ProjectRow): Promise<string> {
    if (!this.worktreeStatus) throw new Refusal("L'avancement des worktrees n'est pas disponible ici.")
    const list = await this.worktreeStatus.current(project)
    if (list.worktrees.length === 0) {
      return list.base === null
        ? "Ce projet n'est pas un dépôt git : il n'a pas de worktree."
        : "Aucun worktree en dehors de l'arbre principal. create_worktree en crée un."
    }

    const ids = [...new Set(list.worktrees.flatMap((tree) => tree.conversations.map((entry) => entry.id)))]
    const titles = new Map(
      ids.length
        ? this.ctx.db
            .select({ id: conversations.id, title: conversations.title, archivedAt: conversations.archivedAt })
            .from(conversations)
            .where(inArray(conversations.id, ids))
            .all()
            .map((row) => [row.id, row.archivedAt ? `${row.title} (archivée)` : row.title])
        : [],
    )

    const lines = list.worktrees.map((tree) => {
      const facts = [
        tree.modified > 0 ? `${tree.modified} fichier(s) modifié(s)` : null,
        tree.untracked > 0 ? `${tree.untracked} non suivi(s)` : null,
        tree.ahead > 0 ? `${tree.ahead} commit(s) en avance` : null,
        tree.behind > 0 ? `${tree.behind} en retard` : null,
        tree.conflicts ? 'conflit prévisible' : null,
        tree.mergedPullRequest !== null ? `PR #${tree.mergedPullRequest} fusionnée` : null,
      ].filter(Boolean)
      const sessions = tree.conversations.map((entry) => {
        const who = entry.id === requester.id ? 'toi' : `« ${titles.get(entry.id) ?? entry.id} »`
        return `${who} ${entry.link === 'worktree' ? 'y travaille' : 'y a travaillé'}`
      })
      return [
        `- \`${tree.name}\` : ${WORKTREE_STATE_WORDS[tree.state]}${facts.length ? ` (${facts.join(', ')})` : ''}`,
        `  ${this.seenBy(requester, tree.path)}${tree.external ? ' · créé hors de Solera' : ''}`,
        sessions.length ? `  Sessions : ${sessions.join(' ; ')}` : '  Aucune session rattachée.',
      ].join('\n')
    })

    return [`Worktrees du projet, comparés à ${list.base ?? 'HEAD'} :`, ...lines].join('\n')
  }

  private launchCard(projectId: string, value: unknown): { id: string; number: number; title: string } | null {
    if (value === undefined || value === null || value === '') return null
    const number = typeof value === 'number' ? value : Number(String(value).replace(/^#/, ''))
    if (!Number.isInteger(number)) throw new Refusal('Le paramètre `card` est le numéro de la carte, par exemple 12.')
    const card = this.ctx.db
      .select({ id: cards.id, number: cards.number, title: cards.title, acceptedAt: cards.acceptedAt })
      .from(cards)
      .where(and(eq(cards.projectId, projectId), eq(cards.number, number)))
      .get()
    if (!card) throw new Refusal(`Aucune carte #${number} dans ce projet. list_cards les montre.`)
    if (card.acceptedAt === null) {
      throw new Refusal(
        `Refusé : la carte #${number} est arrivée de l'extérieur et personne ne l'a encore acceptée. Une carte non acceptée ne lance pas de session.`,
      )
    }
    return { id: card.id, number: card.number, title: card.title }
  }

  /**
   * Le confinement demandé par `start_session` : oui, non, ou rien pour l'environnement
   * du projet (D15). Une session confinée ne peut pas en lancer une libre.
   */
  private launchConfinement(requester: Requester, value: unknown): boolean | null {
    if (value !== undefined && value !== null && typeof value !== 'boolean') {
      throw new Refusal('Le paramètre `confined` est un booléen.')
    }
    const confined = value ?? null
    if (confined === false && this.confined(requester)) {
      throw new Refusal('Une session confinée ne lance que des sessions confinées : omets `confined`.')
    }
    return confined
  }

  /** La session qui demande est-elle confinée ? Un compte sans session ne l'est pas. */
  private confined(requester: Requester): boolean {
    return requester.id !== null && isConfined(this.sessions.environments.ofConversation(requester.id))
  }

  // --- schedule_task -------------------------------------------------------------

  /**
   * Crée une tâche planifiée, comme le ferait le formulaire de l'interface.
   *
   * Même latitude qu'un lancement : le modèle et l'effort se choisissent, les
   * permissions restent celles des défauts du projet. Elles comptent davantage ici,
   * personne n'étant là pendant les tirs, et la réponse les rappelle pour que l'agent
   * le dise à l'utilisateur.
   */
  private async scheduleTask(
    requester: Requester,
    project: ProjectRow,
    payload: Record<string, unknown>,
  ): Promise<string> {
    if (this.confined(requester)) {
      throw new Refusal(
        'Refusé : cette session est confinée, et une tâche planifiée tournerait hors de son confinement. Propose-la à l’utilisateur.',
      )
    }
    if (requester.scheduleId) {
      throw new Refusal(
        "Refusé : cette session est elle-même un tir planifié. Une tâche qui en crée d'autres se multiplierait sans personne pour l'arrêter ; ouvre une carte avec `write_cards` (type `create`).",
      )
    }

    if (payload.id !== undefined) return this.updateAgentTask(requester, project, payload)

    const name = typeof payload.name === 'string' ? payload.name.trim() : ''
    if (!name) throw new Refusal('Le paramètre `name` est requis : le nom court de la tâche.')
    if (name.length > MAX_SCHEDULE_NAME_CHARS) {
      throw new Refusal(`Nom trop long (${MAX_SCHEDULE_NAME_CHARS} caractères au plus).`)
    }
    const prompt = typeof payload.prompt === 'string' ? payload.prompt.trim() : ''
    if (!prompt) throw new Refusal('Le paramètre `prompt` est requis : la consigne rejouée à chaque tir.')
    if (prompt.length > MAX_SCHEDULE_PROMPT_CHARS) {
      throw new Refusal(
        `Consigne trop longue (${prompt.length} caractères, ${MAX_SCHEDULE_PROMPT_CHARS} au plus). Mets le détail dans un fichier et cite-le.`,
      )
    }

    const [existing] = this.ctx.db
      .select({ total: count() })
      .from(actions)
      .where(and(eq(actions.projectId, project.id), eq(actions.type, 'agent')))
      .all()
    if ((existing?.total ?? 0) >= MAX_AGENT_SCHEDULES_PER_PROJECT) {
      throw new Refusal(
        `Refusé : ce projet porte déjà ${MAX_AGENT_SCHEDULES_PER_PROJECT} tâches planifiées. L'utilisateur peut en supprimer dans la vue Planification.`,
      )
    }

    const cadence = parseAgentCadence(payload)
    const onDemand = payload.on_demand ?? true
    if (typeof onDemand !== 'boolean') throw new Refusal('`on_demand` vaut `true` ou `false`.')
    if (!cadence && !onDemand) {
      throw new Refusal(
        'Refusé : sans cadence et sans `on_demand`, la tâche ne partirait jamais. Donne une cadence, ou laisse-la à la demande.',
      )
    }
    const worktreeMode = scheduleWorktreeModeSchema.safeParse(payload.worktree_mode ?? 'root')
    if (!worktreeMode.success) {
      throw new Refusal('`worktree_mode` vaut `root` (à la racine du projet) ou `new` (un worktree neuf par tir).')
    }
    const maxDurationMinutes = payload.max_duration_minutes ?? DEFAULT_SCHEDULE_DURATION_MINUTES
    if (
      typeof maxDurationMinutes !== 'number' ||
      !Number.isInteger(maxDurationMinutes) ||
      maxDurationMinutes < MIN_SCHEDULE_DURATION_MINUTES ||
      maxDurationMinutes > MAX_SCHEDULE_DURATION_MINUTES
    ) {
      throw new Refusal(
        `\`max_duration_minutes\` est un entier entre ${MIN_SCHEDULE_DURATION_MINUTES} et ${MAX_SCHEDULE_DURATION_MINUTES}.`,
      )
    }
    const replyTimeoutMinutes = payload.reply_timeout_minutes ?? DEFAULT_REPLY_TIMEOUT_MINUTES
    if (
      typeof replyTimeoutMinutes !== 'number' ||
      !Number.isInteger(replyTimeoutMinutes) ||
      replyTimeoutMinutes < MIN_REPLY_TIMEOUT_MINUTES ||
      replyTimeoutMinutes > MAX_REPLY_TIMEOUT_MINUTES
    ) {
      throw new Refusal(
        `\`reply_timeout_minutes\` est un entier entre ${MIN_REPLY_TIMEOUT_MINUTES} et ${MAX_REPLY_TIMEOUT_MINUTES}.`,
      )
    }
    const overlap = payload.overlap ?? 'skip'
    if (overlap !== 'skip' && overlap !== 'wait') {
      throw new Refusal('`overlap` vaut `skip` (sauter le tir) ou `wait` (attendre la fin du précédent).')
    }
    const checkScript = checkScriptSchema.safeParse(payload.check_script ?? null)
    if (!checkScript.success) {
      throw new Refusal(`\`check_script\` est le texte du script, ${MAX_CHECK_SCRIPT_CHARS} caractères au plus.`)
    }
    const checkTimeout = checkTimeoutSchema.safeParse(payload.check_timeout_seconds ?? DEFAULT_CHECK_TIMEOUT_SECONDS)
    if (!checkTimeout.success) {
      throw new Refusal(
        `\`check_timeout_seconds\` est un entier entre ${MIN_CHECK_TIMEOUT_SECONDS} et ${MAX_CHECK_TIMEOUT_SECONDS}.`,
      )
    }

    const agent = this.parseAgent(payload.agent, requester.agent)
    const config = await this.launchConfig(agent, project, requester.userId, payload)
    // Une tâche est confinée (D15) : opencode, qui n'a ni auto mode ni compte isolé, n'y
    // tourne pas, et une machine qui ne sait pas confiner refuse la tâche dès sa création.
    if (!runsUnattended(agent, true)) {
      throw new Refusal("OpenCode ne tourne seul qu'hors confinement, en demandant : une tâche planifiée est confinée. Choisis un autre CLI, ou dis à l'utilisateur de la créer depuis la vue Planification en la sortant du confinement.")
    }
    const environment = this.sessions.environments.forAutonomous(project.id, null, 'task')
    try {
      await this.sessions.environments.assertAvailable(project.id, environment)
    } catch (err) {
      if (err instanceof EnvironmentUnavailableError) throw new Refusal(`Tâche non créée : ${err.message}`)
      throw err
    }
    const task = createScheduledTask(
      this.ctx.db,
      { projectId: project.id, userId: requester.userId, conversationId: requester.id || undefined },
      {
        name,
        agent,
        config,
        prompt,
        cadence,
        onDemand,
        worktreeMode: worktreeMode.data,
        overlapPolicy: overlap,
        maxDurationMinutes,
        replyTimeoutMinutes,
        enabled: true,
        checkScript: checkScript.data,
        checkTimeoutSeconds: checkTimeout.data,
      },
    )

    const lines = [
      `Tâche planifiée « ${task.label} » créée, id ${task.id}.`,
      cadence
        ? `Cadence : ${describeCadence(cadence)}${onDemand ? ', et à la demande' : ''}. Prochain tir : ${task.nextRunAt ? new Date(task.nextRunAt).toLocaleString('fr-FR') : 'aucun'} (heure du serveur).`
        : "Sans cadence : elle ne part qu'à la demande, d'un clic dans l'interface.",
      `Chaque tir ouvre une session neuve : CLI ${agent}, modèle ${describeModel(config)}, effort ${describeEffort(config)}, ${task.scheduleMaxMinutes} min au plus, une demande restée ${effectiveReplyTimeoutMinutes({ replyTimeoutMinutes: task.replyTimeoutMinutes, maxDurationMinutes: task.scheduleMaxMinutes })} min sans réponse refusée et le tir arrêté, ${worktreeMode.data === 'new' ? 'dans un worktree neuf, sur une branche à lui' : 'à la racine du projet'}.`,
      `Ses tirs sont confinés, ${agent === 'codex' ? 'Codex sans demande, sous le confinement de Solera' : 'en auto mode'} : ils n'écrivent que dans leur dossier et tournent sans demandes d'autorisation, sans pouvoir pousser autrement que par le serveur. L'utilisateur peut la sortir du confinement dans la vue Planification.`,
      task.checkScript
        ? "Le script de vérification attend la validation de l'utilisateur : tant qu'il n'est pas validé, les tirs sont écartés, sans script ni session. Dis-le-lui : il peut le relire, l'essayer et le valider directement sous cet appel dans la session, ou depuis la vue Planification du projet."
        : null,
      "L'utilisateur la retrouve dans la vue Planification du projet, où il peut la modifier, la mettre en pause, la lancer tout de suite ou la supprimer. Ses tirs n'apparaissent pas dans la liste des sessions mais sous la tâche.",
    ]
    return lines.filter(Boolean).join('\n')
  }

  /**
   * Modifie une tâche planifiée du projet (`schedule_task` avec `id`) : seuls les champs
   * donnés changent. Le CLI, le modèle et l'effort ne se changent pas ici, ils se
   * choisissent à la création ; un script de vérification changé attend la relecture.
   */
  private updateAgentTask(requester: Requester, project: ProjectRow, payload: Record<string, unknown>): string {
    const id = typeof payload.id === 'string' ? payload.id.trim() : ''
    if (!id) throw new Refusal('Le paramètre `id` est requis pour modifier une tâche (voir manage_actions, type `list`).')
    const task = findAgentAction(this.ctx.db, id)
    if (!task || task.projectId !== project.id) {
      throw new Refusal(`Aucune tâche planifiée \`${id}\` dans ce projet : \`manage_actions\` (type \`list\`) donne les identifiants.`)
    }
    if (task.userId !== requester.userId) {
      throw new Refusal('Refusé : seul le créateur de la tâche peut la modifier par un agent. L’utilisateur peut le faire depuis la vue Planification.')
    }

    const patch: Partial<ScheduledTaskInput> = {}
    if (payload.name !== undefined) {
      const name = typeof payload.name === 'string' ? payload.name.trim() : ''
      if (!name || name.length > MAX_SCHEDULE_NAME_CHARS) {
        throw new Refusal(`\`name\` est un texte de ${MAX_SCHEDULE_NAME_CHARS} caractères au plus.`)
      }
      patch.name = name
    }
    if (payload.prompt !== undefined) {
      const prompt = typeof payload.prompt === 'string' ? payload.prompt.trim() : ''
      if (!prompt || prompt.length > MAX_SCHEDULE_PROMPT_CHARS) {
        throw new Refusal(`\`prompt\` est un texte de ${MAX_SCHEDULE_PROMPT_CHARS} caractères au plus.`)
      }
      patch.prompt = prompt
    }
    const cadenceGiven = ['every_minutes', 'cron', 'at'].some((key) => payload[key] !== undefined)
    if (cadenceGiven) patch.cadence = parseAgentCadence(payload)
    for (const key of ['on_demand', 'enabled'] as const) {
      if (payload[key] !== undefined && typeof payload[key] !== 'boolean') throw new Refusal(`\`${key}\` vaut \`true\` ou \`false\`.`)
    }
    if (payload.on_demand !== undefined) patch.onDemand = payload.on_demand as boolean
    if (payload.enabled !== undefined) patch.enabled = payload.enabled as boolean
    if (payload.worktree_mode !== undefined) {
      const mode = scheduleWorktreeModeSchema.safeParse(payload.worktree_mode)
      if (!mode.success) throw new Refusal('`worktree_mode` vaut `root` ou `new`.')
      patch.worktreeMode = mode.data
    }
    if (payload.max_duration_minutes !== undefined) {
      const minutes = payload.max_duration_minutes
      if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < MIN_SCHEDULE_DURATION_MINUTES || minutes > MAX_SCHEDULE_DURATION_MINUTES) {
        throw new Refusal(`\`max_duration_minutes\` est un entier entre ${MIN_SCHEDULE_DURATION_MINUTES} et ${MAX_SCHEDULE_DURATION_MINUTES}.`)
      }
      patch.maxDurationMinutes = minutes
    }
    if (payload.reply_timeout_minutes !== undefined) {
      const minutes = payload.reply_timeout_minutes
      if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < MIN_REPLY_TIMEOUT_MINUTES || minutes > MAX_REPLY_TIMEOUT_MINUTES) {
        throw new Refusal(`\`reply_timeout_minutes\` est un entier entre ${MIN_REPLY_TIMEOUT_MINUTES} et ${MAX_REPLY_TIMEOUT_MINUTES}.`)
      }
      patch.replyTimeoutMinutes = minutes
    }
    if (payload.overlap !== undefined) {
      if (payload.overlap !== 'skip' && payload.overlap !== 'wait') throw new Refusal('`overlap` vaut `skip` ou `wait`.')
      patch.overlapPolicy = payload.overlap
    }
    if (payload.check_script !== undefined) {
      const script = checkScriptSchema.safeParse(payload.check_script)
      if (!script.success) throw new Refusal(`\`check_script\` est le texte du script, ${MAX_CHECK_SCRIPT_CHARS} caractères au plus.`)
      patch.checkScript = script.data
    }
    if (payload.check_timeout_seconds !== undefined) {
      const timeout = checkTimeoutSchema.safeParse(payload.check_timeout_seconds)
      if (!timeout.success) {
        throw new Refusal(`\`check_timeout_seconds\` est un entier entre ${MIN_CHECK_TIMEOUT_SECONDS} et ${MAX_CHECK_TIMEOUT_SECONDS}.`)
      }
      patch.checkTimeoutSeconds = timeout.data
    }
    if (Object.keys(patch).length === 0) throw new Refusal('Aucun champ à modifier : donne au moins un champ en plus de `id`.')

    const updated = updateScheduledTask(this.ctx.db, task, patch, requester.id || null)
    const when = updated.nextRunAt ? `prochain tir ${new Date(updated.nextRunAt).toLocaleString('fr-FR')}` : 'pas de prochain tir'
    return [
      `Tâche planifiée « ${updated.label} » modifiée (id ${updated.id}) : ${Object.keys(payload).filter((key) => key !== 'id').join(', ')} ; ${updated.scheduleEnabled ? when : 'en pause'}.`,
      patch.checkScript !== undefined && updated.checkScript
        ? "Le script de vérification attend la validation de l'utilisateur : tant qu'il n'est pas validé, les tirs sont écartés."
        : null,
    ]
      .filter(Boolean)
      .join('\n')
  }

  // --- create_project ------------------------------------------------------------

  /**
   * Déclare un projet sur un dossier que l'agent a créé lui-même.
   *
   * Acte direct, sans accord préalable : c'est une ligne en base, et un archivage la
   * défait. Solera ne crée ni ne supprime jamais le dossier — l'agent a déjà un shell,
   * et le jour où Solera crée, elle devient responsable du nettoyage, qui est la question
   * qu'on refuse d'ouvrir (`DELETE /api/projects/:id` ne touche pas au `workspacePath`).
   */
  private async createProject(
    request: AgentRequestRow,
    requester: ConversationRow,
    payload: Record<string, unknown>,
  ): Promise<string> {
    // « Demande mon accord » et « Automatique » se confondent ici : déclarer un projet
    // n'a jamais attendu de clic, il est borné par `PROJECTS_PER_HOUR`. Seul « Interdit »
    // retire l'outil.
    this.assertFilingAllowed(requester)

    const asked = typeof payload.path === 'string' ? payload.path.trim() : ''
    if (!asked) {
      throw new Refusal(
        'Le paramètre `path` est requis : le chemin absolu du dossier du projet, que tu dois avoir créé avant.',
      )
    }

    const [recent] = this.ctx.db
      .select({ total: count() })
      .from(agentRequests)
      .where(
        and(
          eq(agentRequests.conversationId, requester.id),
          eq(agentRequests.kind, 'create_project'),
          eq(agentRequests.isError, false),
          ne(agentRequests.id, request.id),
          gt(agentRequests.createdAt, Date.now() - HOUR_MS),
        ),
      )
      .all()
    if ((recent?.total ?? 0) >= PROJECTS_PER_HOUR) {
      throw new Refusal(
        `Refusé : cette session a déjà déclaré ${PROJECTS_PER_HOUR} projet dans l'heure. Dis à l'utilisateur ce que tu voulais ranger, il créera le projet lui-même.`,
      )
    }

    // Le dossier où cette personne range ses projets. Nul tant qu'elle n'en a créé aucun :
    // le premier projet est le sien à faire, et on n'a alors aucune racine à vérifier.
    const projectsDir = readUserSettings(this.ctx.db, requester.userId).projectsDir
    if (!projectsDir) {
      throw new Refusal(
        "Refusé : cette instance n'a pas encore de dossier où elle range ses projets. Demande à l'utilisateur de créer ce premier projet lui-même, depuis Solera.",
      )
    }

    // L'agent nomme le dossier tel qu'il le voit ; le projet le garde tel que l'hôte le lit.
    const workspacePath = await assertUsableWorkspace(this.hostPathFrom(requester, asked)).catch(() => {
      throw new Refusal(
        `Refusé : « ${asked} » n'existe pas, ou n'est pas un dossier. Crée-le d'abord avec tes propres outils : Solera ne crée pas de dossier.`,
      )
    })

    // La garde de séparateur, et c'est tout son intérêt : sans elle `~/projets-a-moi`
    // passerait pour un enfant de `~/projets`.
    const resolved = resolve(projectsDir)
    const root = resolved.endsWith(sep) ? resolved.slice(0, -sep.length) : resolved
    if (workspacePath !== root && !workspacePath.startsWith(root + sep)) {
      throw new Refusal(
        `Refusé : « ${this.seenBy(requester, workspacePath)} » est hors de ${this.seenBy(requester, root)}, où cette instance range ses projets. Crée le dossier là-bas, puis rappelle create_project.`,
      )
    }

    const taken = this.ctx.db
      .select({ name: projects.name })
      .from(projects)
      .where(eq(projects.workspacePath, workspacePath))
      .get()
    if (taken) {
      throw new Refusal(`Refusé : ce dossier est déjà le projet « ${taken.name} ».`)
    }

    const name = typeof payload.name === 'string' && payload.name.trim()
      ? payload.name.trim().slice(0, 200)
      : (workspacePath.split(sep).filter(Boolean).at(-1) ?? workspacePath)

    const row = await insertProject(this.ctx, requester.userId, {
      name,
      workspacePath,
      // Privé, comme tout projet créé depuis l'interface : partager est un geste que son
      // propriétaire fait, pas un défaut qu'un agent choisit.
      visibility: 'private',
      color: null,
      // Déduit du contenu du dossier, comme dans la route : un AGENTS.md que l'agent y
      // aurait posé donne `repo`, ce qui est juste.
      instructionsMode: undefined,
    })

    return [
      `Projet « ${row.name} » créé, id ${row.id}, sur ${this.seenBy(requester, row.workspacePath)}.`,
      `Consignes en mode ${row.instructionsMode}.`,
      `Il est privé et vide : aucune session n'y est rangée. Pour y ranger celle-ci ou une autre : move_conversation avec project="${row.id}", que l'utilisateur accorde d'un clic.`,
    ].join('\n')
  }

  // --- move_conversation ---------------------------------------------------------

  /**
   * Dépose une demande de rangement, et ne déplace rien.
   *
   * L'outil ne peut pas se contenter de déclarer que l'utilisateur l'a demandé : c'est
   * invérifiable, et pour un rangement le pire cas ne se voit pas arriver, là où une
   * session lancée de trop se voit. C'est donc le clic qui déplace — et c'est lui, en
   * retour, qui autorise d'aller d'un projet vers un autre sans restriction.
   */
  private async requestFiling(
    request: AgentRequestRow,
    requester: ConversationRow,
    payload: Record<string, unknown>,
  ): Promise<string> {
    const policy = this.assertFilingAllowed(requester)

    const targetId =
      typeof payload.conversation === 'string' && payload.conversation.trim()
        ? payload.conversation.trim()
        : requester.id
    // Jointure externe : une jointure interne écarterait les fils libres, qui sont
    // justement ce qu'on range le plus souvent.
    const found = this.ctx.db
      .select({ conversation: conversations })
      .from(conversations)
      .leftJoin(projects, eq(projects.id, conversations.projectId))
      .where(and(eq(conversations.id, targetId), conversationVisibleTo(requester.userId)))
      .get()
    if (!found) {
      throw new Refusal(
        `Aucune session « ${targetId} » que celle-ci puisse voir. list_sessions et search_history donnent les identifiants.`,
      )
    }
    const target = found.conversation

    if (target.scheduleId) {
      throw new Refusal("Refusé : cette session est un tir planifié, et reste où sa tâche l'a mise.")
    }

    const destinationId =
      typeof payload.project === 'string' && payload.project.trim()
        ? payload.project.trim()
        : requester.projectId
    if (!destinationId) {
      throw new Refusal(
        "Le paramètre `project` est requis : cette session n'appartient elle-même à aucun projet, il n'y a donc pas de destination à sous-entendre. create_project en déclare un.",
      )
    }
    // Un identifiant, sinon un nom exact parmi les projets que le propriétaire du fil voit.
    let ambiguous: string[] = []
    const destination =
      this.ctx.db.select().from(projects).where(eq(projects.id, destinationId)).get() ??
      (() => {
        const named = this.ctx.db
          .select()
          .from(projects)
          .where(and(isNull(projects.archivedAt), sql`lower(${projects.name}) = ${destinationId.toLowerCase()}`))
          .all()
          .filter((row) => canSeeProject(row, target.userId))
        ambiguous = named.length > 1 ? named.map((row) => row.id) : []
        return named.length === 1 ? named[0] : undefined
      })()
    if (ambiguous.length > 0) {
      throw new Refusal(`Plusieurs projets s'appellent « ${destinationId} » (${ambiguous.join(', ')}) : donne l'identifiant de celui que tu vises.`)
    }
    // Visible pour qui accordera, c'est-à-dire le propriétaire du fil déplacé : lui
    // demander de ranger dans un projet qu'il ne voit pas n'aurait aucun sens.
    if (
      !destination ||
      !canSeeProject(destination, target.userId)
    ) {
      throw new Refusal(`Aucun projet « ${destinationId} » où ranger cette session.`)
    }
    if (target.projectId === destination.id) {
      throw new Refusal(`Cette session est déjà rangée dans « ${destination.name} ».`)
    }

    // Une seule demande en attente à la fois, et c'est un invariant plutôt qu'un chiffre
    // horaire : rien ne se désynchronise, et tant que l'utilisateur n'a pas répondu
    // l'agent n'a rien à ajouter. Les demandes en attente se comptent sur les doigts,
    // par construction : la charge se relit en mémoire plutôt qu'en SQL.
    const waiting = this.ctx.db
      .select()
      .from(agentRequests)
      .where(
        and(
          eq(agentRequests.kind, 'move_conversation'),
          isNull(agentRequests.resolvedAt),
          ne(agentRequests.id, request.id),
        ),
      )
      .all()
    for (const other of waiting) {
      if (other.conversationId === requester.id) {
        throw new Refusal(
          "Refusé : cette session a déjà une demande de rangement en attente. Attends que l'utilisateur y réponde.",
        )
      }
      if (filingTargetId(other) === target.id) {
        throw new Refusal(
          "Refusé : un rangement de cette session attend déjà une réponse de l'utilisateur.",
        )
      }
    }

    // « Automatique » n'accorde qu'au nom de la personne qui l'a réglé : ranger le fil
    // d'un autre membre du projet attend toujours son clic.
    const automatic = policy === 'auto' && target.userId === requester.userId
    const price = await this.filingPrice(target, destination.id)
    this.log.append(target.id, {
      type: 'filing.requested',
      requestId: request.id,
      conversationId: target.id,
      conversationTitle: target.title,
      projectId: destination.id,
      projectName: destination.name,
      ...price,
      fromProjectId: target.projectId,
      ...(automatic ? { automatic: true } : {}),
    })
    this.notifyLists(target.id)

    if (automatic) {
      const accepted = acceptFiling(this.acceptDeps(), {
        conversationId: target.id,
        row: request,
        filing: { conversationTitle: target.title, projectId: destination.id, projectName: destination.name, fromProjectId: target.projectId },
        userId: target.userId,
        automatic: true,
      })
      if (!accepted.ok) {
        return `Le rangement est réglé sur « Automatique », mais il n'est pas applicable maintenant : ${describeFilingOutcome(target.title, destination.name, 'impossible', accepted.reason)}`
      }
      return [
        target.id === requester.id
          ? `Rangement accordé d'office (paramètre « Automatique ») : cette session sera rangée dans « ${destination.name} » dès que ce tour sera fini.`
          : `Rangement accordé d'office (paramètre « Automatique ») : « ${target.title} » sera rangée dans « ${destination.name} » dès qu'elle ne travaillera plus.`,
        target.id === requester.id
          ? 'La session redémarrera dans le nouveau projet, avec ses outils, et sans la session native du CLI.'
          : null,
      ]
        .filter((line) => line !== null)
        .join('\n')
    }
    this.notifyAwaiting([target.userId])

    const lines = [
      target.id === requester.id
        ? `Demande déposée : ranger cette session dans « ${destination.name} ».`
        : `Demande déposée : ranger « ${target.title} » dans « ${destination.name} ».`,
      "Elle attend un clic dans Solera, et rien n'est déplacé avant. Son propriétaire y voit le prix du déplacement : worktree et carte détachés, reprise du CLI perdue.",
      target.id === requester.id
        ? 'Accordée, le déplacement a lieu dès que ce tour est fini : la session redémarre dans le nouveau projet, avec ses outils, et sans la session native du CLI.'
        : 'Accordée, le déplacement a lieu dès que cette session ne travaille plus.',
      "N'en redépose pas : une seule demande de rangement peut attendre à la fois. Son issue, accordée, refusée ou plus applicable, t'arrivera en message à ton prochain tour, sans te relancer.",
    ]
    return lines.join('\n')
  }

  /**
   * Ce que le déplacement coûte, tel que la demande l'affichera.
   *
   * On autorise et on annonce, mot pour mot la doctrine du `force` d'un worktree sale :
   * le travail non commité ne bouge pas, il reste dans le projet de départ. Refuser dès
   * qu'il y a un worktree aurait rendu indéplaçable toute session ayant travaillé dans un
   * arbre, le détachement n'existant pas.
   */
  private async filingPrice(target: ConversationRow, projectId: string): Promise<{
    worktree: { name: string; dirtyFiles: number } | null
    card: { number: number; title: string } | null
    resumable: boolean
  }> {
    const tree = target.worktreeId
      ? (this.ctx.db
          .select({ name: worktrees.name, path: worktrees.path })
          .from(worktrees)
          .where(eq(worktrees.id, target.worktreeId))
          .get() ?? null)
      : null
    const status = tree ? await readGitStatus(tree.path).catch(() => null) : null
    const card = target.cardId
      ? (this.ctx.db
          .select({ number: cards.number, title: cards.title })
          .from(cards)
          .where(eq(cards.id, target.cardId))
          .get() ?? null)
      : null

    return {
      worktree: tree ? { name: tree.name, dirtyFiles: status?.changedFiles ?? 0 } : null,
      card,
      // Le seul cas où l'agent perd sa session native, et repart d'une sélection du fil.
      resumable: planSessionCarry(this.ctx, target, projectId).carry === 'relay',
    }
  }

  /**
   * Applique les rangements accordés, dès que la conversation visée se tait.
   *
   * Le balayage tente, et le refus de `releaseRunner` est la condition de réessai : rien
   * à ajouter à `settleIdle`, aucun état en mémoire. L'acceptation est revérifiée ici et
   * non au dépôt — entre les deux, le projet de destination a pu disparaître.
   */
  private async applyFilings(): Promise<void> {
    const accepted = this.ctx.db
      .select()
      .from(agentRequests)
      .where(
        and(
          eq(agentRequests.kind, 'move_conversation'),
          isNotNull(agentRequests.acceptedAt),
          isNull(agentRequests.resolvedAt),
        ),
      )
      .orderBy(asc(agentRequests.acceptedAt))
      .all()

    for (const request of accepted) {
      const targetId = filingTargetId(request)
      const target = this.ctx.db
        .select()
        .from(conversations)
        .where(eq(conversations.id, targetId))
        .get()
      const filing = this.log.openFiling(targetId, request.id)
      // Le fil ou sa demande ont disparu : il n'y a plus de journal où écrire la suite.
      if (!target || !filing) {
        this.closeFiling(request.id)
        continue
      }

      // Revérifié jusqu'au bout : entre l'accord et la fin du tour, le fil a pu être
      // archivé ou rangé ailleurs, et un travail de fond a pu partir. Tout cela rend
      // l'accord caduc, travail de fond compris : on n'attend pas sa fin, qui n'a pas de
      // terme connu, pour déplacer le fil sans que personne ne l'ait vu partir.
      const stale = recheck(this.ctx.db, this.ctx.config, request, filing.fromProjectId)
      if (stale) {
        this.resolveFiling(request, target, 'impossible', stale)
        continue
      }

      const destination = this.ctx.db
        .select({ id: projects.id, name: projects.name })
        .from(projects)
        .where(eq(projects.id, filing.projectId))
        .get()
      if (!destination) {
        this.resolveFiling(request, target, 'impossible', 'project_not_found')
        continue
      }

      const result = await moveConversation(this.ctx, this.sessions, this.log, target, destination.id)
      if (!result.ok) {
        // `busy` : un tour tourne, on retentera au prochain balayage. C'est tout le
        // mécanisme d'attente, et il n'y en a pas d'autre.
        if (result.refusal === 'busy') continue
        this.resolveFiling(request, target, 'impossible', 'conversation_scheduled')
        continue
      }
      this.resolveFiling(request, target, 'accepted', null)
      this.logger?.info(
        { conversation: target.id, project: destination.id, request: request.id },
        'rangement accorde applique',
      )
    }
  }

  /**
   * Écrit la résolution dans le fil déplacé, et ferme la demande.
   *
   * `reason` est un code et non une phrase : il part dans le journal, que l'interface
   * relit dans la langue de son lecteur, là où tout le reste de ce module est du texte
   * rédigé pour un modèle.
   */
  private resolveFiling(
    request: AgentRequestRow,
    target: ConversationRow,
    decision: 'accepted' | 'impossible',
    reason: 'project_not_found' | 'conversation_scheduled' | StaleReason | null,
  ): void {
    this.log.append(target.id, {
      type: 'filing.resolved',
      requestId: request.id,
      decision,
      // Seul le propriétaire du fil déplacé peut accorder : c'est donc lui, et la route
      // n'a pas à nous le redire.
      decidedBy: decision === 'accepted' ? target.userId : null,
      reason,
    })
    this.closeFiling(request.id)
    this.notifyLists(target.id)
    const filing = this.log.openFiling(target.id, request.id)
    tellOutcome(this.ctx.db, request, describeFilingOutcome(target.title, filing?.projectName ?? null, decision, reason))
  }

  /**
   * Retire les rangements et brouillons dont le fil a été archivé ou supprimé (#119).
   *
   * Balayé plutôt qu'appelé à l'archivage, comme les décisions : un fil s'archive en
   * plusieurs endroits (la route, le nettoyage d'un worktree, la clôture d'une carte, la
   * suppression d'une tâche planifiée), et aucun ne doit pouvoir l'oublier. Les
   * décisions, elles, sont retirées par `Decisions.sweep`.
   */
  private withdrawOrphans(): void {
    const open = this.ctx.db
      .select()
      .from(agentRequests)
      .where(
        and(
          inArray(agentRequests.kind, ['move_conversation', 'request_card_change', 'propose_cards']),
          isNull(agentRequests.resolvedAt),
          isNotNull(agentRequests.settledAt),
          eq(agentRequests.isError, false),
        ),
      )
      .all()
    if (open.length === 0) return

    const ids = new Set(open.flatMap((row) => [row.conversationId, ...(row.kind === 'move_conversation' ? [filingTargetId(row)] : [])]))
    const threads = new Map(
      this.ctx.db
        .select()
        .from(conversations)
        .where(inArray(conversations.id, [...ids]))
        .all()
        .map((row) => [row.id, row]),
    )
    const gone = (id: string): StaleReason | null => {
      const thread = threads.get(id)
      return !thread ? 'conversation_deleted' : thread.archivedAt !== null ? 'conversation_archived' : null
    }

    const awaiting = new Set<string>()
    for (const request of open) {
      const targetId = request.kind === 'move_conversation' ? filingTargetId(request) : request.conversationId
      const reason = gone(request.conversationId) ?? gone(targetId)
      if (!reason) continue

      this.closeFiling(request.id)
      // Le journal où la demande s'affiche : celui du fil déplacé pour un rangement de
      // conversation, celui du demandeur sinon. Un fil supprimé n'en a plus.
      const journal = threads.get(targetId)
      if (request.kind === 'move_conversation') {
        if (journal) {
          this.log.append(journal.id, { type: 'filing.resolved', requestId: request.id, decision: 'impossible', decidedBy: null, reason })
          const filing = this.log.openFiling(journal.id, request.id)
          tellOutcome(this.ctx.db, request, describeFilingOutcome(journal.title, filing?.projectName ?? null, 'impossible', reason))
        }
      } else if (journal) {
        this.log.append(
          journal.id,
          request.kind === 'request_card_change'
            ? { type: 'card_filing.resolved', requestId: request.id, decision: 'impossible', decidedBy: null, reason, moved: [] }
            : { type: 'card_draft.resolved', requestId: request.id, decision: 'impossible', decidedBy: null, reason, parent: null, created: [] },
        )
        tellOutcome(
          this.ctx.db,
          request,
          request.kind === 'request_card_change'
            ? describeCardFilingOutcome('impossible', reason)
            : describeDraftOutcome('impossible', reason),
        )
      }
      for (const thread of [threads.get(request.conversationId), journal]) if (thread) awaiting.add(thread.userId)
      if (request.projectId) {
        const owner = this.ctx.db.select({ ownerId: projects.ownerId }).from(projects).where(eq(projects.id, request.projectId)).get()
        if (owner) awaiting.add(owner.ownerId)
      }
    }
    this.notifyAwaiting([...awaiting])
  }

  /** La demande n'attend plus rien : ni l'agent, ni l'utilisateur, ni ce balayage. */
  private closeFiling(id: string): void {
    this.ctx.db
      .update(agentRequests)
      .set({ resolvedAt: Date.now() })
      .where(eq(agentRequests.id, id))
      .run()
  }

  /**
   * Un chemin de l'hôte tel que la session qui demande le voit (`pathInside`, #153).
   * Tel quel quand son CLI ne tourne plus.
   */
  private seenBy(requester: { id: string }, hostPath: string): string {
    return this.sessions.runnerEnvironment(requester.id)?.pathInside(hostPath) ?? hostPath
  }

  /** L'inverse : un chemin que la session donne, tel que l'hôte le lit. */
  private hostPathFrom(requester: { id: string }, path: string): string {
    return this.sessions.runnerEnvironment(requester.id)?.pathOutside(path) ?? path
  }

  /**
   * Les deux outils de rangement sont une portée accordée, pas une capacité par défaut.
   *
   * Vérifié ici et pas seulement à la liste des outils (`McpSessionScope`) : la portée du
   * jeton date du lancement du CLI, et c'est la base qui tranche.
   */
  private assertFilingAllowed(requester: ConversationRow): AgentRequestPolicy {
    if (!this.ctx.config.mcp.projectFiling) {
      throw new Refusal(
        "Refusé : cette instance de Solera n'ouvre pas le rangement aux agents (`[mcp] project_filing` dans config.toml).",
      )
    }
    const policy = parseAgentConfig(requester.config).projectFiling
    if (!allowsRequest(policy)) {
      throw new Refusal(
        "Refusé : le rangement de projet est interdit à cette session. L'utilisateur peut le permettre dans ses paramètres de permissions, et la relancer.",
      )
    }
    return policy
  }

  // --- propose_cards -------------------------------------------------------------

  /**
   * Dépose un brouillon de découpage en cartes (#70), et ne crée rien.
   *
   * Même motif que `request_card_change` : la demande apparaît dans le fil qui la pose,
   * et c'est un clic du propriétaire du projet qui la tranche. L'écart tient à ce qu'un
   * brouillon se *corrige* : la personne renomme, retire une carte ou un lien dans le
   * bloc, et pour le reste le dit à l'agent, qui en redépose une version entière. La
   * nouvelle **remplace** donc celle qui attendait, là où une seconde demande de
   * changement est refusée : refuser obligerait l'agent à demander qu'on clique
   * « Refuser » avant de pouvoir proposer la correction qu'on vient de lui demander.
   *
   * Dans le socle, et pas dans la famille `cardFiling` : rien ne s'écrit sans clic, et
   * une carte qu'un agent crée seul (`create_card`) est déjà du socle.
   */
  private proposeCards(
    request: AgentRequestRow,
    requester: ConversationRow,
    project: ProjectRow,
    payload: Record<string, unknown>,
  ): string {
    // Une session de découpage (#70) n'existe que pour proposer, et son brouillon se
    // corrige toujours avant d'être créé : le réglage ne la concerne pas.
    const policy = requester.purpose === 'split' ? 'ask' : parseAgentConfig(requester.config).proposeCards
    if (!allowsRequest(policy)) {
      throw new Refusal(
        "Refusé : les brouillons de cartes sont interdits à cette session. L'utilisateur peut les permettre dans ses paramètres de permissions, et la relancer.",
      )
    }
    const draft = readAgentDraft(this.ctx.db, project.id, requester.splitCardId, payload)

    const waiting = this.ctx.db
      .select({ id: agentRequests.id })
      .from(agentRequests)
      .where(
        and(
          eq(agentRequests.kind, 'propose_cards'),
          eq(agentRequests.conversationId, requester.id),
          isNull(agentRequests.resolvedAt),
          ne(agentRequests.id, request.id),
        ),
      )
      .all()
    for (const previous of waiting) {
      this.closeFiling(previous.id)
      this.log.append(requester.id, {
        type: 'card_draft.resolved',
        requestId: previous.id,
        decision: 'superseded',
        decidedBy: null,
        parent: null,
        created: [],
      })
    }

    this.log.append(requester.id, { type: 'card_draft.proposed', requestId: request.id, draft })
    this.notifyLists(requester.id)

    if (policy === 'auto' && requester.userId === project.ownerId) {
      const accepted = acceptDraft(this.acceptDeps(), {
        conversationId: requester.id,
        row: request,
        projectId: project.id,
        draft,
        userId: project.ownerId,
        automatic: true,
      })
      this.notifyLists(requester.id)
      if (!accepted.ok) {
        return `Les brouillons de cartes sont réglés sur « Automatique », mais celui-ci n'a pas pu être créé : ${accepted.reason === 'already_decided' ? 'il a déjà été tranché' : describeDraftOutcome('impossible', accepted.reason)}`
      }
      return [
        "Cartes créées d'office (paramètre « Automatique ») :",
        accepted.parent ? `Parente : #${accepted.parent.number} « ${accepted.parent.title} ».` : null,
        ...accepted.created.map((card) => `- #${card.number} « ${card.title} »`),
      ]
        .filter((line) => line !== null)
        .join('\n')
    }
    this.notifyAwaiting([project.ownerId])

    const parent = draft.parent
      ? draft.parent.kind === 'existing'
        ? ` sous #${draft.parent.card.number}`
        : ` sous une parente neuve, « ${draft.parent.title} »`
      : ''
    return [
      `Brouillon déposé : ${draft.cards.length} carte(s)${parent}.${waiting.length > 0 ? ' Il remplace le précédent, qui attendait encore.' : ''}`,
      "Rien n'est créé : le bloc s'affiche dans cette session, la personne le corrige puis clique « Créer ». Tu recevras alors un message avec les numéros des cartes.",
      "Termine ton tour maintenant. Si elle demande d'autres corrections dans la session, redépose un brouillon entier avec `write_cards` (type `draft`) : il remplacera celui-ci.",
    ].join('\n')
  }

  // --- request_card_change -------------------------------------------------------

  /**
   * Dépose une proposition de changement de cartes, et ne change rien.
   *
   * Même motif que `move_conversation`, avec les écarts que #54 arbitre : plusieurs
   * cartes par demande, une raison obligatoire par carte, toutes les colonnes permises, et
   * c'est le **propriétaire du projet** qui accorde. L'invariant « une en attente à la
   * fois » porte, lui, sur la conversation demandeuse, comme pour une conversation : tant
   * que l'utilisateur n'a pas répondu, l'agent n'a rien à ajouter.
   *
   * #66 y a ajouté ce qu'un agent ne pose pas seul sur une carte existante : sa parente,
   * son échéance et ses liens « bloque ». Ils engagent le planning d'une personne, et
   * passent donc par le même clic que les verdicts.
   *
   * Pas de borne horaire par-dessus l'invariant : rien ne s'applique sans clic, donc une
   * boucle d'erreur ne produit qu'une demande, celle qui attend déjà.
   */
  private async requestCardChange(
    request: AgentRequestRow,
    requester: ConversationRow,
    project: ProjectRow,
    payload: Record<string, unknown>,
  ): Promise<string> {
    const policy = this.assertCardFilingAllowed(requester)

    const changes = Array.isArray(payload.changes) ? payload.changes : null
    if (!changes || changes.length === 0) {
      throw new Refusal('Le paramètre `changes` est requis : au moins un {card, reason} et ce qu’il faut changer.')
    }
    if (changes.length > MAX_CARD_CHANGES) {
      throw new Refusal(
        `Trop de cartes dans une demande (${changes.length}, ${MAX_CARD_CHANGES} au plus). Garde ce qui se décide ensemble.`,
      )
    }

    // Une seule demande de rangement de carte en attente par conversation demandeuse.
    // Compté à part de `move_conversation` : les deux ne se disputent pas la place, ce
    // sont deux conversations différentes qui les lisent et deux objets différents.
    const waiting = this.ctx.db
      .select({ id: agentRequests.id })
      .from(agentRequests)
      .where(
        and(
          eq(agentRequests.kind, 'request_card_change'),
          eq(agentRequests.conversationId, requester.id),
          isNull(agentRequests.resolvedAt),
          ne(agentRequests.id, request.id),
        ),
      )
      .get()
    if (waiting) {
      throw new Refusal(
        "Refusé : cette session a déjà une proposition de changement de carte en attente. Attends que l'utilisateur y réponde.",
      )
    }

    const ref = (card: { id: string; number: number; title: string }) => ({ cardId: card.id, number: card.number, title: card.title })
    const seen = new Set<number>()
    const proposed: Extract<SoleraEvent, { type: 'card_filing.requested' }>['cards'] = []

    for (const raw of changes) {
      const change = (raw ?? {}) as Record<string, unknown>
      if (!Number.isInteger(change.card)) {
        throw new Refusal('Chaque changement veut un `card` entier : le numéro de la carte, sans le `#`.')
      }
      const number = change.card as number
      // Deux lignes sur la même carte feraient deux changements contradictoires dans la
      // même transaction, et l'utilisateur ne saurait pas lequel il accorde.
      if (seen.has(number)) throw new Refusal(`La carte #${number} apparaît deux fois dans la même demande.`)
      seen.add(number)

      // Obligatoire, et c'est le seul écart de forme avec `move_conversation` : son prix
      // à lui se calcule tout seul, là où une carte ne se range que sur un constat.
      const reason = typeof change.reason === 'string' ? change.reason.trim() : ''
      if (!reason) {
        throw new Refusal(
          `Le champ \`reason\` est requis pour #${number} : dis ce que tu as constaté, en une phrase. Une demande sans raison n'est pas une proposition.`,
        )
      }
      const card = cardByNumber(this.ctx.db, project.id, number)
      const line: (typeof proposed)[number] = {
        ...ref(card),
        fromColumn: card.column,
        reason: reason.slice(0, MAX_CARD_MOVE_REASON_CHARS),
      }

      if (change.close !== undefined && typeof change.close !== 'boolean') {
        throw new Refusal(`Le champ \`close\` de #${number} vaut true ou false.`)
      }
      if (change.close === true) {
        if (!this.closure) throw new Refusal("La clôture des cartes n'est pas branchée sur cette instance.")
        // « Terminé » par défaut ; « abandonné » renonce au travail et se clôt pareil.
        const target = change.column ?? 'done'
        if (!isCloseTarget(target)) {
          throw new Refusal(`Une clôture range #${number} en « terminé » (par défaut) ou en « abandonné » : retire \`column\` ou donne done ou abandoned.`)
        }
        if (card.column !== target) line.toColumn = target
        line.close = await this.closure.plan(project, card, target)
      } else if (change.column !== undefined) {
        const column = cardColumnSchema.safeParse(change.column)
        if (!column.success) {
          throw new Refusal(`Colonne inconnue pour #${number} : ${cardColumnSchema.options.join(', ')}.`)
        }
        if (card.column === column.data) {
          throw new Refusal(`La carte #${number} est déjà en « ${COLUMN_WORDS[column.data]} ». Retire \`column\` de la demande.`)
        }
        line.toColumn = column.data
      }

      if (change.parent !== undefined) {
        // 0 détache, comme `null` : les schémas d'outils ne disent pas « entier ou null »
        // de la même façon chez les trois CLI, et aucune carte ne porte le numéro 0.
        if (change.parent !== null && !Number.isInteger(change.parent)) {
          throw new Refusal(`Le champ \`parent\` de #${number} est le numéro de la parente, ou 0 pour la détacher.`)
        }
        const next = change.parent === null || change.parent === 0 ? null : cardByNumber(this.ctx.db, project.id, change.parent as number)
        if ((next?.id ?? null) === card.parentId) {
          throw new Refusal(`La carte #${number} a déjà cette parente. Retire \`parent\` de la demande.`)
        }
        if (next) {
          try {
            resolveParent(this.ctx.db, card, next.id)
          } catch {
            throw new Refusal(`#${next.number} ne peut pas devenir la parente de #${number} : elle en descend, ou c'est la même carte.`)
          }
        }
        const current = card.parentId
          ? this.ctx.db.select({ id: cards.id, number: cards.number, title: cards.title }).from(cards).where(eq(cards.id, card.parentId)).get()
          : undefined
        line.parent = { from: current ? ref(current) : null, to: next ? ref(next) : null }
      }

      if (change.due !== undefined) {
        const dueAt = parseDueDay(change.due === '' ? null : change.due, 'due')
        if (dueAt === card.dueAt) throw new Refusal(`La carte #${number} a déjà cette échéance. Retire \`due\` de la demande.`)
        line.dueAt = { from: card.dueAt, to: dueAt }
      }

      const blocks = cardNumbers(change.blocks, 'blocks').map((other) => cardByNumber(this.ctx.db, project.id, other))
      const unblocks = cardNumbers(change.unblocks, 'unblocks').map((other) => cardByNumber(this.ctx.db, project.id, other))
      for (const target of blocks) {
        if (target.id === card.id) throw new Refusal(`La carte #${number} ne peut pas se bloquer elle-même.`)
        const links = this.ctx.db
          .select({ sourceId: cardBlocks.sourceId })
          .from(cardBlocks)
          .where(
            or(
              and(eq(cardBlocks.sourceId, card.id), eq(cardBlocks.targetId, target.id)),
              and(eq(cardBlocks.sourceId, target.id), eq(cardBlocks.targetId, card.id)),
            ),
          )
          .all()
        if (links.some((link) => link.sourceId === card.id)) throw new Refusal(`#${number} bloque déjà #${target.number}.`)
        if (links.length > 0) throw new Refusal(`#${target.number} bloque déjà #${number} : les deux se bloqueraient l'une l'autre.`)
      }
      for (const target of unblocks) {
        const link = this.ctx.db
          .select({ sourceId: cardBlocks.sourceId })
          .from(cardBlocks)
          .where(and(eq(cardBlocks.sourceId, card.id), eq(cardBlocks.targetId, target.id)))
          .get()
        if (!link) throw new Refusal(`#${number} ne bloque pas #${target.number} : il n'y a pas de lien à retirer.`)
      }
      if (blocks.length > 0) line.blocks = blocks.map(ref)
      if (unblocks.length > 0) line.unblocks = unblocks.map(ref)

      if (!(line.toColumn || line.close || line.parent || line.dueAt || line.blocks || line.unblocks)) {
        throw new Refusal(`Rien à changer pour #${number} : donne \`column\`, \`close\`, \`parent\`, \`due\`, \`blocks\` ou \`unblocks\`.`)
      }
      proposed.push(line)
    }

    // Dans le journal de la conversation qui demande, et non dans un fil par carte : une
    // carte n'a pas de fil à elle. C'est pourtant le propriétaire du projet qui accordera.
    this.log.append(requester.id, {
      type: 'card_filing.requested',
      requestId: request.id,
      cards: proposed,
    })
    this.notifyLists(requester.id)

    // « Automatique » écrit au nom du propriétaire du projet, qui tranche d'habitude :
    // seulement quand c'est lui qui l'a réglé, pour son propre board.
    if (policy === 'auto' && requester.userId === project.ownerId) {
      const accepted = await acceptCardFiling(this.acceptDeps(), {
        conversationId: requester.id,
        row: request,
        cards: proposed,
        userId: project.ownerId,
        automatic: true,
      })
      this.notifyLists(requester.id)
      return accepted.ok
        ? `Changement appliqué d'office (paramètre « Automatique ») : ${describeCardFilingOutcome('accepted', null, accepted.applied, proposed.length)}`
        : `Le rangement de carte est réglé sur « Automatique », mais rien n'a pu être appliqué : ${describeCardFilingOutcome('impossible', accepted.reason)}`
    }
    this.notifyAwaiting([project.ownerId])

    const lines = [
      proposed.length === 1
        ? `Demande déposée pour #${proposed[0]!.number} : ${describeCardChange(proposed[0]!)}.`
        : `Demande déposée pour ${proposed.length} cartes : ${proposed.map((line) => `#${line.number} (${describeCardChange(line)})`).join(', ')}.`,
      "Elle attend un clic dans cette session, et rien n'est changé avant. C'est le propriétaire du projet qui tranche, et le changement sera inscrit à son nom.",
      proposed.length === 1
        ? null
        : 'Un seul clic accorde la liste entière, ou la refuse entière.',
      "Son issue, accordée, refusée ou plus applicable, t'arrivera en message à ton prochain tour, sans te relancer : ne l'attends pas.",
      "N'en redépose pas : une seule proposition de changement de carte peut attendre à la fois.",
    ]
    return lines.filter((line) => line !== null).join('\n')
  }

  /**
   * `request_card_change` est une portée accordée, pas une capacité par défaut.
   *
   * Vérifié ici et pas seulement à la liste des outils (`McpSessionScope`) : la portée du
   * jeton date du lancement du CLI, et c'est la base qui tranche.
   */
  private assertCardFilingAllowed(requester: ConversationRow): AgentRequestPolicy {
    if (!this.ctx.config.mcp.cardFiling) {
      throw new Refusal(
        "Refusé : cette instance de Solera n'ouvre pas le rangement de carte aux agents (`[mcp] card_filing` dans config.toml).",
      )
    }
    const policy = parseAgentConfig(requester.config).cardFiling
    if (!allowsRequest(policy)) {
      throw new Refusal(
        "Refusé : le rangement de carte est interdit à cette session. L'utilisateur peut le permettre dans ses paramètres de permissions, et la relancer.",
      )
    }
    return policy
  }

  // --- move_card -----------------------------------------------------------------

  /**
   * `rename_session` : l'agent nomme sa propre session, et jamais une autre.
   *
   * Un titre que l'utilisateur a donné l'emporte : l'agent l'apprend sans erreur, pour
   * ne pas réessayer. Dans le socle et non dans une famille : le geste ne défait que le
   * titre provisoire ou celui que l'agent avait lui-même posé, et se reprend d'un clic.
   */
  private renameOwnSession(requester: Requester, payload: Record<string, unknown>): string {
    const parsed = renameSessionBodySchema.safeParse(payload)
    if (!parsed.success) {
      throw new Refusal(
        `Le paramètre \`title\` est un titre sur une ligne, de 1 à ${MAX_SESSION_TITLE_CHARS} caractères.`,
      )
    }
    const { title } = parsed.data
    const result = adoptSessionTitle(this.ctx.db, this.sessions.statusBus, requester.id, title, 'agent')
    if (result === 'missing') throw new Refusal("Cette session n'existe plus.")
    return result === 'protected'
      ? "Le titre de cette session a été choisi par l'utilisateur : il est conservé. Ne réessaie pas de la renommer."
      : `Titre de ta session : « ${title} ».`
  }

  /**
   * Déplace la carte de la conversation, d'elle-même et sans clic.
   *
   * La part de #66 « agir sur ce qui se réverse » : l'agent dit où en est son travail en
   * rangeant sa propre carte entre `AGENT_CARD_COLUMNS`. Tout le reste — un verdict, ou
   * la carte d'une autre session — devient une demande `request_card_change`, et c'est
   * `update_cards` qui trie : ce genre ne reçoit jamais de numéro de carte, il n'y a rien
   * à valider sur une carte qu'il ne peut pas désigner.
   *
   * Dans le socle et non dans la famille `cardFiling` : le critère de
   * `packages/protocol/src/agent-config.ts` retient cette famille pour ce qui défait un
   * choix qu'une personne a posé, et une carte qui passe de « en cours » à « à vérifier »
   * n'en défait aucun. Le refus d'une carte en `done` ou `abandoned` est ce qui tient
   * cette promesse.
   *
   * Le mouvement porte la conversation dans `card_moves`, et une note sur la carte le dit
   * en clair, signée de la session : c'est le fil que l'utilisateur lit.
   */
  private moveOwnCard(requester: ConversationRow, project: ProjectRow, payload: Record<string, unknown>): string {
    const target = AGENT_CARD_TARGETS.find((value) => value === payload.column)
    if (!target) {
      throw new Refusal(
        `Le paramètre \`column\` vaut ${AGENT_CARD_TARGETS.join(', ')}. Terminé et abandonné se demandent avec \`write_cards\` (type \`update\`), et une raison.`,
      )
    }
    const ownId = ownCardIdOf(requester)
    if (!requester.cardId && ownId && !PREPARING_TARGETS.includes(target)) {
      throw new Refusal('Une session de découpage ne range la carte qu’elle prépare qu’en « à préciser » (to_clarify) ou en « à faire » (todo).')
    }
    const card = ownId
      ? this.ctx.db
          .select({
            id: cards.id,
            number: cards.number,
            title: cards.title,
            column: cards.column,
            toClarifySince: cards.toClarifySince,
          })
          .from(cards)
          .where(and(eq(cards.id, ownId), eq(cards.projectId, project.id)))
          .get()
      : undefined
    if (!card) {
      throw new Refusal(
        "Cette session n'est rattachée à aucune carte : il n'y a rien à déplacer. Rattache-la avec `write_cards` (type `take`) si une carte décrit ton travail ; pour une autre carte, donne son numéro dans `card`.",
      )
    }
    if (!AGENT_CARD_COLUMNS.includes(card.column)) {
      throw new Refusal(
        `Refusé : la carte #${card.number} est en « ${COLUMN_WORDS[card.column]} », un verdict posé par une personne. Si elle doit en ressortir, propose-le avec \`write_cards\` (type \`update\`) et une raison.`,
      )
    }
    const reason = typeof payload.reason === 'string' ? payload.reason.trim().slice(0, MAX_CARD_MOVE_REASON_CHARS) : ''
    const clarifying = card.column === 'todo' && card.toClarifySince !== null
    const where = clarifying ? 'à préciser' : COLUMN_WORDS[card.column]

    // « À préciser » se pose et se lève par `setToClarify`, qui ramène aussi la carte en
    // « à faire » : c'est un état de cette colonne. En sortir vers une autre colonne
    // passe par le mouvement ordinaire, et `recordCardMove` efface l'état.
    if (target === 'to_clarify' || (target === 'todo' && clarifying)) {
      if (target === 'to_clarify' && clarifying) return `La carte #${card.number} « ${card.title} » est déjà « à préciser ».`
      const on = target === 'to_clarify'
      setToClarify(this.ctx.db, card.id, on, { userId: requester.userId, conversationId: requester.id })
      addCardNote(this.ctx.db, {
        cardId: card.id,
        conversationId: requester.id,
        body: `${on ? `Mise « à préciser » depuis « ${where} »` : 'Plus rien à préciser, de retour « à faire »'}.${reason ? ` ${reason}` : ''}`,
      })
      return on
        ? `Carte #${card.number} « ${card.title} » mise « à préciser ». Pose tes questions dans ta réponse, et laisse-les aussi en note avec \`write_cards\` (type \`note\`) ; ramène-la en in_progress quand tu reprends.`
        : `Carte #${card.number} « ${card.title} » : plus rien à préciser, elle reste « à faire ».`
    }
    const column: CardColumn = target
    if (card.column === column) {
      return `La carte #${card.number} « ${card.title} » est déjà en « ${COLUMN_WORDS[column]} ».`
    }

    const now = Date.now()
    writeTransaction(this.ctx.db, (tx) => {
      // Conditionné à la colonne relue : une personne a pu ranger la carte entre la
      // lecture et l'écriture, et son geste plus récent l'emporte.
      const moved = tx
        .update(cards)
        .set({ column: column, updatedAt: now })
        .where(and(eq(cards.id, card.id), eq(cards.column, card.column)))
        .run()
      if (moved.changes === 0) return
      recordCardMove(tx, {
        cardId: card.id,
        from: card.column,
        to: column,
        userId: requester.userId,
        conversationId: requester.id,
        at: now,
      })
      addCardNote(tx, {
        cardId: card.id,
        conversationId: requester.id,
        body: `Déplacée de « ${COLUMN_WORDS[card.column]} » vers « ${COLUMN_WORDS[column]} ».${reason ? ` ${reason}` : ''}`,
        at: now,
      })
    })

    return `Carte #${card.number} « ${card.title} » passée de « ${COLUMN_WORDS[card.column]} » à « ${COLUMN_WORDS[column]} ». Une note sur la carte le dit.`
  }

  // --- move_step_card ------------------------------------------------------------

  /**
   * Range une étape de sa carte, jusqu'à « terminé », sans clic (#451).
   *
   * Une étape est une sous-carte, et une carte n'implique pas une session : la session de
   * la mère traite elle-même les petites étapes, puis les passe « terminées ». Le geste
   * reste dans le socle, comme `move_card` : il ne défait le choix de personne, puisque
   * personne d'autre ne traite l'étape. `cards/steps.ts` dit lesquelles ; `update_cards`
   * propose les autres par un clic, et ce refus ne couvre qu'une course.
   *
   * Le mouvement passe par `recordCardMove`, qui recalcule la colonne de la mère, et le
   * pilotage ne relance pas une étape terminée : elle est close pour lui.
   */
  private moveStepCard(requester: ConversationRow, project: ProjectRow, payload: Record<string, unknown>): string {
    const column = STEP_TO_COLUMNS.find((value) => value === payload.column)
    if (!column) throw new Refusal(`Le paramètre \`column\` vaut ${STEP_TO_COLUMNS.join(', ')}.`)
    if (!Number.isInteger(payload.card)) throw new Refusal('Le paramètre `card` est le numéro de l’étape, sans le `#`.')
    if (!requester.cardId) {
      throw new Refusal("Cette session n'est rattachée à aucune carte : elle n'a pas d'étape à ranger.")
    }
    const card = cardByNumber(this.ctx.db, project.id, payload.card as number)
    const mother = { id: requester.id, cardId: requester.cardId }
    const refusal = stepRefusal(this.ctx.db, mother, card, column)
    if (refusal) throw new Refusal(`Refusé : ${refusal} Propose le changement avec \`write_cards\` (type \`update\`) et une raison.`)
    if (card.column === column) return `L'étape #${card.number} « ${card.title} » est déjà en « ${COLUMN_WORDS[column]} ».`

    const reason = typeof payload.reason === 'string' ? payload.reason.trim().slice(0, MAX_CARD_MOVE_REASON_CHARS) : ''
    // Une étape « à préciser » attendait des réponses : la ranger efface cet état sans
    // qu'elles soient venues, et la note comme la réponse le disent.
    const clarifying = card.column === 'todo' && card.toClarifySince !== null
    const unanswered = clarifying ? ' Elle était « à préciser » : ses questions restaient sans réponse.' : ''
    const now = Date.now()
    const moved = writeTransaction(this.ctx.db, (tx) => {
      // Relue dans la transaction : une session a pu s'y rattacher entre-temps.
      const fresh = tx.select().from(cards).where(eq(cards.id, card.id)).get()
      if (!fresh || fresh.column !== card.column || stepRefusal(tx, mother, fresh, column)) return false
      const [last] = tx
        .select({ position: max(cards.position) })
        .from(cards)
        .where(and(eq(cards.projectId, project.id), eq(cards.column, column)))
        .all()
      tx.update(cards)
        .set({ column, position: (last?.position ?? 0) + 1, updatedAt: now })
        .where(and(eq(cards.id, card.id), eq(cards.column, card.column)))
        .run()
      recordCardMove(tx, { cardId: card.id, from: card.column, to: column, userId: requester.userId, conversationId: requester.id, at: now })
      addCardNote(tx, {
        cardId: card.id,
        conversationId: requester.id,
        body: `${column === 'done' ? 'Terminée par la session de sa carte mère' : `Déplacée de « ${COLUMN_WORDS[card.column]} » vers « ${COLUMN_WORDS[column]} » par la session de sa carte mère`}.${unanswered}${reason ? ` ${reason}` : ''}`,
        at: now,
      })
      return true
    })
    if (!moved) throw new Refusal(`L'étape #${card.number} vient de changer. Relis-la avec read_card, puis recommence.`)
    return `Étape #${card.number} « ${card.title} » passée de « ${COLUMN_WORDS[card.column]} » à « ${COLUMN_WORDS[column]} ».${unanswered} Une note sur l'étape le dit.`
  }

  // --- request_decision ----------------------------------------------------------

  /**
   * Dépose une demande de décision, sans bloquer l'agent : voir `decisions/decisions.ts`.
   *
   * Placée avant `requireProject` pour qu'un fil libre lise pourquoi on la lui refuse,
   * plutôt que le refus générique : la réponse revient par `session_messages`, dont le
   * projet est obligatoire, et c'est la seule raison de cette exigence.
   */
  private requestDecision(
    request: AgentRequestRow,
    requester: ConversationRow,
    payload: Record<string, unknown>,
  ): DecisionDeposit {
    if (!this.ctx.config.mcp.decisions) {
      throw new Refusal(
        "Refusé : cette instance de Solera n'ouvre pas les demandes de décision aux agents (`[mcp] decisions` dans config.toml). Décide selon tes instructions, ou pose ta question dans ta réponse.",
      )
    }
    const policy = parseAgentConfig(requester.config).decisions
    if (!allowsRequest(policy)) {
      throw new Refusal(
        "Refusé : les demandes de décision sont interdites à cette session. Décide selon tes instructions, ou pose ta question dans ta réponse. L'utilisateur peut les permettre dans ses paramètres de permissions, et la relancer.",
      )
    }
    if (!requester.projectId) {
      throw new Refusal(
        "Refusé : une demande de décision exige un projet, et cette session n'en a pas — sa réponse revient par la messagerie entre sessions, qui vit dans un projet. Ici, quelqu'un lit la session : pose ta question dans ta réponse.",
      )
    }
    const project = this.requireProject(requester.projectId)
    if (!this.decisions) throw new Refusal('Les décisions ne sont pas disponibles sur ce serveur.')
    return this.decisions.request(request, requester, project, payload, policy === 'auto')
  }

  // --- actions -------------------------------------------------------------------

  private projectAction(requester: ConversationRow, id: unknown) {
    if (typeof id !== 'string' || !id) throw new Refusal('Le paramètre `id` est requis (voir manage_actions, type `list`).')
    try {
      const row = loadAction(this.ctx.db, id)
      if (row.projectId === requester.projectId) return row
    } catch {
      // Même réponse qu'une action d'un autre projet.
    }
    throw new Refusal(`Aucune action \`${id}\` dans ce projet : \`manage_actions\` (type \`list\`) donne les identifiants.`)
  }

  /**
   * Créée ou modifiée en `proposed` : l'utilisateur relit la commande avant que son
   * premier clic la lance. Renommer ou redécrire un bouton relu ne change pas son statut.
   *
   * Une cadence se relit comme une commande : planifiée, elle partirait sans clic. Les
   * bornes d'une cadence d'agent sont celles de `schedule_task`.
   */
  private registerAction(requester: ConversationRow, project: ProjectRow, payload: Record<string, unknown>): string {
    const updating = payload.id !== undefined && payload.id !== null && payload.id !== ''
    const fields: Record<string, unknown> = Object.fromEntries(
      ['label', 'description', 'kind', 'command', 'subdir', 'url']
        .filter((key) => payload[key] !== undefined && payload[key] !== null)
        .map((key) => [key, payload[key]]),
    )
    if (payload.schedule !== undefined && payload.schedule !== null) {
      // Les mêmes refus que schedule_task : une commande planifiée tourne hors de la
      // session, et un tir qui en planifie d'autres se multiplierait.
      if (this.confined(requester)) {
        throw new Refusal('Refusé : cette session est confinée, et une commande planifiée tournerait hors de son confinement. Propose-la à l’utilisateur.')
      }
      if (requester.scheduleId) {
        throw new Refusal("Refusé : cette session est elle-même un tir planifié. Ouvre plutôt une carte avec `write_cards` (type `create`).")
      }
    }
    if (payload.schedule !== undefined) fields.schedule = parseActionSchedule(payload.schedule, !updating)
    if (payload.on_demand !== undefined && payload.on_demand !== null) fields.onDemand = payload.on_demand
    if (payload.placement !== undefined && payload.placement !== null) {
      const placement = actionPlacementSchema.safeParse(payload.placement)
      if (!placement.success) {
        throw new Refusal('Refusé : `placement` vaut `follow`, `root`, `branch` ou `per-worktree`.')
      }
      fields.placement = placement.data
    }
    if (payload.branch !== undefined) fields.pinnedBranch = payload.branch === '' ? null : payload.branch
    const existing = updating ? this.projectAction(requester, payload.id) : null
    refuseIncoherentPlacement(fields, existing)
    const when = (row: CommandActionRow) => {
      if (row.cadence === null) return describePlacement(row)
      const next = row.scheduleEnabled
        ? `, prochain tir ${row.nextRunAt ? new Date(row.nextRunAt).toLocaleString('fr-FR') : 'aucun'} (heure du serveur)`
        : ', en pause'
      const stop = row.stopCadence
        ? ` Arrêtée ${describeCadence(readActionCadence(row.stopCadence)!)}${row.nextStopAt ? `, prochain arrêt ${new Date(row.nextStopAt).toLocaleString('fr-FR')}` : ''}.`
        : ''
      return `${describePlacement(row)} Planifiée (${describeCadence(readActionCadence(row.cadence)!)})${next}${row.onDemand ? '' : ', sans bouton'} : chaque tir part sans clic, sans terminal, à la racine du projet (et dans son sous-dossier).${stop}`
    }
    if (existing) {
      const row = existing
      const parsed = updateProjectActionBodySchema.safeParse(fields)
      if (!parsed.success) throw new Refusal(describeZod(parsed.error))
      const next = updateAction(this.ctx.db, row, parsed.data, requester.id)
      // Ses unités tourneraient sans plus de bouton ; l'arrêt n'attend pas la réponse.
      if (unitsOrphanedBy(row, next)) void this.actions?.forget(row).catch(() => undefined)
      return next.approvedAt
        ? `Action « ${next.label} » mise à jour ; elle reste validée.${when(next)}`
        : `Action « ${next.label} » mise à jour. Ce qu'elle exécute a changé : l'utilisateur doit la valider avant qu'elle parte d'un clic ou à sa cadence.${when(next)}`
    }
    const parsed = createProjectActionBodySchema.safeParse(fields)
    if (!parsed.success) throw new Refusal(describeZod(parsed.error))
    const row = createAction(this.ctx.db, project.id, parsed.data, requester.id)
    return `Action « ${row.label} » (${row.kind}, id ${row.id}) proposée. Elle apparaît dans l'onglet Actions du panneau ; l'utilisateur la valide avant son premier lancement.${when(row)}`
  }

  private async removeAction(requester: ConversationRow, payload: Record<string, unknown>): Promise<string> {
    const row = this.projectAction(requester, payload.id)
    await this.actions?.forget(row)
    deleteAction(this.ctx.db, row.id)
    return `Action « ${row.label} » supprimée${row.kind === 'service' ? ', et son service arrêté' : ''}.`
  }

  /**
   * Lance l'action dans le worktree de la session qui demande. Permis même pour une
   * action encore proposée : l'agent pourrait exécuter la même commande dans son shell,
   * la relecture protège le clic de l'utilisateur, pas l'agent de lui-même.
   *
   * Sans arguments ajoutés : la commande qui part d'ici est celle que l'action porte,
   * et une variante se lance dans son propre shell.
   */
  private async runAction(
    requester: ConversationRow,
    project: ProjectRow,
    payload: Record<string, unknown>,
  ): Promise<string> {
    if (!this.actions) throw new Refusal('Les actions ne sont pas disponibles sur ce serveur.')
    if (payload.args !== undefined && payload.args !== null) {
      throw new Refusal("`args` n'est pas accepté : run_action lance la commande de l'action telle quelle. Pour une variante, exécute-la dans ton shell.")
    }
    const row = this.projectAction(requester, payload.id)
    if (!row.onDemand) {
      throw new Refusal(`« ${row.label} » est une commande planifiée, pas à la demande : elle ne part qu'à sa cadence. Pour la jouer maintenant, exécute sa commande dans ton shell.`)
    }
    const result = await this.actions.run(row, resolveConversationCwd(this.ctx.db, requester) ?? project.workspacePath, requester.id, {
      trigger: 'agent',
    })
    if (result.service) {
      // Un temps pour qu'un échec immédiat (port pris, commande introuvable) se voie.
      if (!result.alreadyRunning) await new Promise((resolve) => setTimeout(resolve, 2000))
      const fresh = await this.actions.toDto(row)
      return describeRun(row.label, result, fresh.service)
    }
    return describeRun(row.label, result, null)
  }

  // --- list_models ---------------------------------------------------------------

  private async listModels(
    requester: Requester,
    project: ProjectRow,
    payload: Record<string, unknown>,
  ): Promise<string> {
    const agents: AgentKind[] =
      payload.agent === undefined || payload.agent === null || payload.agent === ''
        ? [...agentKindSchema.options]
        : [this.parseAgent(payload.agent, requester.agent)]

    const sections: string[] = []
    for (const agent of agents) {
      const defaults = await this.launchConfig(agent, project, requester.userId, {}).catch(() => null)
      const models = await this.registry
        .adapter(agent)
        .models()
        .then((listing) => listing.models)
        .catch(() => null)
      const head = defaults
        ? `## ${agent} — par défaut : modèle ${describeModel(defaults)}, effort ${describeEffort(defaults)}`
        : `## ${agent}`
      if (!models) {
        sections.push(`${head}\nCatalogue injoignable : le CLI n'est peut-être pas installé.`)
        continue
      }
      const lines = models.map((model) => {
        const efforts = model.efforts.map((entry) => entry.value)
        return `- \`${model.value}\` (${model.displayName})${model.isDefault ? ' [défaut du CLI]' : ''}${efforts.length > 0 ? ` — efforts : ${efforts.join(', ')}` : ''}`
      })
      sections.push([head, ...lines].join('\n'))
    }
    return `${sections.join('\n\n')}\n\nDans start_session, \`model\` accepte la valeur ou le nom affiché, et \`effort: "max"\` prend le plus haut niveau quand le modèle n'en a pas de ce nom.`
  }
}

/**
 * La cadence telle qu'un agent la donne : au plus un de `every_minutes`, `cron`, `at`.
 * Null sans aucun des trois : la tâche ne part qu'à la demande.
 *
 * Trois paramètres à plat plutôt qu'un objet discriminé : c'est la forme qu'un modèle
 * remplit sans se tromper, et celle de `CronCreate` qu'il connaît déjà.
 */
function parseAgentCadence(payload: Record<string, unknown>): ScheduleCadence | null {
  const given = ['every_minutes', 'cron', 'at'].filter(
    (key) => payload[key] !== undefined && payload[key] !== null && payload[key] !== '',
  )
  if (given.length > 1) {
    throw new Refusal(
      'Donne au plus une cadence : `every_minutes` (intervalle), `cron` (motif à cinq champs) ou `at` (date et heure uniques, ISO 8601). Sans cadence, la tâche ne part qu’à la demande.',
    )
  }
  if (given.length === 0) return null

  let candidate: unknown
  if (given[0] === 'every_minutes') {
    candidate = { kind: 'interval', minutes: payload.every_minutes }
  } else if (given[0] === 'cron') {
    candidate = { kind: 'cron', expression: typeof payload.cron === 'string' ? payload.cron.trim() : payload.cron }
  } else {
    const at = typeof payload.at === 'string' ? Date.parse(payload.at) : Number.NaN
    if (Number.isNaN(at)) throw new Refusal('`at` doit être une date ISO 8601, par exemple 2026-10-12T09:00:00+02:00.')
    if (at <= Date.now()) throw new Refusal('`at` est dans le passé.')
    candidate = { kind: 'once', at }
  }

  const parsed = scheduleCadenceSchema.safeParse(candidate)
  if (!parsed.success) {
    throw new Refusal(
      given[0] === 'cron'
        ? `Motif cron invalide « ${String(payload.cron)} » : cinq champs (minute heure jour mois jour-de-semaine), lus à l'heure du serveur.`
        : '`every_minutes` doit être un entier positif.',
    )
  }

  const cadence = parsed.data
  if (cadence.kind === 'interval' && cadence.minutes < MIN_AGENT_SCHEDULE_MINUTES) {
    throw new Refusal(`Intervalle trop court : ${MIN_AGENT_SCHEDULE_MINUTES} minutes au moins.`)
  }
  if (cadence.kind === 'cron') {
    const [first, second] = new Cron(cadence.expression, { paused: true }).nextRuns(2)
    if (first && second && second.getTime() - first.getTime() < MIN_AGENT_SCHEDULE_MINUTES * 60_000) {
      throw new Refusal(`Motif trop serré : ${MIN_AGENT_SCHEDULE_MINUTES} minutes au moins entre deux tirs.`)
    }
  }
  return cadence
}

/**
 * Le `schedule` de `register_action` : une cadence comme celle de `schedule_task`, une
 * durée maximale, une pause. Null retire la planification. En modification, une pause
 * seule (`enabled`) garde la cadence.
 */
function parseActionSchedule(raw: unknown, requireCadence: boolean): ActionSchedulePatch | null {
  if (raw === null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Refusal('`schedule` est un objet : `every_minutes`, `cron` ou `at`, et au besoin `max_duration_minutes` et `enabled`. Null retire la planification.')
  }
  const given = raw as Record<string, unknown>
  const schedule: ActionSchedulePatch = {}
  // Sans cadence, une tâche d'agent ne part qu'à la demande ; une commande planifiée en
  // a besoin d'une, sauf pour une pause seule en modification.
  const cadence = parseAgentCadence(given)
  if (cadence) schedule.cadence = cadence
  else if (requireCadence) {
    throw new Refusal('`schedule` demande une cadence : `every_minutes`, `cron` ou `at`.')
  }
  const maxDuration = given.max_duration_minutes
  if (maxDuration !== undefined && maxDuration !== null) {
    if (
      typeof maxDuration !== 'number' ||
      !Number.isInteger(maxDuration) ||
      maxDuration < MIN_SCHEDULE_DURATION_MINUTES ||
      maxDuration > MAX_SCHEDULE_DURATION_MINUTES
    ) {
      throw new Refusal(`\`max_duration_minutes\` est un entier entre ${MIN_SCHEDULE_DURATION_MINUTES} et ${MAX_SCHEDULE_DURATION_MINUTES}.`)
    }
    schedule.maxDurationMinutes = maxDuration
  }
  if (given.enabled !== undefined && given.enabled !== null) {
    if (typeof given.enabled !== 'boolean') throw new Refusal('`schedule.enabled` vaut true ou false.')
    schedule.enabled = given.enabled
  }
  // L'arrêt d'un service planifié : une cadence de la même forme, ou null pour le retirer.
  if (given.stop !== undefined) {
    if (given.stop === null) schedule.stopCadence = null
    else if (typeof given.stop !== 'object' || Array.isArray(given.stop)) {
      throw new Refusal('`schedule.stop` est un objet : `every_minutes`, `cron` ou `at`, comme la cadence. Null retire l’arrêt.')
    } else {
      const stop = parseAgentCadence(given.stop as Record<string, unknown>)
      if (!stop) throw new Refusal('`schedule.stop` demande une cadence : `every_minutes`, `cron` ou `at`.')
      schedule.stopCadence = stop
    }
  }
  return schedule
}

/**
 * Les refus du placement et de l'arrêt, dits à l'agent avant d'écrire : le serveur
 * refuserait aussi, mais d'un code d'API qui ne lui dit pas quoi corriger (#260).
 * `existing` : l'action modifiée, dont les champs non donnés restent.
 */
function refuseIncoherentPlacement(fields: Record<string, unknown>, existing: CommandActionRow | null): void {
  const kind = (fields.kind ?? existing?.kind) as CommandActionRow['kind'] | undefined
  const placement = (fields.placement ?? existing?.placement ?? 'follow') as CommandActionRow['placement']
  const branch = fields.pinnedBranch !== undefined ? fields.pinnedBranch : (existing?.pinnedBranch ?? null)
  const url = (fields.url ?? existing?.url ?? null) as string | null
  const schedule = fields.schedule as ActionSchedulePatch | null | undefined
  if (kind === 'task' && fields.placement !== undefined && placement !== 'follow') {
    throw new Refusal('Refusé : une `task` tourne toujours là où on la lance. `placement` ne vaut que pour un `service`.')
  }
  if (fields.pinnedBranch && placement !== 'branch') {
    throw new Refusal('Refusé : `branch` ne vaut qu’avec `placement: "branch"`.')
  }
  if (placement === 'branch' && (typeof branch !== 'string' || !branch.trim())) {
    throw new Refusal('Refusé : `placement: "branch"` demande `branch`, la branche sur laquelle le service tourne toujours.')
  }
  if (placement === 'per-worktree' && url && !url.includes('{port}')) {
    throw new Refusal('Refusé : une instance par worktree écoute sur son propre port, que sa commande reçoit dans `PORT`. Son `url` doit contenir `{port}`.')
  }
  if (schedule?.stopCadence) {
    if (kind === 'task') throw new Refusal('Refusé : seul un `service` s’arrête à heure fixe. Une `task` finit seule.')
    if (!schedule.cadence && !existing?.cadence) {
      throw new Refusal('Refusé : `schedule.stop` arrête un service planifié. Donne aussi sa cadence de démarrage (`every_minutes`, `cron` ou `at`).')
    }
  }
}

/** Où tourne un service, dit à l'agent après l'écriture ; rien pour une tâche, qui suit. */
function describePlacement(row: Pick<CommandActionRow, 'kind' | 'placement' | 'pinnedBranch'>): string {
  if (row.kind === 'task' || row.placement === 'follow') return ''
  if (row.placement === 'root') return ' Il tourne toujours à la racine du projet.'
  if (row.placement === 'branch') return ` Il tourne toujours sur la branche \`${row.pinnedBranch}\`.`
  return ' Une instance par worktree, chacune sur son port (`PORT`).'
}

function describeCadence(cadence: ScheduleCadence): string {
  if (cadence.kind === 'interval') return `toutes les ${cadence.minutes} minutes`
  if (cadence.kind === 'cron') return `motif cron \`${cadence.expression}\``
  return `une seule fois, le ${new Date(cadence.at).toLocaleString('fr-FR')}`
}

function nameModel(model: AgentModelDto): string {
  return model.displayName && model.displayName !== model.value ? `${model.value} (${model.displayName})` : model.value
}

/**
 * Trouve le modèle que l'agent désigne, souvent du nom qu'a dit l'utilisateur
 * (« Astra », « opus ») plutôt que de son identifiant exact.
 */
export function matchModel(catalog: AgentModelDto[], wanted: string): AgentModelDto | null {
  const needle = wanted.toLowerCase()
  const exact = catalog.find((model) => model.value.toLowerCase() === needle)
  if (exact) return exact
  const named = catalog.find((model) => model.displayName.toLowerCase() === needle)
  if (named) return named
  const partial = catalog.filter(
    (model) => model.value.toLowerCase().includes(needle) || model.displayName.toLowerCase().includes(needle),
  )
  // Un seul candidat, ou rien : deviner entre deux modèles serait choisir à la place
  // de l'utilisateur.
  return partial.length === 1 ? (partial[0] ?? null) : null
}

/**
 * `max` vaut le niveau de ce nom s'il existe (Codex en propose un, sous `ultra`), et
 * sinon le plus haut du modèle : l'utilisateur dit « effort max » sans savoir qu'un
 * modèle donné s'arrête à `xhigh`. Les catalogues listent les niveaux du plus bas au
 * plus haut.
 */
export function matchEffort(efforts: string[], wanted: string): string | null {
  if (efforts.includes(wanted)) return wanted
  if (wanted === 'max' || wanted === 'maximum') return efforts.at(-1) ?? null
  if (wanted === 'min' || wanted === 'minimum') return efforts[0] ?? null
  return null
}

function withEffort(config: AgentConfig, effort: string): AgentConfig {
  // Le schéma refuse plus bas un niveau que Claude ne connaît pas : le transtypage ne
  // sert qu'à passer la chaîne jusque-là.
  if (config.agent === 'claude') return { ...config, effort: effort as typeof config.effort }
  if (config.agent === 'codex' || config.agent === 'grok') return { ...config, reasoningEffort: effort }
  return { ...config, variant: effort }
}

/** L'effort sous le nom que chaque CLI lui donne : la variante, chez opencode. */
function effortOf(config: AgentConfig): string {
  if (config.agent === 'claude') return config.effort
  if (config.agent === 'opencode') return config.variant
  return config.reasoningEffort
}

function describeModel(config: AgentConfig): string {
  return config.model || 'celui du CLI'
}

function describeEffort(config: AgentConfig): string {
  return effortOf(config) || 'celui du CLI'
}

function describePermissions(config: AgentConfig): string | null {
  if (config.agent === 'claude' && config.permissionMode === 'manual') {
    return "Ses permissions sont en mode manuel, comme les défauts du projet : elle s'arrêtera pour demander à l'utilisateur avant d'agir."
  }
  if (config.agent === 'codex' && config.askForApproval !== 'never' && config.askForApproval !== '') {
    return "Elle demandera l'approbation de l'utilisateur pour ce qui sort de son bac à sable, comme le veulent les défauts du projet."
  }
  if (config.agent === 'opencode' && (config.permissions.edit === 'ask' || config.permissions.bash === 'ask')) {
    return "Elle demandera la permission de l'utilisateur avant d'écrire ou d'exécuter, comme le veulent les défauts du projet."
  }
  if (config.agent === 'grok' && (config.permissionMode === 'default' || config.permissionMode === 'plan')) {
    return "Elle demandera la permission de l'utilisateur avant d'écrire ou d'exécuter, comme le veulent les défauts du projet."
  }
  return null
}

function describeZod(error: ZodError): string {
  const issues = error.issues.map((issue) => `\`${issue.path.join('.') || 'paramètres'}\` : ${issue.message}`)
  return `Paramètres invalides — ${issues.join(' ; ')}`
}

function describeRun(
  label: string,
  result: ProjectActionRunResult,
  service: ProjectActionRunResult['service'],
): string {
  if (service) {
    const ports = service.ports.length > 0 ? `, ports ${service.ports.join(', ')}` : ''
    const state = `unité ${service.unit} : ${service.state}${ports}`
    if (result.alreadyRunning) return `« ${label} » tournait déjà (${state}).`
    if (service.state === 'failed') {
      return `« ${label} » a échoué au démarrage (${state}). Journal : journalctl --user -u ${service.unit} -n 50`
    }
    return `« ${label} » démarré (${state}). Journal : journalctl --user -u ${service.unit} -n 50`
  }
  const terminal = result.terminal
  if (result.alreadyRunning) return `« ${label} » tourne déjà dans le terminal « ${terminal?.title ?? label} » du panneau.`
  return `« ${label} » lancé dans un terminal du panneau, sous les yeux de l'utilisateur. Tu n'en lis pas la sortie : pour l'exploiter toi-même, exécute la commande dans ton shell.`
}
