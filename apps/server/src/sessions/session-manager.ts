import type { FastifyInstance } from 'fastify'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { serverLog } from '../logger.js'
import { StartupSteps } from './startup-steps.js'
import { processOrigins } from '../services/origins.js'
import { and, eq, gt, inArray, isNull, not, or, sql } from 'drizzle-orm'
import {
  conversationHandoffs,
  conversations,
  permissionRequests,
  projects,
  worktrees,
  type ConversationRow,
  type Db,
} from '@solera/db'
import {
  allowsRequest,
  DEVCONTAINER_ENVIRONMENT,
  diffAgentConfig,
  isConfined,
  parseAgentConfig,
  PREFERRED_CLI_RELEASES,
  RESUMES_FROM_OTHER_DIRECTORY,
  sameEnvironment,
  type AgentConfig,
  type ConversationMetrics,
  type ConversationStatus,
  type ExecutionEnvironment,
  type CliRequestKind,
  type DesktopActivity,
  type DesktopStopResult,
  type SoleraEvent,
  type TaskReplyBody,
} from '@solera/protocol'
import type { OutgoingNotification } from '../notifications/dispatcher.js'
import type { AgentRegistry } from '../agents/registry.js'
import { managedBinDir, type CliLauncher } from '../agents/cli-binary.js'
import { copyTranscript } from '../agents/claude/transcript.js'
import { claudeTranscripts, containerClaudeHome } from '../agents/claude/transcript-home.js'
import { builtinMcpEnabled, builtinMcpServer } from '../agents/mcp-builtin.js'
import { McpSessionTokens } from '../agents/mcp-session-tokens.js'
import { soleraUrlAt, soleraUrlForAgents, soleraUrlOnMachine } from '../instance/agent-url.js'
import { sessionReferenceContext } from '../conversations/references.js'
import { projectOverview } from '../agents/overview.js'
import { instructionsAppendix, resolveInstructionsMode } from '../instructions/store.js'
import { adoptSessionTitle, sessionTitleReminder } from '../conversations/title.js'
import { ensureProjectMemory, freeThreadMemoryDir, memoryAppendixForCodex } from '../memory/store.js'
import { resolveMcpServers } from '../agents/mcp-registry.js'
import type { SecretStore } from '../secrets/store.js'
import type { ClaudeAccountStore } from '../claude-accounts/store.js'
import { userCodexHome, type CodexAccountHomes } from '../codex-accounts/homes.js'
import type { CodexAccountStore } from '../codex-accounts/store.js'
import { userGrokHome, type GrokAccountHomes } from '../grok-accounts/homes.js'
import type { GrokAccountStore } from '../grok-accounts/store.js'
import type {
  AgentRunner,
  OutgoingAttachment,
  OutgoingMention,
  RunnerContext,
} from '../agents/types.js'
import type { Config } from '../config.js'
import type { EventLog } from '../events/event-log.js'
import { ServerBus } from '../events/server-bus.js'
import { conversationMetrics } from '../conversations/metrics.js'
import { SkillLibraryLayout } from '../skill-library/layout.js'
import { rebaseInProgress } from '../git-rebase.js'
import { grantsForConversation } from '../scheduler/task-grants.js'
import { gitIdentityEnv } from '../git/exec.js'
import { clip, errorMessage } from '../text.js'
import { agentCwd, resolveMention } from '../workspace.js'
import { conflict, describeHttpError, HttpError, notFound } from '../http/errors.js'
import {
  checkWorktree,
  directoryGone,
  isWorkingDirectoryMissing,
  workingDirectoryMissing,
} from '../worktrees/gone.js'
import { reviveWorktree, type RevivedWorktree } from '../worktrees/revive.js'
import type { StorybookSupervisor } from '../design-system/storybooks.js'
import {
  CheckpointError,
  captureSnapshot,
  checkpointRef,
  copyCheckpoints,
  deleteCheckpoints,
  diffCheckpoint,
  restoreSnapshot,
} from '../checkpoints.js'
import { serialized } from '../git-write.js'
import { goneWorktrees, linkedWorktreePaths } from '../worktrees/linked.js'
import { readCredentialMasking } from '../settings/app-settings.js'
import { agentSecrets, type ConfinementScope } from '../environments/confined/plan.js'
import type { EnvironmentProvider } from '../environments/provider.js'
import { CODEX_API_KEY_VARIABLE, GROK_API_KEY_VARIABLE } from '../environments/confined/egress/masking.js'
import { sessionScope, type SessionScopeInput } from '../environments/confined/scope.js'
import { engineColumns, Environments, environmentOf, podUsersOf } from '../environments/environments.js'
import { hostEnvironment } from '../environments/host.js'
import type { RunnerHostSnapshot, RunnerHosts } from '../runner-hosts/registry.js'
import { RemoteRunner } from '../runner-hosts/remote-runner.js'
import { Devcontainers, type ContainerNeed } from '../environments/devcontainer/containers.js'
import { nativeConfinement } from '../environments/confined/native.js'
import { endpointOf } from '../environments/confined/sealed/policy.js'
import { githubAccessFor } from './sealed-github.js'
import { sealedCa, writeTrustFiles, type SealedCa, type TrustFiles } from '../environments/confined/sealed/proxy.js'
import { currentOs } from '../environments/engines.js'
import { EphemeralPod } from '../environments/kubernetes/confined.js'
import { PodEnvironment } from '../environments/kubernetes/environment.js'
import { PodEnvironments, THREADS_POD_PROJECT } from '../environments/kubernetes/pods.js'
import { vaultRoot } from '../settings/app-settings.js'
import { readMemoryBudget, type MemoryBudget } from '../platform/memory.js'
import { admit, type Room } from './admission.js'
import { LiveActivity } from './live-activity.js'
import { patchOverrides, refreshConversationConfig } from '../conversations/config-inheritance.js'

/** Un message ecrit pendant un tour, en attente de la fin de celui-ci. */
interface TurnQueueEntry {
  queueId: string
  clientMessageId: string
  text: string
  attachments: OutgoingAttachment[]
  mentions: string[]
  skills: string[]
}

interface ManagedRunner {
  runner: AgentRunner
  /**
   * L'environnement où tourne son CLI. Confiné, il est à ce runner seul, et son arrêt le
   * ferme : ce que l'agent a lancé meurt, son home privé s'efface.
   */
  environment: EnvironmentProvider
  lastActivity: number
  status: ConversationStatus
  /**
   * Le dernier statut que `setStatus` a écrit en base pour ce runner, `undefined` avant
   * le premier. Distinct de `status`, qui part de `idle` alors que la ligne peut dire
   * `interrupted` ou `error` : seul un statut réellement écrit permet de sauter la
   * réécriture d'une valeur identique.
   */
  persistedStatus?: ConversationStatus
  idleTimer: NodeJS.Timeout | null
  /**
   * Travaux de fond vivants, tels que le dernier `background.updated` les décrit.
   *
   * En mémoire et non en base : ils appartiennent au process CLI, et meurent avec
   * lui. Une conversation rechargée après un redémarrage n'en a plus aucun.
   */
  background: number
  /**
   * Boucles armées, telles que le dernier `loops.updated` les décrit. En mémoire pour
   * la même raison que `background` : elles ne survivent pas au process CLI.
   */
  loops: number
  /**
   * Pourquoi ce runner doit être relancé, quand un réglage n'a pas pu être appliqué à
   * chaud pendant un tour. Le redémarrage attend la fin du tour ; `null` le reste du
   * temps. Voir `reloadConfig`.
   */
  pendingRestart: string | null
  /**
   * Les worktrees liés que le CLI a reçus comme dossiers en plus (`workTrees`), au
   * dernier appel. Claude ne les lit qu'au lancement : un arbre retiré depuis resterait
   * dans ses arguments, et c'est ce qui fait relancer le process au tour suivant (voir
   * `recycleIfTreesGone`). Absent tant que le CLI ne les a pas demandés.
   */
  linkedTrees?: readonly string[]
}

/** Le temps laissé à chaque runner par « Arrêter » de l'app de bureau, avant d'arrêter son hôte. */
const STOP_EVERYTHING_RUNNER_MS = 10_000

/** Le plus long qu'une commande de préparation `sealed` peut prendre (#412). */
const SEALED_PREPARE_TIMEOUT_MS = 15 * 60 * 1000

/** Les dernières lignes de la commande de préparation, montrées dans le fil. */
const SEALED_PREPARE_LOG_LINES = 40

/** Fenêtre de déduplication des envois (invariant I5). Voir sendMessage(). */
const DEDUPE_TTL_MS = 5 * 60 * 1000

/**
 * Point de reprise ouvert pour le tour en cours : la capture d'avant est faite, celle
 * d'après attend la fin du tour. Les fichiers que les outils touchent sont retenus ici
 * pour distinguer, au diff, le travail du tour de ce qu'un pull a pu apporter.
 */
interface ActiveCheckpoint {
  key: string
  cwd: string
  edited: Set<string>
}

/** Au-delà, l'événement de fin ne liste plus les fichiers : le fil n'en montre pas tant. */
const CHECKPOINT_EVENT_FILES = 500

/**
 * Événements qui valent une notification, avec ce qu'ils annoncent.
 *
 * Liste nommée plutôt qu'une règle implicite : notifier chaque événement du journal
 * reviendrait à n'être lu par personne. Ne sont retenus que les moments où l'agent
 * réclame une décision, et la fin d'un tour, qu'on ne peut pas deviner de loin.
 */
const NOTIFIABLE: Partial<Record<SoleraEvent['type'], string>> = {
  'permission.requested': 'Une autorisation est demandée',
  'question.requested': "L'agent te demande de choisir",
  'elicitation.requested': 'Un service demande une saisie',
  'plan.review_requested': 'Un plan attend ta validation',
  'turn.completed': "L'agent a terminé",
}

/**
 * Ce que porte l'événement `status` du bus. Repris tel quel par le message WebSocket du
 * même nom : le hub ne fait que rediffuser, il n'a rien à recomposer.
 */
export interface StatusBroadcast {
  conversationId: string
  status: ConversationStatus
  warm: boolean
  background: number
  loops: number
  /** Voir le message `status` du protocole : la config en vigueur, `null` à froid. */
  appliedConfig: AgentConfig | null
  lastNotableSeq: number
  metrics: ConversationMetrics
}

/**
 * L'aiguillage des notifications (`notifications/dispatcher.ts`), vu d'ici : c'est lui
 * qui sait qui regarde quoi, et qui choisit entre un toast, une notification système
 * ou rien.
 */
export interface ConversationNotifier {
  dispatch(userId: string, notification: OutgoingNotification): Promise<void>
}

/** Ce qu'un CLI attend, rangé par sorte : ce qui vaut un toast, contrairement à une fin de tour. */
const REQUEST_KINDS: Partial<Record<SoleraEvent['type'], CliRequestKind>> = {
  'permission.requested': 'permission',
  'question.requested': 'question',
  'elicitation.requested': 'elicitation',
  'plan.review_requested': 'plan',
}

/** Ce qu'un CLI attend, en une ligne : l'outil et sa cible, ou la question posée. */
function requestDetail(event: SoleraEvent): string | null {
  if (event.type === 'permission.requested') {
    const input = (event.input ?? {}) as Record<string, unknown>
    const target = [input.command, input.file_path, input.path, input.url, input.pattern].find(
      (value) => typeof value === 'string',
    )
    return clip(target ? `${event.toolName} : ${String(target)}` : event.toolName, 160)
  }
  if (event.type === 'question.requested') return event.questions[0] ? clip(event.questions[0].question, 160) : null
  if (event.type === 'elicitation.requested') return clip(`${event.serverName} : ${event.message}`, 160)
  return null
}

export class SessionManager {
  private readonly runners = new Map<string, ManagedRunner>()
  /** Démarrages en cours, pour qu'un envoi concurrent attende au lieu de doubler. */
  private readonly startingRunners = new Map<string, Promise<AgentRunner>>()
  private readonly recentClientMessages = new Map<string, number>()
  /**
   * Messages en attente, par conversation.
   *
   * En mémoire seulement : un message qui n'a jamais atteint le CLI n'a pas à survivre
   * à un redémarrage, et le journal porte déjà de quoi le clore proprement à la
   * reprise (voir `expireQueuedMessages`).
   */
  private readonly queues = new Map<string, TurnQueueEntry[]>()
  private readonly checkpoints = new Map<string, ActiveCheckpoint>()
  /** Les recréations d'arbre en cours, par worktree : deux envois n'en lancent qu'une. */
  private readonly revivals = new Map<string, Promise<RevivedWorktree | null>>()
  /** Ce que l'agent doit apprendre au prochain lancement d'un arbre recréé pour lui. */
  private readonly revivedNotes = new Map<string, string>()
  /**
   * Renseigné après coup : l'aiguillage dépend du service de push, construit après le
   * gestionnaire. Sans lui, rien ne part.
   */
  private notifier: ConversationNotifier | null = null
  private storybooks: StorybookSupervisor | null = null
  /** L'IP de `server.host` (#753) ; sans elle, `soleraUrlOnMachine` l'écrit tel quel. */
  private machineAddress: string | null = null
  private githubToken: ((userId: string) => string | undefined) | undefined
  readonly statusBus = new ServerBus()
  /** Ce que chaque session fait en ce moment, poussé par le bus (`activity`). */
  readonly liveActivity = new LiveActivity((conversationId, activity) =>
    this.statusBus.emit('activity', { conversationId, activity }),
  )
  /**
   * Les jetons qui ouvrent le serveur MCP de Solera aux runners vivants : émis au
   * lancement, révoqués à l'arrêt. La route MCP les lit pour savoir qui lui parle.
   */
  readonly mcpTokens: McpSessionTokens

  constructor(
    private readonly db: Db,
    private readonly log: EventLog,
    private readonly config: Config,
    private readonly registry: AgentRegistry,
    private readonly secrets: SecretStore,
    private readonly claudeAccounts: ClaudeAccountStore,
    private readonly codexAccounts: { store: CodexAccountStore; homes: CodexAccountHomes },
    private readonly grokAccounts: { store: GrokAccountStore; homes: GrokAccountHomes },
  ) {
    this.mcpTokens = new McpSessionTokens(db)
    const pods = PodEnvironments.inCluster(
      config.paths,
      config.server,
      (projectId) => podUsersOf(db, projectId),
      () => vaultRoot(db, config),
    )
    const accounts = {
      usersOf: (projectId: string) => podUsersOf(db, projectId),
      accountHomesOf: (userId: string) => [
        ...codexAccounts.store.list(userId).map((account) => codexAccounts.homes.path(account.id)),
        ...grokAccounts.store.list(userId).map((account) => grokAccounts.homes.path(account.id)),
      ],
    }
    let sealed: { ca: SealedCa; trust: TrustFiles } | null = null
    this.environments = new Environments(
      db,
      new Devcontainers(config.paths, accounts, config.server, config.devcontainers?.idleMinutes ?? 0),
      nativeConfinement,
      pods,
      currentOs(),
      // Lue ou créée au premier besoin : la plupart des instances n'ouvrent jamais de session `sealed`.
      () => {
        if (sealed) return sealed
        const ca = sealedCa(config.paths.data)
        sealed = { ca, trust: writeTrustFiles(join(config.paths.data, 'sealed-ca'), ca) }
        return sealed
      },
    )
    // Les pods confinés d'un serveur arrêté n'ont plus de propriétaire (#312).
    pods?.sweepEphemeral().then(
      (count) => count > 0 && console.info(`[environments] ${count} pod(s) confiné(s) laissé(s) par le serveur précédent, supprimé(s)`),
      (err: unknown) => console.warn('[environments] ménage des pods confinés impossible :', err),
    )
  }

  /**
   * Où tournent les sessions, et leurs terminaux : la seule porte vers un fournisseur
   * d'environnement, partagée avec les routes et les actions.
   */
  readonly environments: Environments

  /** Le CLI préparé pour chaque conversation, que son pod confiné apporte à l'ouverture (#312). */
  private readonly preparedAgents = new Map<string, NonNullable<ContainerNeed['agent']>>()

  /**
   * Au démarrage, aucune conversation ne peut légitimement être en cours : les
   * runners sont morts avec le process précédent. Les laisser en `running` afficherait
   * un état mensonger et bloquerait l'envoi de messages.
   */
  recoverInterrupted(): string[] {
    // Celles qu'un hôte de runner porte peut-être encore (ADR 0006) : leur runner a
    // survécu au serveur précédent. Elles attendent son retour au lieu d'être marquées
    // interrompues, le temps du délai de grâce (#640).
    const reclaimable = this.runnerHosts?.assigned() ?? []
    const spared = (column: typeof conversations.id | typeof permissionRequests.conversationId) =>
      reclaimable.length > 0 ? not(inArray(column, reclaimable)) : undefined
    const stale = this.db
      .select({ id: conversations.id })
      .from(conversations)
      .where(and(eq(conversations.status, 'running'), spared(conversations.id)))
      .all()

    const awaiting = this.db
      .select({ id: conversations.id })
      .from(conversations)
      .where(and(eq(conversations.status, 'awaiting_input'), spared(conversations.id)))
      .all()

    // Relevé avant toute écriture : la remise à zéro plus bas efface ce qui permet de
    // retrouver les conversations qui portaient du travail détaché.
    const detached = new Map(
      this.db
        .select({ id: conversations.id, loops: conversations.loopCount })
        .from(conversations)
        .where(and(or(gt(conversations.backgroundCount, 0), gt(conversations.loopCount, 0)), spared(conversations.id)))
        .all()
        .map((row) => [row.id, row.loops > 0]),
    )

    for (const row of [...stale, ...awaiting]) {
      this.interruptRecovered(row.id, detached.get(row.id) ?? false)
      detached.delete(row.id)
    }

    // Le travail de fond survit à la fin de son tour : une conversation au repos peut en
    // porter, et son process est mort avec le daemon comme les autres. Elle n'a pas été
    // interrompue en plein tour pour autant, donc pas d'erreur ni de changement de
    // statut, seulement la clôture de ce qui ne tourne plus.
    for (const [conversationId, hadLoops] of detached) {
      this.closeDetachedWork(conversationId, hadLoops)
    }

    // Ces conversations peuvent déjà être idle : leurs formulaires ont pourtant
    // perdu le runner qui savait transmettre la réponse.
    for (const conversationId of this.log.openAsyncQuestionConversationIds()) {
      if (!reclaimable.includes(conversationId)) this.expireOpenPrompts(conversationId)
    }

    this.db
      .update(permissionRequests)
      .set({ status: 'expired', decidedAt: Date.now() })
      .where(and(eq(permissionRequests.status, 'pending'), spared(permissionRequests.conversationId)))
      .run()

    // Le pendant en base de la clôture écrite plus haut : la sidebar lit cette ligne,
    // la page lit le journal, et les deux doivent dire la même chose.
    this.db
      .update(conversations)
      .set({ backgroundCount: 0, loopCount: 0 })
      .where(and(or(gt(conversations.backgroundCount, 0), gt(conversations.loopCount, 0)), spared(conversations.id)))
      .run()

    // Les jetons MCP des CLI morts avec le serveur précédent ; ceux des runners qui lui
    // ont survécu restent valables.
    this.mcpTokens.purgeExcept(reclaimable)
    for (const conversationId of reclaimable) {
      // La file vivait dans la mémoire du serveur précédent : ses messages ne partiront pas.
      this.expireQueuedMessages(conversationId)
      this.reclaiming.add(conversationId)
    }
    if (reclaimable.length > 0) {
      setTimeout(() => this.abandonReclaims(), this.reclaimGraceMs).unref()
    }

    return [...stale, ...awaiting].map((row) => row.id)
  }

  /**
   * Après `recoverInterrupted`, avant que le serveur n'écoute : les conteneurs des
   * conversations qu'un hôte de runner porte peut-être encore, retrouvés et préparés,
   * pour que leur reprise au `hello` de l'hôte trouve son fournisseur (#653). Une session
   * confinée n'a rien à retrouver : le conteneur à elle est supprimé avec le serveur qui
   * l'a créé. Un conteneur qui ne repart pas laisse sa conversation être relâchée.
   */
  async prepareReclaimed(): Promise<void> {
    await Promise.all(
      [...this.reclaiming].map(async (conversationId) => {
        try {
          const conversation = this.loadConversation(conversationId)
          const environment = environmentOf(conversation)
          if (isConfined(environment) || !this.environments.needsPreparation(environment, conversation.projectId)) return
          // Une reprise après redémarrage, pas un démarrage : rien dans le fil.
          await this.prepareEnvironment(conversation, new StartupSteps(() => undefined))
        } catch (err) {
          serverLog().warn({ err, conversationId }, 'sessions : environnement d’un runner à reprendre introuvable')
        }
      }),
    )
  }

  /** Le délai laissé aux hôtes de runner pour revenir après un redémarrage (#640). */
  reclaimGraceMs = 60_000

  /** Les conversations qu'un hôte de runner peut encore réclamer : voir `recoverInterrupted`. */
  private readonly reclaiming = new Set<string>()

  /**
   * Une conversation que le serveur précédent a laissée en cours, sans runner pour la
   * finir : l'erreur dite au journal, ses demandes closes, son statut `interrupted`.
   */
  private interruptRecovered(conversationId: string, hadLoops: boolean): void {
    this.log.append(conversationId, {
      type: 'error',
      code: 'daemon_restarted',
      // Le web traduit d'après le code ; le message anglais sert aux lecteurs du journal
      // qui n'ont pas le catalogue (MCP, recherche).
      message: 'The daemon restarted during this conversation. The agent was interrupted.',
      recoverable: true,
    })
    this.expireOpenPrompts(conversationId)
    this.expireQueuedMessages(conversationId)
    this.closeDetachedWork(conversationId, hadLoops)
    this.log.append(conversationId, { type: 'session.ended', reason: 'interrupted' })
    this.db
      .update(conversations)
      .set({ status: 'interrupted' })
      .where(eq(conversations.id, conversationId))
      .run()
  }

  /** Le délai de grâce est passé : ce qu'aucun hôte n'a réclamé est mort avec lui. */
  private abandonReclaims(): void {
    for (const conversationId of [...this.reclaiming]) {
      this.reclaiming.delete(conversationId)
      this.runnerHosts?.forgetAssignment(conversationId)
      this.mcpTokens.revoke(conversationId)
      const row = this.db
        .select({ status: conversations.status, loops: conversations.loopCount, background: conversations.backgroundCount })
        .from(conversations)
        .where(eq(conversations.id, conversationId))
        .get()
      if (!row) continue
      if (row.status === 'running' || row.status === 'awaiting_input') {
        this.interruptRecovered(conversationId, row.loops > 0)
      } else {
        if (row.loops > 0 || row.background > 0) this.closeDetachedWork(conversationId, row.loops > 0)
        this.expireOpenPrompts(conversationId)
      }
      this.db
        .update(permissionRequests)
        .set({ status: 'expired', decidedAt: Date.now() })
        .where(and(eq(permissionRequests.status, 'pending'), eq(permissionRequests.conversationId, conversationId)))
        .run()
      this.db
        .update(conversations)
        .set({ backgroundCount: 0, loopCount: 0 })
        .where(eq(conversations.id, conversationId))
        .run()
      this.broadcastStatus(conversationId, row.status === 'running' || row.status === 'awaiting_input' ? 'interrupted' : row.status, false)
    }
  }

  /**
   * Un hôte de runner revenu porte encore le runner de cette conversation : le serveur
   * le reprend, sans le relancer (#640). Faux si la conversation n'attendait pas de
   * reprise, ou ne se reconstruit plus (projet déplacé, dossier disparu) : l'hôte
   * arrêtera alors le runner.
   */
  private reclaimRunner(
    conversationId: string,
    build: (ctx: RunnerContext, steersImagesByPath: boolean) => AgentRunner,
    hostKey?: string,
  ): boolean {
    if (!this.reclaiming.has(conversationId)) return false
    let conversation: ConversationRow
    let context: RunnerContext
    try {
      conversation = this.loadConversation(conversationId)
      // L'hôte d'une session confinée garde ses dossiers privés sous sa clé (#732).
      context = this.buildContext(conversation, hostKey)
    } catch (err) {
      serverLog().warn({ err, conversationId }, 'sessions : reprise d’un runner impossible')
      return false
    }
    this.reclaiming.delete(conversationId)
    const adapter = this.registry.adapter(conversation.agent)
    const runner = build(context, adapter.steersImagesByPath ?? false)
    const managed: ManagedRunner = {
      runner,
      environment: context.environment,
      lastActivity: Date.now(),
      status: conversation.status,
      persistedStatus: conversation.status,
      idleTimer: null,
      background: conversation.backgroundCount,
      loops: conversation.loopCount,
      pendingRestart: null,
    }
    this.runners.set(conversationId, managed)
    this.armIdleTimer(conversationId, managed)
    this.broadcastStatus(conversationId, conversation.status, true)
    return true
  }

  /**
   * Clôt dans le journal les demandes restées sans réponse.
   *
   * Le fold de rendu ne connaît que le journal : sans ces événements, une permission
   * ou une question posée avant l'arrêt resterait affichée comme en attente, avec des
   * boutons qui ne répondent plus à personne.
   */
  private expireOpenPrompts(conversationId: string): void {
    for (const { kind, requestId } of this.log.openPrompts(conversationId)) {
      if (kind === 'permission') {
        this.log.append(conversationId, {
          type: 'permission.resolved',
          requestId,
          decision: 'expired',
          scope: 'once',
          decidedBy: null,
        })
      } else if (kind === 'elicitation') {
        this.log.append(conversationId, {
          type: 'elicitation.resolved',
          requestId,
          status: 'expired',
          content: {},
          decidedBy: null,
        })
      } else if (kind === 'question') {
        this.log.append(conversationId, {
          type: 'question.resolved',
          requestId,
          status: 'expired',
          answers: {},
          decidedBy: null,
        })
      } else {
        this.log.append(conversationId, {
          type: 'plan.review_resolved',
          requestId,
          decision: 'expired',
          followUpMode: null,
          decidedBy: null,
        })
      }
    }
  }

  private loadConversation(conversationId: string): ConversationRow {
    const row = this.db
      .select()
      .from(conversations)
      .where(eq(conversations.id, conversationId))
      .get()
    if (!row) throw notFound('conversation_not_found', 'Conversation not found.')
    return row
  }

  /** Répertoire de travail d'une conversation, worktree compris. */
  workingDirectory(conversationId: string): string {
    return this.resolveCwd(this.loadConversation(conversationId))
  }

  /**
   * Répertoire de travail : le worktree s'il y en a un, sinon la racine du projet.
   *
   * Un fil libre n'a ni l'un ni l'autre, et pourtant un CLI se lance toujours quelque
   * part : il reçoit un dossier vide à lui, sous `<data>/threads/<id>`. Le lancer dans
   * le home donnerait la machine entière à lire à un agent dont l'interface annonce
   * justement qu'il n'a pas de dossier.
   */
  private resolveCwd(conversation: ConversationRow): string {
    return agentCwd(this.db, this.config, conversation)
  }

  private setStatus(conversationId: string, status: ConversationStatus): void {
    const managed = this.runners.get(conversationId)
    if (managed) managed.status = status
    // Un tour coupé sans `turn.completed` (erreur, interruption) éteint aussi sa ligne.
    if (status !== 'running' && status !== 'awaiting_input') this.liveActivity.clear(conversationId)

    // Codex répète `running` à chaque `thread/status/changed` : la ligne le dit déjà,
    // seul ce process l'écrit tant que le runner vit. La diffusion, elle, part quand
    // même : elle porte `journalBytes`, que le mode détaillé de la sidebar affiche, et le
    // client écarte de lui-même une poussée dont rien n'a bougé.
    if (managed?.persistedStatus !== status) {
      this.db.update(conversations).set({ status }).where(eq(conversations.id, conversationId)).run()
      if (managed) managed.persistedStatus = status
    }
    this.broadcastStatus(conversationId, status, this.isWarm(conversationId))

    // Le tour vient de se terminer : c'est le seul moment où un message en attente
    // peut partir sans se mêler au contexte du tour précédent, et le seul où un
    // redémarrage promis peut avoir lieu sans rien couper.
    if (status === 'idle') void this.settleIdle(conversationId)

    // Un tour commence : le Storybook du DS lié doit être là quand l'agent le
    // consultera. Démarré au tour et non à l'ouverture de la page, pour qu'un projet
    // seulement regardé ne fasse rien tourner.
    if (status === 'running' && this.storybooks) {
      const projectId = this.db
        .select({ projectId: conversations.projectId })
        .from(conversations)
        .where(eq(conversations.id, conversationId))
        .get()?.projectId
      const designSystem = this.designSystemOf(projectId ?? null)
      if (designSystem) this.storybooks.ensure(designSystem)
    }

    // Un runner en erreur est mort pour de bon : le garder en mémoire renverrait
    // les messages suivants vers un process hors d'état. L'arrêter libère la place,
    // et le prochain message repartira en reprise sur une session neuve.
    if (status === 'error') void this.stopRunner(conversationId)
  }

  /**
   * Diffuse un statut. `warm` est passé plutôt que relu : l'arrêt d'un runner annonce
   * une session froide alors que la table le donne encore chaud.
   */
  private broadcastStatus(
    conversationId: string,
    status: ConversationStatus,
    warm: boolean,
  ): void {
    // `lastNotableSeq` et les métriques sont relus en base à chaque diffusion : le
    // journal est écrit avant le changement de statut, donc les valeurs sont fraîches,
    // et une transition de statut se compte en quelques-unes par tour. Aucun compteur
    // en mémoire à tenir en plus. Les fragments de flux en tampon sont écrits d'abord :
    // ils passent sur le fil avant ce statut, et `journalBytes` les compte.
    this.log.flush(conversationId)
    const row = this.db
      .select({
        lastNotableSeq: conversations.lastNotableSeq,
        turnCount: conversations.turnCount,
        journalBytes: conversations.journalBytes,
        contextUsedTokens: conversations.contextUsedTokens,
        contextMaxTokens: conversations.contextMaxTokens,
        model: conversations.model,
      })
      .from(conversations)
      .where(eq(conversations.id, conversationId))
      .get()

    const update: StatusBroadcast = {
      conversationId,
      status,
      warm,
      background: warm ? this.backgroundCount(conversationId) : 0,
      loops: warm ? this.loopCount(conversationId) : 0,
      appliedConfig: warm ? this.appliedConfig(conversationId) : null,
      lastNotableSeq: row?.lastNotableSeq ?? 0,
      metrics: conversationMetrics(
        row ?? {
          turnCount: 0,
          journalBytes: 0,
          contextUsedTokens: null,
          contextMaxTokens: null,
          model: null,
        },
      ),
    }
    this.statusBus.emit('status', update)
  }

  /**
   * Enregistre le travail détaché qui continue pour une conversation.
   *
   * Trois écritures d'un seul geste : la mémoire, que le flux de statuts lit ; la ligne
   * de conversation, seule visible depuis un autre process ; la diffusion, qui prévient
   * les clients. Les séparer, c'est laisser une des trois se désynchroniser des deux
   * autres, ce qui était déjà le cas avant que la base en fasse partie.
   *
   * Sans runner en mémoire, il n'y a rien à enregistrer : l'événement vient d'un process
   * qui n'existe plus, et la remise à zéro du démontage a déjà eu lieu.
   */
  private setActivity(
    conversationId: string,
    patch: { background?: number; loops?: number },
  ): void {
    const managed = this.runners.get(conversationId)
    if (!managed) return

    if (patch.background !== undefined) managed.background = patch.background
    if (patch.loops !== undefined) managed.loops = patch.loops

    this.db
      .update(conversations)
      .set({ backgroundCount: managed.background, loopCount: managed.loops })
      .where(eq(conversations.id, conversationId))
      .run()

    this.broadcastStatus(conversationId, managed.status, true)
  }

  /**
   * Efface le travail détaché d'une conversation dont le process s'en va.
   *
   * Appelée au démontage d'un runner : les travaux de fond et les boucles appartiennent
   * au process CLI, donc ils n'existent plus. Sans elle, la ligne garderait un compte
   * non nul indéfiniment et la conversation passerait pour active à jamais.
   */
  private clearActivity(conversationId: string): void {
    this.liveActivity.clear(conversationId)
    this.db
      .update(conversations)
      .set({ backgroundCount: 0, loopCount: 0 })
      .where(eq(conversations.id, conversationId))
      .run()
  }

  /**
   * Clôt au journal le travail détaché d'une conversation dont le process s'en va.
   *
   * Le pendant de `clearActivity` pour le fil : la remise à zéro de la ligne suffit à la
   * sidebar, qui lit la base, mais pas à la page, qui ne connaît que le journal
   * (invariant I2). Sans cette clôture, la dernière liste publiée par le CLI reste le
   * dernier mot : un serveur de dev lancé en fond s'affichait vivant indéfiniment alors
   * qu'il était mort avec le process qui le portait.
   *
   * Écrite ici plutôt que laissée à `session.ended`, que la boucle de lecture n'émet
   * qu'en réagissant à l'abort, plus tard et sans que personne ne l'attende : un arrêt
   * du daemon peut couper avant.
   *
   * Chaque travail est clos nommément, et non effacé par une liste vide silencieuse. Un
   * shell peut avoir survécu au CLI (kill dur du seul daemon, sans le groupe de
   * contrôle), et le fil doit alors dire qu'il a été arrêté avec la session plutôt que
   * de laisser croire à une fin normale.
   */
  private closeDetachedWork(conversationId: string, hadLoops: boolean): void {
    const live = this.log.openBackgroundTasks(conversationId)
    for (const task of live) {
      this.log.append(conversationId, {
        type: 'task.completed',
        taskId: task.id,
        status: 'stopped',
        summary: "Arrêté avec la session : le process CLI qui le portait s'est terminé.",
        durationMs: null,
        ambient: false,
      })
    }
    if (live.length > 0) this.log.append(conversationId, { type: 'background.updated', tasks: [] })
    // Les boucles meurent avec le process comme le reste, et le CLI ne les inventorie
    // qu'à la demande : rien d'autre ne viendrait éteindre la dernière liste connue.
    if (hadLoops) this.log.append(conversationId, { type: 'loops.updated', loops: [] })
  }

  /** Combien de travaux de fond tournent pour cette conversation, à l'instant. */
  backgroundCount(conversationId: string): number {
    return this.runners.get(conversationId)?.background ?? 0
  }

  /** Combien de boucles sont armées pour cette conversation, à l'instant. */
  loopCount(conversationId: string): number {
    return this.runners.get(conversationId)?.loops ?? 0
  }

  /**
   * La configuration sous laquelle le CLI tourne, `null` si aucun ne tourne.
   *
   * Elle diverge de celle enregistrée entre le moment où un réglage inapplicable à chaud
   * est demandé et le redémarrage qui le prend en compte, en fin de tour.
   */
  appliedConfig(conversationId: string): AgentConfig | null {
    return this.runners.get(conversationId)?.runner.appliedConfig ?? null
  }

  /**
   * Forke une conversation à un point du fil.
   *
   * `throughSeq` est le dernier événement conservé : la branche reprend l'historique
   * jusque-là, et l'agent est ramené au même point côté CLI. Les deux doivent
   * correspondre, sinon le fil afficherait une chose et l'agent se souviendrait d'une
   * autre (invariant I2).
   *
   * Retourne l'identifiant natif de la session branchée, à écrire dans la nouvelle
   * conversation. La copie du journal, elle, appartient à l'appelant : c'est lui qui
   * crée la ligne de conversation.
   */
  async forkSession(conversationId: string, throughSeq: number): Promise<string> {
    const conversation = this.loadConversation(conversationId)
    if (!conversation.agentSessionId) {
      throw new HttpError(
        400,
        'no_agent_session',
        'This conversation never started a session: there is nothing to fork.',
      )
    }

    // Le point de coupe est propre à chaque CLI (entrée de transcript, tours à
    // retirer...) : l'adaptateur le calcule depuis le journal et le consomme lui-même.
    const adapter = this.registry.adapter(conversation.agent)
    // Un dossier de projet disparu refuse comme à l'envoi ; le worktree disparu, la route
    // l'a déjà refusé.
    const cwd = this.refuseMissingCwd(conversation)
    // Lue une fois pour le compte et la portée : une bascule entre les deux lectures ferait
    // refuser un compte à clé d'API comme un compte ChatGPT.
    const masking = this.maskingOf(conversation)
    const accountEnv = this.accountEnv(conversation, parseAgentConfig(conversation.config), masking)
    const startup = this.startupSteps(conversation.id)
    await this.prepareEnvironment(conversation, startup)
    // Confinée, la session forke dans un bac à sable à elle, le temps du fork : le CLI ne
    // voit que son dossier et le home de son compte.
    const cli = this.sessionCli(
      conversation,
      this.confinedScope(conversation, { cwd, accountEnv, masking, workTrees: [], memoryDir: null, skillRoots: [], prototypesDir: null }),
    )
    try {
      // Le temps d'un fork, sans commande de préparation : rien de ce qu'elle installe ne sert ici.
      await this.openEnvironment(conversation, cli.environment, startup, { prepare: false })
      startup.ready()
      const binary = this.requireCli(conversation, cli.environment)
      return await adapter.fork(
        {
          agentSessionId: conversation.agentSessionId,
          cwd,
          accountEnv: accountEnvInside(accountEnv, cli.environment),
          cli: { environment: cli.environment, executable: async () => binary },
          transcripts: claudeTranscripts(this.config.paths, conversation),
        },
        adapter.forkCut(this.log, conversationId, throughSeq),
      )
    } finally {
      await cli.environment.close()
    }
  }

  setNotifier(notifier: ConversationNotifier): void {
    this.notifier = notifier
  }

  /**
   * Les Storybook des design systems liés. Posé après coup, comme le notificateur : le
   * superviseur demande à ce gestionnaire si un DS sert encore, et l'inverse.
   */
  setStorybooks(storybooks: StorybookSupervisor): void {
    this.storybooks = storybooks
  }

  /**
   * Les hôtes de runner (ADR 0006) : ceux des pods dans un cluster (#652), et celui de la
   * machine quand `runners.host` est vrai, où tournent alors ses sessions non confinées.
   * Null : tous les runners restent ici.
   */
  private runnerHosts: RunnerHosts | null = null

  /** La route où les hôtes de runner se connectent, s'il y en a. */
  registerRunnerHosts(app: FastifyInstance): void {
    this.runnerHosts?.register(app)
  }

  /** Avant `recoverInterrupted`, qui leur laisse réclamer leurs conversations. */
  setRunnerHosts(hosts: RunnerHosts): void {
    this.runnerHosts = hosts
    hosts.reclaim = (conversationId, build, hostKey) => this.reclaimRunner(conversationId, build, hostKey)
    this.environments.pods?.useRunnerHosts(hosts)
  }

  /**
   * Le runner d'une conversation, dans un hôte de runner quand elle peut y tourner : celui
   * qui porte déjà les processus de son environnement (un conteneur, un pod), celui d'une
   * session confinée sur la machine (#732), sinon celui de la machine pour une session non
   * confinée, si la configuration le demande.
   */
  private async createRunner(conversation: ConversationRow, context: RunnerContext): Promise<AgentRunner> {
    const adapter = this.registry.adapter(conversation.agent)
    const key =
      context.environment.runnerHost ??
      (this.config.runners.host && context.environment === hostEnvironment ? 'machine' : null)
    if (this.runnerHosts && key) {
      return this.runnerHosts.createRunner(key, context, adapter.steersImagesByPath ?? false)
    }
    return adapter.createRunner(context)
  }

  /** Le design system du projet de la conversation, s'il en a un. */
  private designSystemOf(projectId: string | null): string | null {
    if (projectId === null) return null
    return (
      this.db
        .select({ path: projects.designSystemPath })
        .from(projects)
        .where(eq(projects.id, projectId))
        .get()?.path ?? null
    )
  }

  /** Vrai si une session travaille en ce moment dans un projet lié à ce DS. */
  designSystemInUse(path: string): boolean {
    for (const [conversationId, managed] of this.runners) {
      if (managed.status !== 'running') continue
      const projectId = this.db
        .select({ projectId: conversations.projectId })
        .from(conversations)
        .where(eq(conversations.id, conversationId))
        .get()?.projectId
      if (projectId && this.designSystemOf(projectId) === path) return true
    }
    return false
  }

  /**
   * Notifie le propriétaire de ce qu'un CLI attend ou a fini.
   *
   * Ce qui part, et où, ne se décide pas ici : l'aiguillage connaît les onglets visibles
   * par le socket, et ne dérange pas qui a déjà la conversation sous les yeux.
   *
   * Rien de ce qui se passe ici ne doit interrompre un agent (invariant I1), d'où
   * l'absence de propagation d'erreur.
   */
  private async notifyIfAway(conversationId: string, event: SoleraEvent): Promise<void> {
    const notifier = this.notifier
    const title = NOTIFIABLE[event.type]
    if (!notifier || !title) return

    try {
      const conversation = this.db
        .select({
          userId: conversations.userId,
          title: conversations.title,
          projectId: conversations.projectId,
          scheduleId: conversations.scheduleId,
        })
        .from(conversations)
        .where(eq(conversations.id, conversationId))
        .get()
      if (!conversation) return
      // Un tir planifié qui finit n'a rien à annoncer : une tâche horaire sonnerait
      // vingt-quatre fois par jour. Ses demandes de décision, elles, passent toujours,
      // puisque le tir reste suspendu tant que personne n'y répond.
      if (conversation.scheduleId && event.type === 'turn.completed') return
      const request = REQUEST_KINDS[event.type]

      // Visible sur la conversation : rien. Visible ailleurs : un toast pour une demande,
      // rien pour une fin de tour, que la sidebar montre déjà. Absent : notification.
      await notifier.dispatch(conversation.userId, {
        kind: request ? 'cliRequest' : 'turnCompleted',
        conversationId,
        push: {
          title,
          body: conversation.title,
          // Un fil libre vit à la racine : `/p/null/c/…` se chargerait et ne trouverait rien.
          url: conversation.projectId
            ? `/p/${conversation.projectId}/c/${conversationId}`
            : `/c/${conversationId}`,
          // Une conversation ne garde qu'une notification affichée : empiler « l'agent a
          // terminé » cinq fois ne dit rien de plus que la dernière.
          tag: conversationId,
          kind: request ?? 'turnCompleted',
        },
        toast: request
          ? {
              kind: 'cliRequest',
              request,
              conversationId,
              projectId: conversation.projectId,
              conversationTitle: conversation.title,
              detail: requestDetail(event),
            }
          : undefined,
      })
    } catch (err) {
      // Une notification perdue n'est pas un incident de conversation, mais l'avaler
      // en silence rendrait tout diagnostic impossible.
      process.stderr.write(
        `[push] notification non emise pour ${conversationId} : ${
          errorMessage(err)
        }\n`,
      )
    }
  }

  /** Vrai si un process CLI tourne encore pour cette conversation. */
  isWarm(conversationId: string): boolean {
    return this.runners.has(conversationId)
  }

  /** Conversations dont un process CLI tourne, pour l'instantané d'un socket qui arrive. */
  warmConversationIds(): string[] {
    return [...this.runners.keys()]
  }

  /**
   * Les sessions dont le CLI tourne, avec l'environnement qui le fait tourner : Services
   * les range sous leur dev container ou leur bac à sable.
   */
  liveEnvironments(): { conversationId: string; environment: EnvironmentProvider }[] {
    return [...this.runners].map(([conversationId, managed]) => ({ conversationId, environment: managed.environment }))
  }

  /**
   * Ce que les métriques comptent des runners vivants (#419) : leur statut, leur
   * environnement, le pod où ils tournent dans le cluster. Les hôtes de runner, quand il
   * y en a, avec ce qu'ils portent.
   */
  metricsSnapshot(): {
    runners: { status: ConversationStatus; environment: ExecutionEnvironment; pod: string | null }[]
    hosts: RunnerHostSnapshot[]
  } {
    return {
      runners: [...this.runners.values()].map((managed) => ({
        status: managed.status,
        environment: managed.environment.environment,
        // Le pod du projet, ou celui d'une session confinée (#408) : les deux se mesurent.
        pod:
          managed.environment instanceof PodEnvironment || managed.environment instanceof EphemeralPod
            ? managed.environment.podName
            : null,
      })),
      hosts: this.runnerHosts?.snapshot() ?? [],
    }
  }

  /**
   * L'environnement du CLI d'une session qui tourne : c'est lui qui dit comment elle voit
   * un chemin de l'hôte, et le daemon en a besoin pour lui répondre (#153).
   */
  runnerEnvironment(conversationId: string): EnvironmentProvider | undefined {
    return this.runners.get(conversationId)?.environment
  }

  /** Les messages de l'utilisateur qui attendent leur tour : le retrait d'un arbre les attend (#316). */
  queuedCount(conversationId: string): number {
    return this.queues.get(conversationId)?.length ?? 0
  }

  /**
   * Vrai si la session travaille : un tour, une sollicitation ouverte, un travail de
   * fond ou une boucle. Le délai d'inactivité l'épargne (`reapIfIdle`), et l'app de
   * bureau demande avant de quitter (`activity`).
   */
  private isWorking(conversationId: string, managed: ManagedRunner): boolean {
    return this.isBusy(conversationId) || managed.background > 0 || managed.loops > 0
  }

  /** Vrai si un message envoyé maintenant n'atteindrait pas le CLI immédiatement. */
  private isBusy(conversationId: string): boolean {
    const status = this.runners.get(conversationId)?.status
    return status === 'running' || status === 'awaiting_input'
  }

  /**
   * Ce qui se joue au retour au repos : d'abord le redémarrage qu'un réglage attendait,
   * ensuite seulement la file.
   *
   * Le redémarrage repasse par `setStatus('idle')`, qui rappelle cette méthode ; le
   * drapeau est effacé avant, donc le second passage tombe directement sur la file, et
   * le message en attente part vers un runner déjà reconfiguré.
   */
  private async settleIdle(conversationId: string): Promise<void> {
    const managed = this.runners.get(conversationId)
    if (managed?.pendingRestart) {
      const reason = managed.pendingRestart
      managed.pendingRestart = null
      await this.restartForConfig(conversationId, reason)
      return
    }

    await this.flushQueue(conversationId)
  }

  /**
   * Envoie le premier message en attente, s'il y en a un.
   *
   * Un seul à la fois : `runner.send` repasse le statut à `running`, donc le suivant
   * repartira au `turn.completed` d'après. Les envoyer tous d'un coup les fusionnerait
   * dans un même tour, ce que la file existe justement pour éviter.
   */
  private async flushQueue(conversationId: string): Promise<void> {
    // Un tour a pu redémarrer entre l'annonce du statut et ce flush : le message
    // reste alors en file, il repartira à la prochaine transition vers `idle`.
    if (this.isBusy(conversationId)) return
    if (!this.queues.has(conversationId)) return
    // Un worktree disparu garde ses messages en file : le bandeau du fil propose de
    // rattacher la conversation à la racine, et ils partiront à ce moment-là. Dans
    // l'essai : `flushQueue` part en `void`, et une conversation supprimée avec un
    // message en file ne doit pas devenir un rejet que personne n'écoute.
    try {
      if (this.worktreeGone(conversationId)) {
        // Recréé, l'arbre laisse partir la file ; sinon elle attend le bandeau.
        await this.reviveIfGone(this.loadConversation(conversationId))
        if (this.worktreeGone(conversationId)) return
      }
    } catch (err) {
      serverLog().warn({ err, conversationId }, 'sessions : file abandonnée')
      this.queues.delete(conversationId)
      return
    }

    const queue = this.queues.get(conversationId)
    const next = queue?.shift()
    if (!queue || !next) return
    if (queue.length === 0) this.queues.delete(conversationId)

    this.log.append(conversationId, {
      type: 'message.dequeued',
      queueId: next.queueId,
      reason: 'sent',
    })

    try {
      await this.deliver(conversationId, next.text, next.attachments, next.mentions, next.skills)
    } catch (err) {
      this.log.append(conversationId, {
        type: 'error',
        code: 'queued_message_failed',
        message: `The queued message could not be sent: ${describeHttpError(err)}`,
        recoverable: true,
      })
    }
  }

  /**
   * Sort un message de la file pour l'injecter dans le tour en cours.
   *
   * Le message est retiré avant l'appel au CLI et remis à sa place si celui-ci refuse :
   * un `steer` est asynchrone, et le laisser en file le temps de l'aller-retour
   * l'exposerait à partir une seconde fois par `flushQueue`. Un refus le laisse donc
   * là où il était, à attendre la fin du tour comme avant le clic.
   */
  async steerQueued(
    conversationId: string,
    queueId: string,
  ): Promise<'steered' | 'gone' | 'unavailable'> {
    const queue = this.queues.get(conversationId)
    const entry = queue?.find((item) => item.queueId === queueId)
    if (!queue || !entry) return 'gone'

    const managed = this.runners.get(conversationId)
    if (!managed) return 'unavailable'

    // Refusé avant de sortir le message de la file : il y attend le rattachement.
    const conversation = this.loadConversation(conversationId)
    const cwd = this.refuseMissingCwd(conversation)

    const index = queue.indexOf(entry)
    queue.splice(index, 1)
    if (queue.length === 0) this.queues.delete(conversationId)

    const resolved = this.resolveMentions(cwd, entry.mentions)

    let steered = false
    try {
      steered = await managed.runner.steer(
        entry.text,
        await this.steerAttachments(conversationId, managed.runner, entry.attachments),
        resolved,
        entry.skills,
      )
    } finally {
      if (!steered) {
        const restored = this.queues.get(conversationId) ?? []
        restored.splice(index, 0, entry)
        this.queues.set(conversationId, restored)
      }
    }
    if (!steered) return 'unavailable'

    this.log.append(conversationId, { type: 'message.dequeued', queueId, reason: 'steered' })
    this.touch(conversationId)
    return 'steered'
  }

  /** Retire un message de la file avant qu'il ne parte. */
  cancelQueued(conversationId: string, queueId: string): boolean {
    const queue = this.queues.get(conversationId)
    const index = queue?.findIndex((entry) => entry.queueId === queueId) ?? -1
    if (!queue || index === -1) return false

    queue.splice(index, 1)
    if (queue.length === 0) this.queues.delete(conversationId)

    this.log.append(conversationId, {
      type: 'message.dequeued',
      queueId,
      reason: 'cancelled',
    })
    return true
  }

  /**
   * Clôt les messages restés en file à l'arrêt du daemon.
   *
   * La file est en mémoire, donc ils sont perdus ; sans cet événement, le fil rejoué
   * les afficherait indéfiniment comme en attente d'un envoi qui n'aura jamais lieu.
   */
  private expireQueuedMessages(conversationId: string): void {
    for (const queueId of this.log.openQueuedMessages(conversationId)) {
      this.log.append(conversationId, { type: 'message.dequeued', queueId, reason: 'expired' })
    }
  }

  /**
   * Le compte qui porte une session Claude : un compte de Solera tel que `accountEnv` le
   * retiendra, ou la connexion du terminal (`id: null`) quand il n'y en a pas ou qu'il a
   * disparu. Rien pour les autres agents, qui ne refusent pas de la même façon.
   */
  private accountInUse(
    conversation: ConversationRow,
    config: AgentConfig,
  ): { id: string | null; label: string | null } | null {
    if (config.agent !== 'claude') return null
    const found = config.account ? this.claudeAccounts.find(conversation.userId, config.account) : undefined
    return found ? { id: found.id, label: found.label } : { id: null, label: null }
  }

  /**
   * Le jeton du compte Claude que la conversation désigne, dans la variable que le CLI
   * fait passer devant sa connexion enregistrée (sondé sur 2.1.296). Rien pour la
   * connexion du CLI, ni pour un autre agent.
   *
   * Un compte introuvable, supprimé depuis ou désigné par le préréglage d'un projet
   * partagé alors qu'il appartient à un autre utilisateur, ne bloque pas le lancement :
   * la session part sur la connexion du CLI (Claude) ou sur le premier compte connecté
   * (Codex, Grok, qui refusent sans compte connecté), et le fil le dit, parce que c'est
   * un autre abonnement qui va payer le tour.
   */
  private accountEnv(conversation: ConversationRow, config: AgentConfig, masking = this.maskingOf(conversation)): Record<string, string> {
    if (config.agent === 'opencode') return {}
    const missing = (code: string, message: string) => {
      this.log.append(conversation.id, { type: 'error', code, message, recoverable: true })
      return {}
    }
    if (config.agent === 'claude') {
      if (!config.account) return {}
      const resolved = this.claudeAccounts.resolveToken(conversation.userId, config.account)
      if (!resolved) {
        return missing(
          'claude_account_missing',
          "Le compte Claude choisi pour cette session n'existe plus : elle repart sur la connexion du CLI.",
        )
      }
      // Les deux passent devant la connexion enregistrée du CLI ; en mode non
      // interactif, la clé API est prise sans qu'on le demande (sondé sur 2.1.296).
      return resolved.kind === 'apiKey'
        ? { ANTHROPIC_API_KEY: resolved.token }
        : { CLAUDE_CODE_OAUTH_TOKEN: resolved.token }
    }
    // Codex et Grok : le home du compte, sans lien vers celui de l'utilisateur. Un compte
    // jamais connecté vaut un compte absent : sans `auth.json`, le CLI refuserait le tour.
    // L'un comme l'autre se replie sur le premier compte connecté, comme `accountLayer`,
    // plutôt que sur la connexion du CLI, qui n'a pas le fil.
    //
    // Jamais sur la connexion du CLI (#147) : une session Codex ou Grok ne tourne que
    // dans un home de Solera, et c'est ce qui permet de ne jamais monter celui de
    // l'utilisateur dans un environnement confiné. La connexion du CLI encore désignée
    // (`null`, un choix d'avant) part donc sans avis sur le premier compte connecté ; sans
    // aucun compte connecté, `refuseWithoutAccount` a refusé le lancement plus tôt.
    const side =
      config.agent === 'codex'
        ? { ...this.codexAccounts, variable: 'CODEX_HOME', keyVariable: CODEX_API_KEY_VARIABLE, name: 'Codex', code: 'codex_account_missing' }
        : { ...this.grokAccounts, variable: 'GROK_HOME', keyVariable: GROK_API_KEY_VARIABLE, name: 'Grok', code: 'grok_account_missing' }
    const { chosen, account } = this.soleraAccount(conversation.userId, config.agent, config.account)
    if (!account) throw accountRequired(config.agent)
    if (config.account && account !== chosen) {
      const reason = chosen
        ? `Le compte ${side.name} choisi pour cette session n'est pas connecté`
        : `Le compte ${side.name} choisi pour cette session n'existe plus`
      missing(side.code, `${reason} : la session part sur le compte « ${account.label} ».`)
    }
    // Confinée, jeton masqué (#678, #679) : le home masqué du compte, et sa clé par la
    // variable que le masquage remplace par la sentinelle. Un compte ChatGPT ou grok.com
    // part sur son home, et la portée confinée le refuse : son jeton se rafraîchit.
    const masked = masking && isConfined(environmentOf(conversation))
    const apiKey = masked ? side.homes.apiKey(account.id) : null
    if (apiKey) {
      const { home } = side.homes.ensureMasked(account.id)
      this.bringConversation(conversation, home)
      return { [side.variable]: home, [side.keyVariable]: apiKey }
    }
    const home = side.homes.ensure(account.id)
    this.bringConversation(conversation, home)
    return { [side.variable]: home }
  }

  /**
   * La bascule du masquage pour le CLI de la session (D12), relue à chaque lancement comme
   * le compte : basculer vaut pour la relance suivante. Ne vaut que confinée.
   */
  private maskingOf(conversation: ConversationRow): boolean {
    return readCredentialMasking(this.db)[conversation.agent]
  }

  /** Le home du compte Codex ou Grok sur lequel la session partira, sur l'hôte ; rien pour un autre agent. */
  private accountHomeOf(conversation: ConversationRow, config: AgentConfig): string | undefined {
    if (config.agent !== 'codex' && config.agent !== 'grok') return undefined
    const account = this.soleraAccount(conversation.userId, config.agent, config.account).account
    if (!account) return undefined
    return (config.agent === 'codex' ? this.codexAccounts : this.grokAccounts).homes.path(account.id)
  }

  /**
   * Le compte Codex ou Grok sur lequel une session part : celui que la conversation
   * désigne s'il est connecté, sinon le premier compte connecté de l'utilisateur.
   */
  private soleraAccount(userId: string, agent: 'codex' | 'grok', designated: string | null) {
    const { store } = agent === 'codex' ? this.codexAccounts : this.grokAccounts
    const chosen = designated ? store.find(userId, designated) : undefined
    const account =
      chosen?.status === 'ready' ? chosen : store.list(userId).find((other) => other.status === 'ready')
    return { chosen, account }
  }

  /**
   * Amène dans `home` la session native de la conversation, depuis le home qui en a la
   * dernière version : un autre compte de l'utilisateur, ceux qu'il a supprimés, ou la
   * connexion du CLI pour un fil né dessus avant #147. Sans dossier partagé, c'est ce qui
   * permet de changer de compte en cours de conversation,
   * ou de forker sur un autre compte. Les comptes d'un autre utilisateur ne sont jamais
   * lus. Un échec n'empêche pas le lancement : la reprise le dira.
   */
  private bringConversation(conversation: ConversationRow, home: string): void {
    const sessionId = conversation.agentSessionId
    if (!sessionId) return
    try {
      if (conversation.agent === 'codex') {
        const { homes, store } = this.codexAccounts
        const ids = store.list(conversation.userId).map((account) => account.id)
        const sources = [userCodexHome(), ...homes.sources(conversation.userId, ids)]
        homes.bringThread(home, sessionId, sources)
      } else if (conversation.agent === 'grok') {
        const { homes, store } = this.grokAccounts
        const ids = store.list(conversation.userId).map((account) => account.id)
        const sources = [userGrokHome(), ...homes.sources(conversation.userId, ids)]
        homes.bringSession(home, sessionId, sources)
      }
    } catch (err) {
      serverLog().warn({ err, sessionId, home }, 'sessions : copie de la session impossible')
    }
  }

  /** La portée d'une session confinée ; rien pour une session qui ne l'est pas. */
  private confinedScope(
    conversation: ConversationRow,
    input: Omit<SessionScopeInput, 'agent'>,
  ): ConfinementScope | undefined {
    if (!isConfined(environmentOf(conversation))) return undefined
    const project = conversation.projectId
      ? this.db
          .select({ names: projects.agentSecrets, sealedDomains: projects.sealedDomains, workspacePath: projects.workspacePath })
          .from(projects)
          .where(eq(projects.id, conversation.projectId))
          .get()
      : undefined
    const scope = sessionScope({
      agent: conversation.agent,
      transcripts: claudeTranscripts(this.config.paths, conversation),
      secrets: agentSecrets(project?.names ?? [], process.env),
      masking: this.maskingOf(conversation),
      ...input,
    })
    if (conversation.profile !== 'sealed') return scope
    const mcp = endpointOf(this.sealedMcpUrl())
    const github =
      project && this.githubToken ? githubAccessFor(this.db, conversation, project.workspacePath, this.githubToken) : undefined
    return { ...scope, network: { agent: conversation.agent, mcp, projectDomains: project?.sealedDomains ?? [], ...(github ? { github } : {}) } }
  }

  /**
   * Le MCP tel que le proxy d'une session `sealed` le joint, là où il tourne : dans le pod
   * de Solera, sur sa boucle locale, au port des agents (#716) ; sur l'hôte, à l'adresse
   * d'écoute de la machine, jamais `agentUrl` (#746). La portée l'ouvre, et le CLI d'une
   * session scellée sur la machine le reçoit pour URL : les deux ne peuvent pas diverger.
   * Sur l'hôte, `server.host` résolu au démarrage (#753) : le proxy refuse un nom.
   */
  private sealedMcpUrl(): string {
    const { server } = this.config
    if (this.environments.pods) return `http://127.0.0.1:${String(server.agentPort || server.port)}`
    return this.machineAddress ? soleraUrlAt(this.machineAddress, server) : soleraUrlOnMachine(server)
  }

  /** Le jeton GitHub d'un compte, que le proxy d'une session `sealed` pose à sa place (#774). */
  setGitHubToken(token: (userId: string) => string | undefined): void {
    this.githubToken = token
  }

  /** L'IP où le serveur s'écoute sur la machine (`machineAddressOf`), que `main` résout avant de lancer quoi que ce soit. */
  setMachineAddress(address: string): void {
    this.machineAddress = address
  }

  /**
   * Les pièces jointes telles que l'agent pourra les lire : confiné, il ne voit pas leur
   * dossier, et en reçoit une copie dans son tmp privé. Dans un dev container, le chemin
   * d'un fichier nommé dans le message est celui du conteneur (#151) ; une image en
   * ligne garde le sien, le runner la lit sur l'hôte.
   *
   * `imagesByPath` : le runner nommera aussi les images par leur chemin (le steer de
   * Grok, #367). Elles sont alors partagées comme des fichiers, et gardent leur
   * `inlineImage` pour que le journal les montre en images.
   */
  private async visibleAttachments(
    conversationId: string,
    attachments: OutgoingAttachment[],
    { imagesByPath = false } = {},
  ): Promise<OutgoingAttachment[]> {
    const environment = this.runners.get(conversationId)?.environment
    if (!environment || attachments.length === 0) return attachments
    const shared = imagesByPath ? attachments.map((attachment) => ({ ...attachment, inlineImage: false })) : attachments
    const visible =
      environment.shareAttachments
        ? await environment.shareAttachments(shared)
        : shared.map((attachment) =>
            attachment.inlineImage ? attachment : { ...attachment, path: environment.pathInside(attachment.path) },
          )
    return visible.map((attachment, index) => ({ ...attachment, inlineImage: attachments[index]!.inlineImage }))
  }

  /** Les pièces jointes d'un steer : celles du message, lisibles comme le runner les nommera. */
  private steerAttachments(conversationId: string, runner: AgentRunner, attachments: OutgoingAttachment[]) {
    return this.visibleAttachments(conversationId, attachments, { imagesByPath: runner.steersImagesByPath })
  }

  /**
   * Le CLI d'une session, cherché dans son environnement : celui où la session tourne,
   * qui n'est pas forcément celui où l'adaptateur a trouvé le sien. Lève si ce serveur ne
   * sait pas lancer cet environnement : la session refuse de démarrer plutôt que de
   * retomber en silence sur l'hôte.
   *
   * `runner` : ce fournisseur portera le runner de la conversation, et non un geste
   * ponctuel (#732) ; avec la clé de l'hôte qui le porte déjà, à une reprise.
   */
  private sessionCli(
    conversation: ConversationRow,
    scope?: ConfinementScope,
    runner?: { hostKey?: string },
  ): CliLauncher & { binary: string } {
    const adapter = this.registry.adapter(conversation.agent)
    // Le CLI qu'apporte le pod d'une session confinée dans le cluster (#312), noté par
    // `prepareEnvironment` pour cette conversation seulement.
    const { provider: environment, engine } = this.environments.launch(
      environmentOf(conversation),
      scope,
      conversation.projectId,
      this.preparedAgents.get(conversation.id),
      runner ? { conversationId: conversation.id, ...runner } : undefined,
    )
    // Le moteur qui la lance, gardé sur la conversation (D3) : il peut changer d'un
    // démarrage à l'autre, le profil qu'elle a demandé reste tenu.
    this.db.update(conversations).set(engineColumns(engine)).where(eq(conversations.id, conversation.id)).run()
    // Résolu ici, une seule fois, plutôt que dans chaque runner : Codex passe cette
    // valeur à `spawn`, qui consulte le PATH mais ignore le préfixe où Solera installe
    // les CLI qu'il gère. Un runner qui recevrait le nom nu manquerait donc les
    // installations faites depuis l'interface.
    //
    // Le nom nu n'est qu'un repli d'attente : le conteneur à elle d'une session confinée
    // ne connaît son CLI qu'une fois ouvert. `requireCli` tranche après l'ouverture.
    const binary = environment.resolveBinary(adapter.binary, adapter.cli.managedDir) ?? adapter.binary
    return { environment, binary, executable: async () => binary }
  }

  /**
   * Le chemin du CLI d'une session dans son environnement, ou le refus s'il n'y est pas
   * (#41). Lancé quand même sous son nom nu, il mourait plus loin, sur un `spawn ENOENT`
   * pour Codex, OpenCode et Grok, sur la phrase du SDK pour Claude, qui parle de son
   * option `pathToClaudeCodeExecutable` : rien qui dise que le CLI manque, ni où on l'a
   * cherché. Appelé une fois l'environnement ouvert, pour la raison dite dans `sessionCli`.
   */
  private requireCli(conversation: ConversationRow, environment: EnvironmentProvider): string {
    const adapter = this.registry.adapter(conversation.agent)
    const found = environment.resolveBinary(adapter.binary, adapter.cli.managedDir)
    if (found) return found
    // Un nom nu sur l'hôte se cherche dans le préfixe géré puis le PATH, et s'installe
    // depuis l'interface ; un chemin réglé, ou un conteneur, désigne un endroit précis.
    if (environment.environment.toolchain === 'machine' && !isAbsolute(adapter.binary)) {
      throw conflict(
        'agent_cli_not_found',
        'The {agent} CLI cannot be found: "{binary}" is neither in {managedDir} nor on the PATH of the Solera service. Install it from Settings › Agents.',
        { agent: adapter.label, binary: adapter.binary, managedDir: managedBinDir(adapter.cli.managedDir) },
      )
    }
    throw conflict(
      'agent_cli_unavailable',
      'The {agent} CLI cannot be launched: "{binary}" does not exist or is not executable in the environment of this session.',
      { agent: adapter.label, binary: adapter.binary },
    )
  }

  /** `hostKey` : l'hôte de runner qui porte déjà le runner, à sa reprise après un redémarrage. */
  private buildContext(conversation: ConversationRow, hostKey?: string): RunnerContext {
    const conversationId = conversation.id
    const adapter = this.registry.adapter(conversation.agent)
    const config = parseAgentConfig(conversation.config)
    const cwd = this.resolveCwd(conversation)
    // Lu au lancement, comme le jeton : changer de compte relance la session.
    const account = this.accountInUse(conversation, config)
    // Lue une fois pour le compte et la portée, comme au fork.
    const masking = this.maskingOf(conversation)
    const accountEnv = this.accountEnv(conversation, config, masking)
    // Le compte qui paie les tours, pour ranger leurs signaux de limite : pour Codex et
    // Grok, celui du repli quand la conversation n'en désigne pas un de connecté.
    const ledgerAccount =
      config.agent === 'codex' || config.agent === 'grok'
        ? (this.soleraAccount(conversation.userId, config.agent, config.account).account?.id ?? null)
        : 'account' in config
          ? config.account
          : null
    // Relu à chaque appel et non figé ici : le mode peut changer entre deux lancements
    // d'un même runner, et pour un projet d'avant le réglage il dépend du dossier.
    //
    // Invariant : tout changement de projet relâche le runner. Sans ça, cette constante
    // mentirait — elle est capturée au démarrage alors que tout ce qui l'entoure est relu
    // par appel. Les deux chemins de déplacement passent par `conversations/move.ts`, qui
    // appelle `releaseRunner` avant d'écrire ; un troisième, un jour, devra en faire autant.
    const projectId = conversation.projectId
    const instructions = () => {
      if (projectId === null) return null
      const project = this.db
        .select({ instructionsMode: projects.instructionsMode, workspacePath: projects.workspacePath })
        .from(projects)
        .where(eq(projects.id, projectId))
        .get()
      return project ? { ...project, mode: resolveInstructionsMode(project) } : null
    }
    // Créé et, la première fois, rempli de la mémoire que Claude tenait pour ce
    // workspace : sans l'import, déplacer son dossier lui ferait tout oublier.
    //
    // Null quand la famille `agentMemory` est refusée, et c'est ce null qui coupe les
    // trois chemins d'un coup : plus de dossier à Claude, plus d'outils dans le serveur
    // MCP, plus d'index injecté à Codex. Le dossier n'est même pas créé — une mémoire
    // refusée ne doit pas laisser de trace sur le disque. Indépendant de `soleraMcp` :
    // la mémoire native de Claude ne passe pas par le serveur MCP, et couper celui-ci
    // n'a jamais voulu dire couper celle-là.
    const memoryDir = (current: AgentConfig) =>
      !(this.config.mcp.agentMemory && current.agentMemory)
        ? null
        : projectId === null
          ? freeThreadMemoryDir(this.config.paths.memory, conversation.userId)
          : ensureProjectMemory(
              this.config.paths.memory,
              projectId,
              instructions()?.workspacePath ?? cwd,
            )

    // Lu au lancement du runner, comme le serveur MCP : un DS lié ensuite vaut pour la
    // session suivante.
    const linkedDesignSystem = this.designSystemOf(projectId)
    const prototypesDir =
      linkedDesignSystem && projectId !== null && this.storybooks
        ? this.storybooks.projectPrototypes(linkedDesignSystem, projectId)
        : null
    const skillRoots = (current: AgentConfig) =>
      this.config.skills.library && current.skillLibrary
        ? new SkillLibraryLayout(this.config.paths.skillLibrary).rootsFor(projectId)
        : []
    // Confinée, la session ne voit de l'hôte que ce que sa portée nomme, figée ici pour
    // la vie du runner : un worktree lié ensuite, un skill ajouté, comptent à la relance.
    const launcher = this.sessionCli(
      conversation,
      this.confinedScope(conversation, {
        cwd,
        accountEnv,
        masking,
        workTrees: projectId === null ? [] : linkedWorktreePaths(this.db, conversationId, projectId, () => {}),
        memoryDir: memoryDir(config),
        skillRoots: skillRoots(config),
        prototypesDir,
      }),
      hostKey ? { hostKey } : {},
    )

    return {
      conversationId,
      cwd,
      config,
      binary: launcher.binary,
      environment: launcher.environment,
      attachmentsRoot: this.config.paths.attachments,
      prototypesDir,
      transcripts: claudeTranscripts(this.config.paths, conversation),
      processEnv: {
        ...processOrigins(this.config.paths.processOrigins).environment(projectId, conversationId),
        // Dit à Claude Code que c'est un hôte local qui l'a planifié, et non une
        // personne qui l'a ouvert (sondé sur 2.1.291). Les autres CLI l'ignorent.
        ...(conversation.scheduleId && conversation.agent === 'claude'
          ? { CLAUDE_CODE_HOST_SCHEDULED_RUN: '1' }
          : {}),
        // Confinée, une session ouverte par une personne peut encore choisir
        // `bypassPermissions` (une session seule, jamais : D15), que Claude Code refuse à
        // root, l'utilisateur de bien des dev containers, sauf à se savoir dans un bac à sable.
        ...(isConfined(environmentOf(conversation)) && conversation.agent === 'claude' ? { IS_SANDBOX: '1' } : {}),
        ...accountEnvInside(accountEnv, launcher.environment),
        // Confinée, la session a son propre conteneur : la portée lui donne l'identité git
        // et ses transcripts, rien de partagé avec les autres.
        ...(sameEnvironment(launcher.environment.environment, DEVCONTAINER_ENVIRONMENT)
          ? this.containerEnv(conversation, cwd, launcher.environment)
          : {}),
      },
      // Le serveur de Solera passe en dernier : l'ordre départage deux serveurs qui
      // exposeraient un outil de même nom, et celui que l'utilisateur a déclaré doit
      // l'emporter sur celui que la plateforme ajoute d'elle-même.
      resolveMcpServers: (current) => {
        const resolved = resolveMcpServers(this.db, this.secrets, current.mcpServers)
        // Relu au lancement du runner, comme le dossier : lier ou délier un DS prend
        // effet à la session suivante, pas dans un CLI déjà parti.
        const designSystem = this.designSystemOf(projectId)
        if (designSystem) this.storybooks?.ensure(designSystem)
        if (!builtinMcpEnabled(this.config.mcp.soleraServer, current)) return resolved
        const token = this.mcpTokens.issue(conversationId, {
          projectId,
          conversationId,
          // Vide et non absent : c'est la portée que le serveur lit pour retirer les
          // trois outils `*_memory` de son catalogue (`mcp/tools.ts`).
          memoryDir: memoryDir(current) ?? '',
          // Trois états depuis #120 : l'outil existe dès que la demande n'est pas
          // interdite, qu'elle attende un clic ou s'applique d'elle-même.
          projectFiling: this.config.mcp.projectFiling && allowsRequest(current.projectFiling),
          cardFiling: this.config.mcp.cardFiling && allowsRequest(current.cardFiling),
          decisions: this.config.mcp.decisions && allowsRequest(current.decisions),
          proposeCards: conversation.purpose === 'split' || allowsRequest(current.proposeCards),
          designSystemState:
            designSystem && this.storybooks ? this.storybooks.statePath(designSystem) : '',
        })
        // Vu de l'environnement : d'un conteneur, le serveur est sur l'hôte. Scellée, la
        // session le joint par l'adresse que sa portée ouvre, au travers de son proxy.
        const sealed = launcher.environment.environment.profile === 'sealed'
        const baseUrl = launcher.environment.urlOfHost(sealed ? this.sealedMcpUrl() : soleraUrlForAgents(this.config.server))
        const builtin = builtinMcpServer({ baseUrl, token })
        return { ...resolved, servers: [...resolved.servers, builtin] }
      },

      // Suit les mêmes interrupteurs que le serveur MCP, sauf `strictMcp` : celui-ci
      // dit « pas d'autre serveur que ceux que j'ai déclarés », ce qui parle des outils
      // et non de ce que Solera raconte de son propre état.
      //
      // SOLERA.md passe devant et hors de ces interrupteurs : ce sont les consignes de
      // l'utilisateur, pas un apport de Solera qu'on choisirait de couper.
      projectOverview: (current) => {
        // La même condition que `builtinMcpServer`, et c'est ce qui compte : annoncer
        // le serveur à l'agent alors qu'il n'est pas monté, c'est lui faire appeler des
        // outils qui n'existent pas et lire son échec comme le sien. Un fil libre le
        // monte désormais, avec moins d'outils — la mémoire et SOLERA.md, soit tout ce
        // dont ces deux appendices parlent.
        const soleraMcp = builtinMcpEnabled(this.config.mcp.soleraServer, current)
        // Null quand la famille `agentMemory` est refusée : voir plus haut.
        const memory = memoryDir(current)
        // Le contexte transmis par la conversation que celle-ci continue, dans le
        // même canal que SOLERA.md et hors de tout interrupteur : c'est l'historique
        // de ce fil, pas un apport de Solera. Relu à chaque démarrage parce que le
        // CLI repart sans lui à chaque reprise, comme pour les consignes.
        const handoff = this.db
          .select({ text: conversationHandoffs.text })
          .from(conversationHandoffs)
          .where(eq(conversationHandoffs.conversationId, conversationId))
          .get()
        const parts = [
          handoff?.text ?? null,
          this.takeRevivedNote(conversationId),
          instructionsAppendix(this.db, {
            projectId,
            // Un fil libre n'a pas de dépôt où un AGENTS.md pourrait vivre : ses
            // consignes ne peuvent être que celles de Solera.
            mode: projectId === null ? 'solera' : (instructions()?.mode ?? 'repo'),
            soleraMcp,
          }),
          // Claude charge l'index de sa mémoire de lui-même ; Codex et opencode n'ont que
          // ce qu'on leur dit — et sans le serveur MCP, un fil libre sous Codex avait un
          // dossier de mémoire sans aucun moyen d'y écrire. C'est aussi le troisième
          // chemin de la famille `agentMemory`, et le plus facile à oublier : sans le
          // `memory !== null`, une mémoire refusée rentrerait quand même par la fenêtre
          // chez les deux CLI qui n'en ont pas de native, en lecture et d'un coup.
          conversation.agent !== 'claude' && memory !== null
            ? memoryAppendixForCodex(launcher.environment.pathInside(memory), soleraMcp, projectId === null ? 'account' : 'project')
            : null,
          // Avant l'aperçu du projet, et pour un fil libre aussi : il se nomme pareil.
          sessionTitleReminder(this.db, conversationId, soleraMcp),
          this.config.mcp.soleraServer && current.soleraMcp && projectId !== null
            ? projectOverview(this.db, {
                projectId,
                conversationId,
                soleraMcp,
                cardFiling: soleraMcp && this.config.mcp.cardFiling && allowsRequest(current.cardFiling),
                // Où l'agent écrit ses stories, tel qu'il le voit (#151).
                prototypesDir: prototypesDir && launcher.environment.pathInside(prototypesDir),
              })
            : null,
        ].filter((part) => part !== null)
        return parts.length > 0 ? parts.join('\n\n') : null
      },
      // Résolu à chaque envoi : un titre change, une session s'archive entre deux messages.
      sessionReferenceContext: (text, current) =>
        sessionReferenceContext(
          this.db,
          conversation.projectId,
          text,
          builtinMcpEnabled(this.config.mcp.soleraServer, current),
        ),
      memoryDir,
      maskedInstructionRoots: () => {
        const current = instructions()
        return current?.mode === 'solera' ? [current.workspacePath, cwd] : []
      },
      skillRoots,
      // Un fil libre n'a pas de projet, donc pas de worktree. Ce qui est rendu est
      // retenu sur le runner : c'est ce qui dira, au tour suivant, s'il faut le relancer.
      workTrees: () => {
        if (!conversation.projectId) return []
        const paths = linkedWorktreePaths(this.db, conversationId, conversation.projectId, () =>
          this.statusBus.emit('lists', { conversationId }),
        )
        const managed = this.runners.get(conversationId)
        if (managed) managed.linkedTrees = paths
        return paths
      },
      resumeSessionId: conversation.agentSessionId,
      autonomous: conversation.autonomous,

      emit: (incoming: SoleraEvent, raw?: unknown) => {
        // Un refus d'authentification nomme le compte refusé : sans lui, rien ne dit
        // dans le fil s'il faut reconnecter le terminal ou un compte de Solera.
        const event: SoleraEvent =
          incoming.type === 'error' && incoming.code === 'auth_failed' && account
            ? { ...incoming, account }
            : incoming
        // Les fragments de flux sont écrits par lots ; tout le reste l'est sur-le-champ.
        this.log.appendStreamed(conversationId, event, raw, adapter.rawFormat)
        void this.notifyIfAway(conversationId, event)
        this.liveActivity.observe(conversationId, event)
        // Le journal suffit au fil ouvert, qui le replie ; la liste des conversations et
        // tout lecteur hors de ce process n'ont que la ligne de conversation pour savoir
        // qu'un travail continue ailleurs.
        if (event.type === 'background.updated') {
          this.setActivity(conversationId, { background: event.tasks.length })
        }
        if (event.type === 'loops.updated') {
          this.setActivity(conversationId, { loops: event.loops.length })
        }
        // Le CLI ré-émet son init quand le modèle change en cours de session : la
        // dernière valeur reçue est celle qui répondra encore une fois le fil refroidi.
        if (event.type === 'session.started') {
          this.db
            .update(conversations)
            .set({ model: event.model })
            .where(eq(conversations.id, conversationId))
            .run()
        }
        // Le contexte n'accompagne pas tous les relevés d'usage : sans cette garde, le
        // premier qui en est dépourvu effacerait le seul chiffre connu.
        if (event.type === 'usage.updated' && event.context) {
          this.db
            .update(conversations)
            .set({
              contextUsedTokens: event.context.usedTokens,
              contextMaxTokens: event.context.maxTokens,
            })
            .where(eq(conversations.id, conversationId))
            .run()
        }
        // Le signal de limite d'un vrai tour nourrit l'aperçu gratuit de la consommation,
        // rangé sous le compte de la conversation : celui avec lequel le runner a été lancé.
        if (event.type === 'usage.updated' && event.rateLimit) {
          this.registry.usageLedger.recordLive(conversation.agent, ledgerAccount, event.rateLimit)
        }
        if (event.type === 'file.edited') {
          this.checkpoints.get(conversationId)?.edited.add(event.path)
        }
        // La fin du tour et la fin de la capture sont deux jalons : la capture part
        // ici sans être attendue, le statut retombe sans elle.
        if (event.type === 'turn.completed' || event.type === 'session.ended') {
          this.closeCheckpoint(conversationId)
        }
        if (event.type === 'turn.completed') {
          this.log.refreshTurnCount(conversationId)
          // Le CLI ne résume la session qu'une fois le tour fini : c'est le premier
          // moment où un titre utile existe.
          void this.adoptSuggestedTitle(conversationId)
          // Incrément SQL et non addition en mémoire : `conversation` est la ligne lue
          // à la création du runner, repartir d'elle écraserait les tours précédents.
          this.db
            .update(conversations)
            .set({
              costUsd: sql`${conversations.costUsd} + ${event.costUsd}`,
              inputTokens: sql`${conversations.inputTokens} + ${event.inputTokens}`,
              outputTokens: sql`${conversations.outputTokens} + ${event.outputTokens}`,
            })
            .where(eq(conversations.id, conversationId))
            .run()
        }
      },

      setStatus: (status) => this.setStatus(conversationId, status),

      setAgentSessionId: (sessionId) => {
        this.db
          .update(conversations)
          .set({ agentSessionId: sessionId })
          .where(eq(conversations.id, conversationId))
          .run()
      },

      // Le CLI a changé un réglage de lui-même (sortie du mode plan, par exemple) : c'est
      // un changement de ce fil, retenu comme tel pour que la relance ne le défasse pas.
      updateConfig: (config) => {
        const row = this.loadConversation(conversationId)
        const changed = diffAgentConfig(config, parseAgentConfig(row.config)) as Record<string, unknown>
        const overrides = patchOverrides(this.db, row, { set: changed })
        this.db
          .update(conversations)
          .set({ config: JSON.stringify(config), configOverrides: JSON.stringify(overrides) })
          .where(eq(conversations.id, conversationId))
          .run()
      },

      // Relus à chaque demande : un accord révoqué pendant le tir ne vaut plus dès la suivante.
      taskGrants: () => grantsForConversation(this.db, conversationId),

      openPermissionRequest: (toolName, input, requestId) => {
        const id = requestId ?? randomUUID()
        // Le `seq` prédit est celui du `permission.requested` qui suit : les fragments
        // encore en tampon doivent avoir pris le leur avant qu'on lise `lastSeq`.
        this.log.flush(conversationId)
        const current = this.db
          .select({ lastSeq: conversations.lastSeq })
          .from(conversations)
          .where(eq(conversations.id, conversationId))
          .get()

        this.db
          .insert(permissionRequests)
          .values({
            id,
            conversationId,
            seq: (current?.lastSeq ?? 0) + 1,
            toolName,
            input: JSON.stringify(input),
            status: 'pending',
            decisionScope: null,
            decidedBy: null,
            createdAt: Date.now(),
            decidedAt: null,
          })
          .run()
        return id
      },

      closePermissionRequest: (requestId, decision) => {
        this.db
          .update(permissionRequests)
          .set({
            status: decision.decision === 'allowed' ? 'allowed' : 'denied',
            decisionScope: decision.scope,
            decidedBy: decision.decidedBy,
            decidedAt: Date.now(),
          })
          // La conversation aussi : l'identifiant peut venir d'un hôte de runner, qui
          // n'est pas de confiance et ne doit toucher qu'aux demandes de ses sessions.
          .where(and(eq(permissionRequests.id, requestId), eq(permissionRequests.conversationId, conversationId)))
          .run()
      },
    }
  }

  /**
   * Fait la place d'une session de plus, selon la mémoire et non selon un nombre (#310,
   * voir `admission.ts`) : celle du pod du projet pour une session dans Kubernetes,
   * celle de la machine ou du conteneur du serveur sinon. Les runners au repos du même
   * endroit s'arrêtent d'abord, le plus ancien en premier : ils repartiront en reprise au
   * prochain message, sans que l'utilisateur perde quoi que ce soit. Si tout tourne, on
   * refuse en disant ce qu'il reste, plutôt que de risquer l'OOMKill de tout le conteneur.
   */
  private async makeRoom(conversation: ConversationRow): Promise<void> {
    const pod = this.podOf(conversation)
    await admit({
      measure: async () => {
        const room = await this.roomFor(pod)
        return room && pod !== null && conversation.projectId === null ? { ...room, sharedPod: true } : room
      },
      idle: () =>
        [...this.runners.entries()]
          .filter(([, managed]) => managed.status === 'idle' || managed.status === 'interrupted')
          .filter(([, managed]) => (managed.environment instanceof PodEnvironment ? managed.environment.podName : null) === pod)
          .sort((a, b) => a[1].lastActivity - b[1].lastActivity)
          .map(([id]) => id),
      stop: (id) => this.stopRunner(id),
    })
  }

  /**
   * Le pod où la session tournera, déjà prêt : `prepareEnvironment` l'a démarré. Pour une
   * session hors projet, le pod partagé de ces sessions (#731). Null sur l'hôte ou sous Docker.
   */
  private podOf(conversation: ConversationRow): string | null {
    const pods = this.environments.pods
    if (!pods || conversation.toolchain !== 'devcontainer') return null
    return pods.status(conversation.projectId ?? THREADS_POD_PROJECT).podName
  }

  /**
   * Ce qu'il reste là où la session tournerait. Null quand on ne sait pas le mesurer : la
   * session passe, une mesure en échec ne doit pas bloquer le travail.
   */
  private async roomFor(pod: string | null): Promise<Room | null> {
    try {
      if (pod === null) return { available: (await this.readMemory()).available, podLimit: null }
      const usage = await this.environments.pods!.usage(pod)
      if (usage.memoryBytes === null || usage.memoryLimitBytes === null) return null
      return { available: Math.max(0, usage.memoryLimitBytes - usage.memoryBytes), podLimit: usage.memoryLimitBytes }
    } catch {
      return null
    }
  }

  /** La mémoire du serveur ; un test la remplace pour ne pas dépendre de la machine. */
  readMemory: () => Promise<MemoryBudget> = readMemoryBudget

  private async ensureRunner(conversation: ConversationRow): Promise<AgentRunner> {
    const existing = this.runners.get(conversation.id)
    if (existing) return existing.runner

    // Un seul démarrage à la fois par conversation : `makeRoom` cède la main, et deux
    // envois concurrents lanceraient chacun leur process CLI, dont un fuirait sans
    // jamais être arrêté.
    const inFlight = this.startingRunners.get(conversation.id)
    if (inFlight) return inFlight

    const starting = this.startRunner(conversation.id).finally(() => {
      this.startingRunners.delete(conversation.id)
    })
    this.startingRunners.set(conversation.id, starting)
    return starting
  }

  /**
   * Démarre le dev container d'une session qui y tourne, et y apporte son CLI, à la
   * version de celui de l'hôte. Ses étapes se cochent dans le fil pendant le démarrage
   * (#743), et un échec y laisse sa raison avant de refuser l'envoi.
   */
  private async prepareEnvironment(conversation: ConversationRow, startup: StartupSteps): Promise<void> {
    const environment = environmentOf(conversation)
    // Sondé ici, sans bloquer le serveur, pour que `sessionCli` n'ait plus qu'à le lire.
    await this.environments.assertNativeConfinement(environment, conversation.projectId)
    // Le dev container, et dans le cluster l'hôte confiné, qui tourne dans un pod (#312).
    if (!this.environments.needsPreparation(environment, conversation.projectId)) return
    const config = parseAgentConfig(conversation.config)
    // Le conteneur n'a pas la connexion du terminal de l'hôte : seul le jeton d'un
    // compte de Solera y traverse. Confinée sur l'hôte, la portée le dit elle-même.
    if (environment.toolchain === 'devcontainer' && config.agent === 'claude' && !config.account) {
      throw new HttpError(
        409,
        'devcontainer_claude_account',
        'A Claude session in a dev container needs a Claude account added to Solera: the CLI login of the host does not reach the container.',
      )
    }
    const adapter = this.registry.adapter(conversation.agent)
    const status = await adapter.cli.status()
    const version =
      (status.found && status.version) || PREFERRED_CLI_RELEASES[conversation.agent].version
    const agent = { kind: conversation.agent, binary: adapter.binary, version }
    this.preparedAgents.set(conversation.id, agent)
    try {
      await this.environments.prepare(environment, conversation.projectId, {
        agent,
        cwd: this.resolveCwd(conversation),
        onLog: startup.log('project'),
        userId: conversation.userId,
        accountHome: this.accountHomeOf(conversation, config),
      })
      startup.pause()
    } catch (err) {
      this.startupFailed(conversation.id, startup, err)
      throw err
    }
  }

  /**
   * Démarre ce que l'environnement de la session doit avoir avant le CLI : le conteneur
   * à elle d'une session confinée dans un dev container (#145). Ses étapes passent dans
   * le fil comme celles du conteneur du projet.
   */
  private async openEnvironment(
    conversation: ConversationRow,
    environment: EnvironmentProvider,
    startup: StartupSteps,
    { prepare = true }: { prepare?: boolean } = {},
  ): Promise<void> {
    if (!environment.open) return
    try {
      const log = startup.log('session')
      await this.environments.open(environment, log)
      if (environment.seal) {
        if (prepare) await this.runSealedPreparation(conversation, environment, log)
        // Le compte de la session : ses passerelles de jetons (D12) démarrent avant le proxy.
        const credentials = this.accountEnv(conversation, parseAgentConfig(conversation.config))
        await this.environments.seal(environment, credentials)
      }
      startup.pause()
    } catch (err) {
      this.startupFailed(conversation.id, startup, err)
      throw err
    }
  }

  /**
   * La commande de préparation du projet d'une session `sealed` (#412), réseau ouvert,
   * dans le bac à sable de la session, avant que son CLI démarre : `pnpm install`. Une
   * fois par session, à son premier démarrage, jamais à une reprise : elle exécuterait
   * alors, réseau ouvert, ce que l'agent a pu écrire dans le dépôt (un script de
   * `package.json`). Un échec refuse le démarrage, avec ce que la commande a dit.
   */
  private async runSealedPreparation(conversation: ConversationRow, environment: EnvironmentProvider, onLog: (line: string) => void) {
    if (conversation.sealedPreparedAt || !conversation.projectId) return
    const command = this.db
      .select({ command: projects.sealedPrepareCommand })
      .from(projects)
      .where(eq(projects.id, conversation.projectId))
      .get()?.command
    if (command) {
      onLog(`$ ${command}`)
      const result = await environment.exec({
        command: '/bin/sh',
        args: ['-c', command],
        cwd: this.resolveCwd(conversation),
        timeoutMs: SEALED_PREPARE_TIMEOUT_MS,
      })
      for (const line of `${result.stdout}${result.stderr}`.split('\n').slice(-SEALED_PREPARE_LOG_LINES)) if (line) onLog(line)
      if (result.code !== 0) {
        throw new HttpError(409, 'sealed_prepare_failed', 'The preparation command of this project failed (exit {code}): {command}', {
          code: String(result.code),
          command,
        })
      }
    }
    this.db.update(conversations).set({ sealedPreparedAt: Date.now() }).where(eq(conversations.id, conversation.id)).run()
  }

  /**
   * Les étapes du démarrage de l'environnement d'une session, dans son fil (#743), et
   * leurs durées au journal du serveur, pour les mesures de démarrage (#314).
   */
  private startupSteps(conversationId: string): StartupSteps {
    return new StartupSteps(
      (event) => this.log.append(conversationId, event),
      (steps, status) => serverLog().info({ conversationId, status, steps }, 'sessions : démarrage de l’environnement'),
    )
  }

  /** Un démarrage refusé : l'étape où il a échoué, puis sa raison dans le fil. */
  private startupFailed(conversationId: string, startup: StartupSteps, err: unknown): void {
    startup.failed(errorMessage(err))
    this.log.append(conversationId, {
      type: 'error',
      code: err instanceof HttpError ? err.code : 'devcontainer_failed',
      message: errorMessage(err),
      recoverable: true,
    })
  }

  /**
   * Ce qu'une session dans un dev container reçoit en plus : la configuration de Claude
   * dans un dossier de Solera monté au même chemin (ses transcripts y restent d'un
   * lancement à l'autre), et l'identité git du dépôt, que le conteneur n'a pas quand elle
   * vient du `~/.gitconfig` de l'hôte. Lue dans le dépôt, pas imposée à l'hôte : elle y
   * écraserait l'identité locale d'un autre dépôt.
   */
  private containerEnv(conversation: ConversationRow, cwd: string, environment: EnvironmentProvider): Record<string, string> {
    const env: Record<string, string> = {}
    if (conversation.agent === 'claude') {
      const home = containerClaudeHome(this.config.paths, conversation.userId)
      mkdirSync(home, { recursive: true })
      env.CLAUDE_CONFIG_DIR = environment.pathInside(home)
    }
    return { ...env, ...gitIdentityEnv(cwd) }
  }

  private async startRunner(conversationId: string): Promise<AgentRunner> {
    // Relu depuis la base : agentSessionId a pu être renseigné par un runner précédent.
    // La configuration est recalculée de ses niveaux à chaque lancement : c'est là qu'un
    // défaut changé au compte ou au projet rejoint le fil (#120, Q10).
    const fresh = await refreshConversationConfig(this.db, this.registry, this.loadConversation(conversationId))
    // Avant `makeRoom` : un lancement voué à l'échec ne doit pas évincer un runner vivant.
    this.refuseMissingCwd(fresh)
    // Sur l'hôte, confiné ou non, le CLI se cherche déjà ici, comme le fera son
    // environnement. Un conteneur ne le connaît qu'une fois préparé, ou ouvert.
    if (fresh.toolchain === 'machine') this.requireCli(fresh, hostEnvironment)
    this.refuseWithoutAccount(fresh)
    const startup = this.startupSteps(conversationId)
    await this.prepareEnvironment(fresh, startup)
    let context: RunnerContext
    let binary: string
    try {
      await this.makeRoom(fresh)
      context = this.buildContext(fresh)
    } catch (err) {
      startup.failed(errorMessage(err))
      throw err
    }
    try {
      await this.openEnvironment(fresh, context.environment, startup)
      // Le lancement de l'agent, dernière étape d'un démarrage qui en a eu d'autres.
      if (startup.started) startup.enter('session', 'agent')
      binary = this.requireCli(fresh, context.environment)
    } catch (err) {
      startup.failed(errorMessage(err))
      await context.environment.close().catch(() => undefined)
      throw err
    }
    // Dans un pod, l'environnement de connexion d'abord : l'hôte de runner, lancé par la
    // commande du conteneur, ne l'a pas (#652). Connu une fois l'environnement ouvert.
    const runnerEnv = context.environment.runnerEnv?.()
    const processEnv = runnerEnv ? { ...runnerEnv, ...context.processEnv } : context.processEnv
    const runner = await this.createRunner(fresh, { ...context, binary, ...(processEnv ? { processEnv } : {}) }).catch((err: unknown) => {
      startup.failed(errorMessage(err))
      throw err
    })

    this.runners.set(conversationId, {
      runner,
      environment: context.environment,
      lastActivity: Date.now(),
      status: 'idle',
      idleTimer: null,
      background: 0,
      loops: 0,
      pendingRestart: null,
    })

    try {
      await runner.start()
      startup.ready()
    } catch (err) {
      startup.failed(errorMessage(err))
      // Un runner qui n'a pas démarré ne doit pas occuper la place d'un vivant : le
      // prochain envoi retenterait sinon sur un process qui n'existe pas.
      this.runners.delete(conversationId)
      this.clearActivity(conversationId)
      await runner.stop().catch(() => undefined)
      await context.environment.close().catch(() => undefined)
      this.mcpTokens.revoke(conversationId)
      throw err
    }
    return runner
  }

  /**
   * Le dossier où le CLI travaille, ou le refus s'il a disparu (cartes #60 et #61).
   *
   * Lancer un CLI dans un cwd absent finit en `ENOENT` attribué au binaire, que le SDK
   * de Claude traduit en « mauvaise libc ». Le worktree disparu est constaté et marqué
   * par `resolveConversationCwd` ; reste ici le dossier du projet lui-même.
   *
   * Rien n'est écrit dans le fil : l'état est porté par la conversation (`worktreeGone`,
   * qui remplace le composer par un bandeau), et un événement par essai empilerait
   * autant de bandeaux. Le runner encore vivant est arrêté, sa file gardée pour le
   * rattachement, et les listes relues pour que le fil voie l'état.
   *
   * Sauf au milieu d'un tour, où passent `steer` et un fork : le couper laisserait le
   * fil en `running` sans fin de tour. Il s'arrêtera au prochain envoi, au repos.
   */
  private refuseMissingCwd(conversation: ConversationRow): string {
    try {
      const cwd = this.resolveCwd(conversation)
      if (directoryGone(cwd)) throw workingDirectoryMissing(cwd)
      return cwd
    } catch (err) {
      if (isWorkingDirectoryMissing(err)) {
        if (!this.isBusy(conversation.id)) void this.stopRunner(conversation.id, { keepQueue: true })
        this.statusBus.emit('lists', { conversationId: conversation.id })
      }
      throw err
    }
  }

  /**
   * Une session Codex ou Grok sans aucun compte connecté n'a rien sur quoi partir : la
   * connexion du CLI n'en porte plus (#147). Refusée comme un dossier disparu, avant
   * `makeRoom`, pour ne pas évincer un runner vivant.
   */
  private refuseWithoutAccount(conversation: ConversationRow): void {
    const agent = conversation.agent
    if (agent !== 'codex' && agent !== 'grok') return
    if (!this.soleraAccount(conversation.userId, agent, null).account) throw accountRequired(agent)
  }

  /**
   * Relance au prochain tour un CLI dont un worktree lié est parti depuis son lancement.
   *
   * Une session de la racine qui a créé ou écrit un arbre le reçoit en dossier en plus,
   * et Claude ne relit cette liste qu'au lancement : l'arbre retiré — par le nettoyage,
   * la suppression ou git hors de Solera — resterait dans ses arguments, et la session
   * cessait de répondre. Vérifié à l'envoi plutôt qu'au retrait : c'est le seul moment
   * où tous les retraits sont visibles, y compris ceux que personne n'annonce, et un
   * envoi n'arrive qu'au repos, donc aucun tour n'est coupé. Le runner est arrêté comme
   * par `refuseMissingCwd`, file gardée : `ensureRunner` en lance un neuf, en reprise.
   *
   * C'est la même reprise qu'après la mise en veille d'une session inactive
   * (`sessionIdleTimeoutMin`), pas un chemin à part. Elle est dite dans le fil, comme
   * un réglage appliqué en relançant : l'agent qui ne voit plus l'arbre ne doit pas
   * surprendre, et le prochain tour paie le rechargement du contexte.
   */
  private async recycleIfTreesGone(conversationId: string): Promise<void> {
    const managed = this.runners.get(conversationId)
    if (!managed?.linkedTrees || this.isBusy(conversationId)) return
    const gone = goneWorktrees(this.db, managed.linkedTrees, () =>
      this.statusBus.emit('lists', { conversationId }),
    )
    if (gone.length === 0) return
    await this.stopRunner(conversationId, { keepQueue: true })
    this.log.append(conversationId, {
      type: 'error',
      code: 'worktree_released_by_restart',
      // Le nom du dossier, pas son chemin : c'est celui que la colonne des worktrees
      // montre. La phrase entière, pour les lecteurs du journal sans catalogue.
      message: `Agent restarted without the removed worktree: ${gone.map((path) => path.split('/').pop() ?? path).join(', ')}.`,
      recoverable: true,
    })
  }

  /**
   * *Continuer à la racine* : rattache au projet une conversation dont le worktree a
   * disparu (carte #61).
   *
   * Refusé tant que le worktree existe : ce n'est pas un déplacement ordinaire, c'est la
   * seule issue d'un fil qui ne peut plus tourner, et le proposer ailleurs ferait
   * quitter son arbre à un fil qui y travaille sans qu'on l'ait demandé — c'est le
   * rôle de `returnToProjectRoot`. Le rattachement lui-même est `reattachAtRoot`.
   */
  async continueAtProjectRoot(conversationId: string): Promise<ConversationRow> {
    const conversation = this.loadConversation(conversationId)
    if (!this.worktreeGone(conversationId)) {
      throw conflict(
        'worktree_not_gone',
        'This conversation still has its worktree: there is nothing to reattach.',
      )
    }
    return this.reattachAtRoot(conversation)
  }

  /**
   * *Ramener à la racine du projet* : le même rattachement, demandé pour un fil dont le
   * worktree existe encore. Seule la session déménage : l'arbre, sa branche et son
   * travail restent où ils sont, et les fichiers qu'elle y a écrits le lui laissent en
   * dossier en plus (`linkedWorktreePaths`).
   *
   * Refusé pendant un tour ou une sollicitation ouverte : le CLI tourne alors dans
   * l'arbre, et lui changer de dossier sous les pieds ne se rattraperait pas. Au repos,
   * son runner est arrêté, et le tour suivant part de la racine.
   */
  async returnToProjectRoot(conversationId: string): Promise<ConversationRow> {
    const conversation = this.loadConversation(conversationId)
    if (!conversation.worktreeId) {
      throw conflict('conversation_not_in_worktree', 'This conversation already works at the project root.')
    }
    if (this.isBusy(conversationId)) {
      throw conflict('conversation_busy_return_to_root', 'A turn is running: wait for it to end before moving the session.')
    }
    return this.reattachAtRoot(conversation)
  }

  /**
   * Ce que partagent les deux gestes, le dossier de l'arbre présent ou non.
   *
   * La session native est gardée quand le CLI sait la reprendre depuis un autre dossier
   * (`RESUMES_FROM_OTHER_DIRECTORY`), sinon il repart sur une session neuve, ce que
   * l'interface a dit avant le clic. Pour Claude, qui range ses sessions par cwd, le
   * transcript est recopié sous la racine : il vit dans `~/.claude`, pas dans l'arbre,
   * donc la copie vaut que le dossier soit parti ou non. Les messages restés en file
   * partent ensuite, depuis la racine.
   */
  private async reattachAtRoot(conversation: ConversationRow): Promise<ConversationRow> {
    const conversationId = conversation.id
    // Arrêté ici et attendu : aucun arrêt en cours ne doit tomber après l'écriture, et
    // un runner resté chaud garderait l'ancien cwd en mémoire. La capture ouverte,
    // elle, visait l'ancien dépôt.
    await this.stopRunner(conversationId, { keepQueue: true })
    this.checkpoints.delete(conversationId)

    // Comme au rangement : recopié sous la racine, le transcript y est relu par Solera
    // et prolongé par le CLI. Un échec ne coûte que la resynchronisation.
    const tree = conversation.worktreeId
      ? this.db.select({ path: worktrees.path }).from(worktrees).where(eq(worktrees.id, conversation.worktreeId)).get()
      : undefined
    if (conversation.agent === 'claude' && conversation.agentSessionId && tree) {
      const root = this.resolveCwd({ ...conversation, worktreeId: null })
      await copyTranscript(tree.path, root, conversation.agentSessionId, claudeTranscripts(this.config.paths, conversation)).catch(
        () => false,
      )
    }

    const patch: Partial<ConversationRow> = {
      worktreeId: null,
      ...(RESUMES_FROM_OTHER_DIRECTORY[conversation.agent] ? {} : { agentSessionId: null }),
      updatedAt: Date.now(),
    }
    this.db.update(conversations).set(patch).where(eq(conversations.id, conversationId)).run()
    this.statusBus.emit('lists', { conversationId })
    void this.flushQueue(conversationId)
    return { ...conversation, ...patch }
  }

  /**
   * Recrée au même chemin le worktree disparu d'une conversation (carte #304), et rend
   * la conversation relue. Sans worktree disparu, la rend telle quelle.
   *
   * Un échec n'est pas une erreur d'envoi : le worktree reste disparu, et l'appelant
   * oppose le refus de toujours (`refuseMissingCwd`), que le bandeau du fil accompagne
   * de ses deux issues. La raison va dans les logs du daemon.
   *
   * Le CLI encore chaud est arrêté, file gardée : son cwd était le dossier retiré, et le
   * suivant part dans l'arbre recréé, en reprise de la même session native. Celui de
   * chaque session qui vit dans l'arbre, pas seulement de celle qui écrit : une voisine
   * qui écrirait après la recréation trouverait le dossier présent et ne repasserait
   * pas ici, avec un CLI dont le cwd est l'inode supprimé, et sans savoir que sa branche
   * a changé.
   */
  private async reviveIfGone(conversation: ConversationRow): Promise<ConversationRow> {
    const worktreeId = conversation.worktreeId
    if (!worktreeId || !conversation.projectId) return conversation
    if (!checkWorktree(this.db, worktreeId).gone) return conversation
    const project = this.db.select().from(projects).where(eq(projects.id, conversation.projectId)).get()
    if (!project) return conversation

    let pending = this.revivals.get(worktreeId)
    if (!pending) {
      pending = reviveWorktree(this.db, project, worktreeId).finally(() => this.revivals.delete(worktreeId))
      this.revivals.set(worktreeId, pending)
    }
    let revived: RevivedWorktree | null
    try {
      revived = await pending
    } catch (err) {
      serverLog().warn({ err, conversationId: conversation.id }, 'sessions : worktree non recréé')
      return conversation
    }
    if (!revived) return this.loadConversation(conversation.id)

    const name = revived.path.split(/[\\/]/).pop() ?? revived.path
    const residents = this.db
      .select({ id: conversations.id })
      .from(conversations)
      .where(and(eq(conversations.worktreeId, worktreeId), isNull(conversations.archivedAt)))
      .all()
    for (const { id } of residents) {
      // Un tour en cours ne se coupe pas : son CLI s'arrêtera au prochain envoi, au repos.
      if (!this.isBusy(id)) await this.stopRunner(id, { keepQueue: true })
      this.checkpoints.delete(id)
      this.log.append(id, {
        type: 'error',
        code: 'worktree_recreated',
        // La phrase entière, pour les lecteurs du journal sans catalogue ; l'interface
        // n'en reprend que la branche.
        message: `Worktree ${name} recreated on branch: ${revived.branch}.`,
        recoverable: true,
      })
      this.revivedNotes.set(id, revivedNote(revived))
      this.statusBus.emit('lists', { conversationId: id })
    }
    return this.loadConversation(conversation.id)
  }

  /** La note d'un arbre recréé, une fois : elle ne vaut que pour le lancement qui suit. */
  private takeRevivedNote(conversationId: string): string | null {
    const note = this.revivedNotes.get(conversationId) ?? null
    this.revivedNotes.delete(conversationId)
    return note
  }

  /**
   * Vrai si le worktree de la conversation a disparu. Sans autre effet que le marquage
   * d'un dossier constaté absent, qui fait relire les listes.
   */
  private worktreeGone(conversationId: string): boolean {
    const worktree = checkWorktree(this.db, this.loadConversation(conversationId).worktreeId)
    if (worktree.marked) this.statusBus.emit('lists', { conversationId })
    return worktree.gone
  }

  private touch(conversationId: string): void {
    const managed = this.runners.get(conversationId)
    if (!managed) return

    managed.lastActivity = Date.now()
    this.armIdleTimer(conversationId, managed)
  }

  private armIdleTimer(conversationId: string, managed: ManagedRunner): void {
    if (managed.idleTimer) clearTimeout(managed.idleTimer)
    managed.idleTimer = setTimeout(
      () => this.reapIfIdle(conversationId),
      this.config.limits.sessionIdleTimeoutMin * 60 * 1000,
    )
    // Un runner en veille ne doit pas maintenir le process en vie à lui seul.
    managed.idleTimer.unref()
  }

  /**
   * Échéance du délai d'inactivité.
   *
   * Le compteur ne court que sur les actions de l'utilisateur : il expirait donc aussi
   * au milieu d'un tour long, où l'agent travaille seul sans rien demander, et le
   * coupait net. Un tour en cours n'est pas de l'inactivité, on réarme.
   *
   * Une sollicitation ouverte non plus, et c'est `isBusy` qui le dit pour tout le
   * monde. Le CLI est arrêté sur son appel d'outil et ne consomme rien tant qu'on ne
   * lui a pas répondu. La récolter perdait la question, tuait la session et laissait le
   * tour figé, au terme d'un délai qui n'était même pas le délai entier : il courait
   * depuis la dernière action de l'utilisateur, donc le travail de l'agent avant sa
   * question en mangeait la moitié sans que rien ne l'annonce. Une demande attend une
   * intervention humaine, aussi longtemps qu'il le faut.
   *
   * Le travail détaché non plus : un serveur de dev lancé en fond tourne dans le process
   * du CLI, et le récolter le tuait sans que rien ne le demande, une demi-heure après le
   * dernier message. Vérifié à part de `isBusy`, qui garde son sens de « le CLI a la
   * main » pour la file d'attente et le pilotage : une conversation qui porte un serveur
   * de dev reste parfaitement disponible pour recevoir un message.
   */
  private reapIfIdle(conversationId: string): void {
    const managed = this.runners.get(conversationId)
    if (!managed) return

    if (this.isWorking(conversationId, managed)) {
      this.armIdleTimer(conversationId, managed)
      return
    }

    void this.stopRunner(conversationId)
  }

  /**
   * Résout les chemins mentionnés en chemins absolus, sous le répertoire de travail.
   *
   * La mention arrive du client : un `../` la ferait pointer n'importe où sur le
   * disque du serveur. On rejette au lieu de tronquer, pour que l'agent ne reçoive
   * jamais un fichier différent de celui qui a été désigné.
   */
  private resolveMentions(cwd: string, relativePaths: string[]): OutgoingMention[] {
    return relativePaths.map((relativePath) => resolveMention(cwd, relativePath))
  }

  /**
   * Retient un identifiant de message client, et dit s'il est nouveau (invariant I5).
   *
   * La fenêtre est en mémoire : un doublon ne peut venir que d'un renvoi réseau à
   * quelques secondes d'intervalle, jamais d'un autre process.
   */
  private claimClientMessage(conversationId: string, clientMessageId: string): boolean {
    const key = `${conversationId}:${clientMessageId}`
    const now = Date.now()
    for (const [seen, ts] of this.recentClientMessages) {
      if (now - ts > DEDUPE_TTL_MS) this.recentClientMessages.delete(seen)
    }
    if (this.recentClientMessages.has(key)) return false
    this.recentClientMessages.set(key, now)
    return true
  }

  /**
   * Rend un identifiant réclamé mais jamais porté : l'envoi a échoué avant d'atteindre
   * le CLI, et un renvoi légitime du client ne doit pas être avalé comme un doublon.
   */
  private releaseClientMessage(conversationId: string, clientMessageId: string): void {
    this.recentClientMessages.delete(`${conversationId}:${clientMessageId}`)
  }

  /**
   * Infléchit le tour en cours plutôt que d'ouvrir le suivant.
   *
   * Retourne false quand ce n'est pas possible : CLI sans équivalent, session arrêtée,
   * ou tour déjà terminé entre l'affichage du bouton et le clic. Le refus est net, et
   * c'est l'appelant qui décide de la suite : le composer, pour qui infléchir est le
   * comportement ordinaire de l'envoi pendant un tour, renvoie alors le message par la
   * route d'envoi — ce n'est pas un autre geste, c'est le même qui tombe sur un tour
   * fermé. Replier ici, à l'aveugle, priverait les autres appelants du choix.
   */
  async steer(
    conversationId: string,
    clientMessageId: string,
    text: string,
    attachments: OutgoingAttachment[] = [],
    mentions: string[] = [],
    skills: string[] = [],
  ): Promise<boolean> {
    // Un renvoi réseau ne doit pas infléchir deux fois : le premier a déjà porté.
    if (!this.claimClientMessage(conversationId, clientMessageId)) return true

    // Un steer refusé ou échoué n'a pas porté : l'appelant retombe sur un envoi
    // ordinaire avec le même identifiant, qui ne doit pas être pris pour un doublon.
    let steered = false
    try {
      const managed = this.runners.get(conversationId)
      if (!managed) return false

      // Le même refus que `deliver` : l'agent n'a rien à faire d'une consigne pour un
      // dossier qui n'existe plus, et le fil montre déjà le bandeau.
      const conversation = this.loadConversation(conversationId)
      const resolved = this.resolveMentions(this.refuseMissingCwd(conversation), mentions)

      steered = await managed.runner.steer(
        text,
        await this.steerAttachments(conversationId, managed.runner, attachments),
        resolved,
        skills,
      )
      if (steered) this.touch(conversationId)
      return steered
    } finally {
      if (!steered) this.releaseClientMessage(conversationId, clientMessageId)
    }
  }

  /**
   * Les tours sont suspendus pendant un rebase interactif.
   *
   * C'est le symétrique du verrou de la vue Git (`lockOf` dans `git-actions.ts`), qui
   * va dans l'autre sens : là-bas l'interface n'écrit pas pendant qu'un agent
   * travaille, ici l'agent n'écrit pas pendant que le dépôt est à moitié rebasé. C'est
   * le troisième écart assumé avec GitKraken (carte #10, planche T9), et il n'est pas
   * de confort : pendant un rebase, ni l'arbre, ni `HEAD`, ni la branche ne veulent
   * dire ce qu'ils veulent dire d'habitude. Un agent qui lirait ça pour décider quoi
   * faire déciderait faux.
   *
   * Posé dans `deliver`, le seul passage par où un message atteint le CLI — qu'il
   * vienne de la route, de la file ou d'une tâche planifiée. Un message en file ne
   * risque rien : le rebase ne peut démarrer que si aucun tour ne tourne, et la file
   * est vidée à la fin de chaque tour.
   */
  private async refuseDuringRebase(cwd: string): Promise<void> {
    if (!(await rebaseInProgress(cwd).catch(() => false))) return
    throw new HttpError(
      409,
      'rebase_in_progress',
      'An interactive rebase is in progress in this directory: finish or abort it before sending a message.',
    )
  }

  async sendMessage(
    conversationId: string,
    clientMessageId: string,
    text: string,
    attachments: OutgoingAttachment[] = [],
    mentions: string[] = [],
    skills: string[] = [],
  ): Promise<void> {
    if (!this.claimClientMessage(conversationId, clientMessageId)) return

    // Un tour est en cours : le message attend la fin plutôt que d'être poussé au CLI,
    // où il se mêlerait au contexte du tour courant.
    if (this.isBusy(conversationId)) {
      const queueId = randomUUID()
      const queue = this.queues.get(conversationId) ?? []
      queue.push({ queueId, clientMessageId, text, attachments, mentions, skills })
      this.queues.set(conversationId, queue)

      this.log.append(conversationId, {
        type: 'message.queued',
        queueId,
        text,
        attachmentCount: attachments.length,
      })
      this.touch(conversationId)
      return
    }

    try {
      await this.deliver(conversationId, text, attachments, mentions, skills)
    } catch (err) {
      // L'envoi n'a pas atteint le CLI : rendre l'identifiant permet au client de
      // renvoyer le même message sans qu'il soit avalé par la déduplication.
      this.releaseClientMessage(conversationId, clientMessageId)
      throw err
    }
  }

  /** Transmet réellement le message au CLI, en démarrant le runner si besoin. */
  private async deliver(
    conversationId: string,
    text: string,
    attachments: OutgoingAttachment[],
    mentions: string[],
    skills: string[],
  ): Promise<void> {
    // Un arbre retiré après sa fusion est recréé ici, au premier message qui en a besoin.
    const conversation = await this.reviveIfGone(this.loadConversation(conversationId))
    // Avant `ensureRunner` : un runner déjà vivant ne repasse pas par `startRunner`, et
    // c'est lui qu'il faut arrêter quand son dossier a disparu sous ses pieds.
    const cwd = this.refuseMissingCwd(conversation)
    await this.refuseDuringRebase(cwd)
    // Résolu avant de démarrer le runner : une mention invalide doit faire échouer
    // l'envoi, pas laisser une session lancée avec un message perdu.
    const resolved = this.resolveMentions(cwd, mentions)

    await this.recycleIfTreesGone(conversationId)
    const runner = await this.ensureRunner(conversation)
    // Après le démarrage du runner, qui peut prendre des secondes, et juste avant
    // l'envoi : la capture doit être au plus près du premier geste de l'agent.
    await this.openCheckpoint(conversation)
    try {
      await runner.send(text, await this.visibleAttachments(conversationId, attachments), resolved, skills)
    } catch (err) {
      this.checkpoints.delete(conversationId)
      throw err
    }
    this.touch(conversationId)
  }

  /**
   * Capture l'état du workspace avant le tour, si le projet le demande.
   *
   * Un échec n'empêche jamais le message de partir : la capture est un confort, le
   * tour est le travail. Hors dépôt git, rien n'est tenté ni signalé.
   */
  private async openCheckpoint(conversation: ConversationRow): Promise<void> {
    // Un fil libre n'a pas de dépôt à capturer.
    if (this.checkpoints.has(conversation.id) || conversation.projectId === null) return
    const project = this.db
      .select({ turnCheckpoints: projects.turnCheckpoints })
      .from(projects)
      .where(eq(projects.id, conversation.projectId))
      .get()
    if (!project?.turnCheckpoints) return

    const cwd = this.resolveCwd(conversation)
    const key = randomUUID()
    try {
      await captureSnapshot(cwd, checkpointRef(conversation.id, key, 'before'))
    } catch (err) {
      if (!(err instanceof CheckpointError && err.code === 'checkpoint_not_repository')) {
        serverLog().warn({ err, conversationId: conversation.id }, 'checkpoints : capture avant le tour impossible')
      }
      return
    }
    this.checkpoints.set(conversation.id, { key, cwd, edited: new Set() })
    this.log.append(conversation.id, { type: 'checkpoint.started', key })
  }

  /**
   * Capture l'état d'après et journalise ce que le tour a changé, sans bloquer.
   *
   * Le point est retiré de la table avant la capture : un message en file peut ouvrir
   * le tour suivant pendant qu'elle tourne, et il lui faut son propre point.
   */
  private closeCheckpoint(conversationId: string): void {
    const active = this.checkpoints.get(conversationId)
    if (!active) return
    this.checkpoints.delete(conversationId)

    void (async () => {
      try {
        await captureSnapshot(active.cwd, checkpointRef(conversationId, active.key, 'after'))
        const diff = await diffCheckpoint(active.cwd, conversationId, active.key, [...active.edited])
        this.log.append(conversationId, {
          type: 'checkpoint.completed',
          key: active.key,
          status: 'ready',
          reason: null,
          files: diff.files.slice(0, CHECKPOINT_EVENT_FILES),
          truncated: diff.files.length > CHECKPOINT_EVENT_FILES,
          excluded: diff.excluded,
        })
      } catch (err) {
        this.log.append(conversationId, {
          type: 'checkpoint.completed',
          key: active.key,
          status: 'failed',
          reason: errorMessage(err),
          files: [],
          truncated: false,
          excluded: 0,
        })
      }
    })().catch((err: unknown) => {
      // La conversation a pu être supprimée pendant la capture : plus de journal où écrire.
      serverLog().warn({ err, conversationId }, 'checkpoints : capture après le tour perdue')
    })
  }

  /**
   * Ramène le workspace à l'état d'avant un tour.
   *
   * Refusé pendant un tour : l'agent écrirait dans des fichiers qu'on est en train de
   * remettre. Sérialisé avec les actions de l'onglet Git, qui touchent le même dépôt.
   * L'agent, lui, garde le souvenir du tour : c'est le fork, proposé à côté, qui
   * ramène aussi la conversation en arrière.
   */
  async restoreCheckpoint(
    conversationId: string,
    key: string,
  ): Promise<{ written: number; deleted: number; indexRestored: boolean }> {
    if (this.isBusy(conversationId)) {
      throw new HttpError(
        409,
        'conversation_busy',
        'A turn is in progress: wait for it to finish before restoring the workspace.',
      )
    }
    const cwd = this.workingDirectory(conversationId)
    const result = await serialized(cwd, () =>
      restoreSnapshot(cwd, checkpointRef(conversationId, key, 'before')),
    )
    this.log.append(conversationId, {
      type: 'checkpoint.restored',
      key,
      written: result.written,
      deleted: result.deleted,
    })
    return result
  }

  /** Donne à une branche les captures de sa source, pour que son journal recopié y mène. */
  async inheritCheckpoints(fromId: string, toId: string): Promise<void> {
    try {
      await copyCheckpoints(this.workingDirectory(toId), fromId, toId)
    } catch (err) {
      serverLog().warn({ err, fromId, toId }, 'checkpoints : copie au fork impossible')
    }
  }

  /** Retire les captures d'une conversation qu'on supprime ou qu'on range. Jamais bloquant. */
  async dropCheckpoints(conversationId: string): Promise<void> {
    this.checkpoints.delete(conversationId)
    try {
      await deleteCheckpoints(this.workingDirectory(conversationId), conversationId)
    } catch (err) {
      serverLog().warn({ err, conversationId }, 'checkpoints : nettoyage impossible')
    }
  }

  /**
   * Compacte le contexte de la conversation.
   *
   * Un runner arrêté est relancé : compacter demande la session chargée, et la reprise
   * est de toute façon ce qui se passerait au message suivant.
   */
  async compact(conversationId: string): Promise<boolean> {
    if (this.isBusy(conversationId)) {
      throw new HttpError(
        409,
        'conversation_busy',
        'A turn is in progress: wait for it to finish before compacting.',
      )
    }

    // Comme `deliver` : pas de CLI relancé dans un dossier disparu, ni gardé avec un
    // worktree lié qui l'est.
    const conversation = await this.reviveIfGone(this.loadConversation(conversationId))
    this.refuseMissingCwd(conversation)
    await this.recycleIfTreesGone(conversationId)
    const runner = await this.ensureRunner(conversation)
    const compacted = await runner.compact()
    if (compacted) this.touch(conversationId)
    return compacted
  }

  /**
   * Arrête un travail de fond de la conversation.
   *
   * Contrairement à `compact`, un runner arrêté n'est pas relancé : les travaux de
   * fond meurent avec le process CLI, donc sans runner il n'y a rien à arrêter et
   * relancer la session n'y changerait rien.
   */
  async stopBackgroundTask(conversationId: string, taskId: string): Promise<boolean> {
    const managed = this.runners.get(conversationId)
    if (!managed) return false
    return managed.runner.stopBackgroundTask(taskId)
  }

  async interrupt(conversationId: string): Promise<void> {
    const managed = this.runners.get(conversationId)
    if (!managed) {
      this.setStatus(conversationId, 'idle')
      return
    }
    await managed.runner.interrupt()
  }

  /**
   * Arrête pour de bon une conversation que personne ne surveille : le tour en cours,
   * puis le process, travaux de fond et boucles compris.
   *
   * `interrupt` seul ne suffit pas à un tir planifié qui déborde : il rend la main au
   * CLI, dont un travail de fond ou une boucle continuerait de tourner sans limite.
   */
  async terminate(conversationId: string): Promise<void> {
    const managed = this.runners.get(conversationId)
    if (managed) {
      await managed.runner.interrupt().catch(() => undefined)
      this.expireOpenPrompts(conversationId)
      await this.stopRunner(conversationId)
    }
    // Le CLI n'a pas toujours eu le temps d'annoncer la fin du tour avant de mourir.
    const { status } = this.loadConversation(conversationId)
    if (status === 'running' || status === 'awaiting_input') this.setStatus(conversationId, 'interrupted')
  }

  /**
   * Répond à une sollicitation ouverte d'une session : permission, question, plan ou
   * élicitation. Faux si personne n'attend plus : la session s'est arrêtée, ou la
   * demande a déjà sa réponse. Le seul chemin de réponse, que le clic vienne de
   * l'interface, d'un appelant de l'API, d'un agent ou d'une échéance dépassée.
   *
   * `decidedBy` est l'id d'un compte (`permission_requests` référence `users.id`), ou
   * null quand personne n'a décidé.
   */
  async reply(conversationId: string, requestId: string, reply: TaskReplyBody, decidedBy: string | null): Promise<boolean> {
    const managed = this.runners.get(conversationId)
    if (!managed) return false
    const { runner } = managed
    let done: boolean
    switch (reply.kind) {
      case 'permission':
        done = await runner.resolvePermission(requestId, { decision: reply.decision, scope: reply.scope, decidedBy })
        break
      case 'question':
        done = await runner.answerQuestion(requestId, { status: reply.status, answers: reply.answers, decidedBy })
        break
      case 'plan':
        done = await runner.reviewPlan(requestId, { decision: reply.decision, followUpMode: reply.followUpMode, decidedBy })
        break
      case 'elicitation':
        done = await runner.resolveElicitation(requestId, { action: reply.action, content: reply.content, decidedBy })
        break
    }
    if (done) this.touch(conversationId)
    return done
  }

  hasPendingPermission(conversationId: string, requestId: string): boolean {
    const row = this.db
      .select({ id: permissionRequests.id })
      .from(permissionRequests)
      .where(
        and(
          eq(permissionRequests.id, requestId),
          eq(permissionRequests.conversationId, conversationId),
          // Une demande déjà tranchée n'est plus en attente : sans ce filtre, elle
          // passerait pour ouverte et l'appelant répondrait « expirée » à tort.
          eq(permissionRequests.status, 'pending'),
        ),
      )
      .get()
    return row !== undefined
  }

  /**
   * Reprend le titre proposé par le CLI, tant que ni l'utilisateur ni l'agent n'ont
   * nommé la session. Évite le « Nouvelle conversation » générique sans jamais écraser
   * un choix explicite.
   */
  private async adoptSuggestedTitle(conversationId: string): Promise<void> {
    const managed = this.runners.get(conversationId)
    if (!managed) return

    const conversation = this.db
      .select({
        title: conversations.title,
        titleSetByUser: conversations.titleSetByUser,
        titleSetByAgent: conversations.titleSetByAgent,
      })
      .from(conversations)
      .where(eq(conversations.id, conversationId))
      .get()
    if (!conversation || conversation.titleSetByUser || conversation.titleSetByAgent) return

    const title = await managed.runner.suggestedTitle()
    if (!title || title === conversation.title) return

    // Écriture conditionnelle : le résumé a pu arriver après un renommage.
    adoptSessionTitle(this.db, this.statusBus, conversationId, title, 'cli')
  }

  /**
   * Remplace les sentinelles `CLI_DEFAULT` d'une configuration par ce que son CLI annonce.
   * Un catalogue injoignable la laisse telle quelle : la relance réessaiera.
   */
  async resolveDefaults(config: AgentConfig): Promise<AgentConfig> {
    return this.registry.adapter(config.agent).resolveDefaults(config).catch(() => config)
  }

  /**
   * Recalcule la configuration d'un fil depuis ses niveaux (#120) et l'écrit si elle a
   * bougé. Le runner vivant n'est pas touché : il la reprendra à sa relance.
   */
  async refreshConfig(conversationId: string): Promise<ConversationRow> {
    return refreshConversationConfig(this.db, this.registry, this.loadConversation(conversationId))
  }

  /**
   * Applique la configuration relue en base. Le SDK sait changer modèle, effort et
   * mode de permission à chaud, donc la session garde son contexte ; on ne retombe
   * sur l'arrêt du runner (et la reprise au message suivant) que si le CLI refuse.
   *
   * Le cas connu est `bypassPermissions`, que Claude Code ne règle qu'au lancement, dans
   * les deux sens. Y entrer échoue franchement : `set_permission_mode` répond « the
   * session was not launched with --dangerously-skip-permissions ». En sortir est tout
   * aussi impossible mais réussit en apparence, d'où le refus explicite du runner. Le
   * redémarrage attend la fin du tour, parce que couper là perd le travail en cours pour
   * un réglage qui vaut pour la suite.
   */
  async reloadConfig(conversationId: string): Promise<void> {
    const managed = this.runners.get(conversationId)
    if (!managed) return

    const conversation = this.loadConversation(conversationId)
    const config = parseAgentConfig(conversation.config)

    let applied = false
    let reason: string | null = null
    try {
      applied = await managed.runner.applyConfig(config)
      if (!applied) reason = 'the CLI cannot apply this change live'
    } catch (err) {
      reason = errorMessage(err)
    }
    if (applied) {
      // Un réglage revenu à une valeur applicable à chaud annule le redémarrage promis :
      // le laisser armé relancerait la session en fin de tour pour rien.
      managed.pendingRestart = null
      return
    }

    if (this.isBusy(conversationId)) {
      managed.pendingRestart = reason
      this.log.append(conversationId, {
        type: 'error',
        code: 'config_restart_deferred',
        message: 'This setting requires restarting the session: it will take effect at the end of the turn.',
        recoverable: true,
      })
      return
    }

    await this.restartForConfig(conversationId, reason)
  }

  /**
   * Fait relire la bibliothèque de skills aux sessions ouvertes qu'une écriture concerne :
   * toutes pour la portée globale (`null`), celles du projet sinon.
   *
   * Sans attendre et sans échouer : l'écriture a réussi, et une session qui ne recharge
   * pas verra le changement à sa prochaine reprise.
   */
  reloadSkillLibrary(projectId: string | null): void {
    for (const [conversationId, managed] of this.runners) {
      if (projectId !== null) {
        const row = this.db
          .select({ projectId: conversations.projectId })
          .from(conversations)
          .where(eq(conversations.id, conversationId))
          .get()
        if (row?.projectId !== projectId) continue
      }
      managed.runner.reloadSkillLibrary().catch((err: unknown) => {
        process.stderr.write(
          `[skills ${conversationId}] rechargement impossible : ${errorMessage(err)}\n`,
        )
      })
    }
  }

  /**
   * Arrête le runner pour qu'il reparte avec la configuration à jour.
   *
   * Le repli est visible dans le fil plutôt qu'avalé : redémarrer la session a un coût
   * réel (contexte rechargé) et l'utilisateur doit savoir pourquoi.
   */
  private async restartForConfig(conversationId: string, reason: string | null): Promise<void> {
    // La file survit : le prochain envoi la trouvera, et `deliver` démarrera un runner
    // neuf qui lira la configuration à jour. Expirer les messages ici les perdrait pour
    // un redémarrage qui, lui, ne perd rien.
    await this.stopRunner(conversationId, { keepQueue: true })
    this.log.append(conversationId, {
      type: 'error',
      code: 'config_applied_by_restart',
      message: `Settings applied by restarting the session (${reason ?? 'no reason given'}).`,
      recoverable: true,
    })
    this.setStatus(conversationId, 'idle')
  }

  /**
   * Arrête le runner d'une conversation, s'il tourne, et dit s'il a bien été libéré.
   *
   * Utilisé par la resynchronisation depuis le transcript CLI : un process encore
   * chaud garde en mémoire un contexte qui ignore les tours faits au CLI, alors
   * qu'une reprise repart du fichier, qui a tout.
   *
   * Refuse tant qu'un tour est en cours. L'appelant vérifie le statut avant de lire le
   * transcript sur disque, mais un tour peut démarrer entre les deux : couper là perd
   * le tour, et fait écrire au CLI un `[Request interrupted by user]` que la
   * resynchronisation suivante relit comme un message. C'est le direct qui fait foi.
   */
  async releaseRunner(conversationId: string): Promise<boolean> {
    if (this.isBusy(conversationId)) return false

    await this.stopRunner(conversationId)
    return true
  }

  /**
   * `keepQueue` sert au redémarrage volontaire, où un runner neuf reprend juste après :
   * la file y garde un sens. Partout ailleurs l'arrêt est un point final.
   */
  private async stopRunner(
    conversationId: string,
    { keepQueue = false }: { keepQueue?: boolean } = {},
  ): Promise<void> {
    const managed = this.runners.get(conversationId)
    if (!managed) return

    // Les messages en attente ne partiront pas : le runner s'arrête. Les laisser en
    // file les rendrait invisiblement perdus au prochain message.
    if (!keepQueue) {
      for (const entry of this.queues.get(conversationId) ?? []) {
        this.log.append(conversationId, {
          type: 'message.dequeued',
          queueId: entry.queueId,
          reason: 'expired',
        })
      }
      this.queues.delete(conversationId)
    }

    this.runners.delete(conversationId)
    this.clearActivity(conversationId)
    if (managed.idleTimer) clearTimeout(managed.idleTimer)
    // Détachés avant l'arrêt, révoqués après : le CLI garde ses outils le temps de
    // s'arrêter, et un runner relancé entre-temps en reçoit d'autres.
    const revokeMcpTokens = this.mcpTokens.detach(conversationId)
    await managed.runner.stop()
    await managed.environment.close().catch((err) => {
      serverLog().warn({ err, conversationId }, "sessions : fermeture de l'environnement impossible")
    })
    revokeMcpTokens()
    // Après l'arrêt : le CLI ne publiera plus de liste par-dessus celle qu'on écrit, et
    // l'écriture est synchrone, donc elle tient même quand le daemon s'arrête juste
    // derrière.
    this.closeDetachedWork(conversationId, managed.loops > 0)

    // Le statut ne bouge pas quand un runner expire : sans cette diffusion, l'UI
    // continuerait d'annoncer une session chaude qui n'existe plus.
    this.broadcastStatus(conversationId, managed.status, false)
  }

  /**
   * À l'arrêt du serveur. Les runners d'un hôte de runner ne sont pas arrêtés : ils
   * survivent au serveur, et le suivant les reprendra (ADR 0006). Leurs jetons MCP
   * restent valables pour la même raison.
   */
  async stopAll(): Promise<void> {
    const local: string[] = []
    for (const [conversationId, managed] of this.runners) {
      if (this.runnerHosts && managed.runner instanceof RemoteRunner) {
        if (managed.idleTimer) clearTimeout(managed.idleTimer)
        this.runners.delete(conversationId)
      } else {
        local.push(conversationId)
      }
    }
    await Promise.all(local.map((id) => this.stopRunner(id)))
    this.runnerHosts?.close()
  }

  /**
   * Ce que l'app de bureau doit savoir avant de quitter (D14) : les sessions qui
   * travaillent, selon la même règle que le délai d'inactivité (`reapIfIdle`), et
   * celles d'entre elles qu'un hôte de runner porte, qui survivront au serveur.
   */
  activity(): DesktopActivity {
    let working = 0
    let survivors = 0
    for (const [conversationId, managed] of this.runners) {
      if (!this.isWorking(conversationId, managed)) continue
      working++
      if (this.runnerHosts && managed.runner instanceof RemoteRunner) survivors++
    }
    return { working, survivors }
  }

  /**
   * « Arrêter » de l'app de bureau : chaque runner, ceux des hôtes compris, puis les
   * hôtes eux-mêmes, et ce qui en reste. Un runner qui ne répond pas à temps (un hôte
   * coupé) est laissé à l'arrêt de son hôte, qui suit.
   */
  async stopEverything(): Promise<DesktopStopResult> {
    const ids = [...this.runners.keys()]
    await Promise.all(
      ids.map((id) =>
        Promise.race([
          this.stopRunner(id).catch((err: unknown) => serverLog().warn({ err, conversationId: id }, 'sessions : arrêt impossible')),
          new Promise((resolve) => setTimeout(resolve, STOP_EVERYTHING_RUNNER_MS).unref()),
        ]),
      ),
    )
    const remaining = (await this.runnerHosts?.terminateAll()) ?? []
    return { stopped: ids.length, remaining }
  }

  activeCount(): number {
    return this.runners.size
  }
}

/** Une session Codex ou Grok sans compte de Solera connecté : rien sur quoi partir. */
function accountRequired(agent: 'codex' | 'grok'): HttpError {
  return conflict(
    'agent_account_required',
    'No {agent} account is connected: connect one in Settings › Agents to start this conversation.',
    { agent: agent === 'codex' ? 'Codex' : 'Grok' },
  )
}

/**
 * L'environnement du compte tel que le CLI le reçoit : `CODEX_HOME` et `GROK_HOME` sont
 * des dossiers de l'hôte, qu'il lit où il tourne (`pathInside`, #152).
 */
function accountEnvInside(accountEnv: Record<string, string>, environment: EnvironmentProvider): Record<string, string> {
  return Object.fromEntries(
    Object.entries(accountEnv).map(([name, value]) =>
      name === 'CODEX_HOME' || name === 'GROK_HOME' ? [name, environment.pathInside(value)] : [name, value],
    ),
  )
}

/** Ce que l'agent d'un arbre recréé doit savoir avant de reprendre (carte #304). */
function revivedNote(revived: RevivedWorktree): string {
  if (revived.reusedBranch) {
    return `Ton worktree avait disparu : Solera l'a recréé au même chemin, sur sa branche \`${revived.branch}\`, qui existait encore. Les fichiers ignorés par git (dépendances, builds, \`.env\`) ne sont plus là : réinstalle ce dont tu as besoin.`
  }
  return `Ton worktree a été retiré après la fusion de sa branche \`${revived.previousBranch}\` : ce travail est livré. Solera l'a recréé au même chemin, sur une branche neuve, \`${revived.branch}\`, partie de \`${revived.base ?? 'la branche par défaut'}\`. Les dépendances et les builds (\`node_modules\`, \`target/\`…) ne sont pas installés : réinstalle ce dont tu as besoin. Une suite à livrer passe par une nouvelle PR depuis cette branche.`
}
