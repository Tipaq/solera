import { existsSync } from 'node:fs'
import { join, sep } from 'node:path'
import compress from '@fastify/compress'
import cookie from '@fastify/cookie'
import multipart from '@fastify/multipart'
import fastifyStatic from '@fastify/static'
import Fastify, { type FastifyInstance } from 'fastify'
import type { SessionRelay } from '../sessions/session-relay.js'
import type { AgentRegistry } from '../agents/registry.js'
import { CliInstaller } from '../agents/cli-install.js'
import type { AttachmentStore } from '../attachments/store.js'
import type { CardClosure } from '../cards/close.js'
import type { IssueSources } from '../issues/service.js'
import type { EventLog } from '../events/event-log.js'
import type { PushService } from '../push/push-service.js'
import type { Notifications } from '../notifications/dispatcher.js'
import type { Decisions } from '../decisions/decisions.js'
import type { AgentRequests } from '../sessions/agent-requests.js'
import type { SessionManager } from '../sessions/session-manager.js'
import type { TerminalManager } from '../terminals/terminal-manager.js'
import { registerTerminalHub } from '../ws/terminal-hub.js'
import { registerWebSocketHub } from '../ws/hub.js'
import { MAX_ATTACHMENT_BYTES } from '@solera/protocol'
import type { AppContext } from './context.js'
import { registerErrorHandler } from './errors.js'
import { registerApiTokenRoutes } from './routes/api-tokens.js'
import { registerV1Routes } from './v1/index.js'
import type { Scheduler } from '../scheduler/scheduler.js'
import type { VaultIndex } from '../vault/index-service.js'
import type { TaskScheduler } from '../scheduler/task-scheduler.js'
import { registerScheduleRoutes } from './routes/schedules.js'
import { registerActionRoutes } from './routes/actions.js'
import type { ActionRunner } from '../actions/actions.js'
import type { WebhookService } from '../webhooks/service.js'
import { registerAgentLoginRoutes } from './routes/agent-login.js'
import { registerAgentRoutes } from './routes/agents.js'
import { registerMcpRoutes } from './routes/mcp.js'
import { registerInstructionRoutes } from './routes/instructions.js'
import { registerMemoryRoutes } from './routes/memory.js'
import { registerSkillLibraryRoutes } from './routes/skill-library.js'
import { registerSkillSourceRoutes } from './routes/skill-sources.js'
import { installSoleraSkills, versionRef } from '../skill-library/solera-skills.js'
import { SkillSources } from '../skill-library/sources.js'
import { CURRENT_VERSION } from '../update/version.js'
import { SkillLibrary } from '../skill-library/store.js'
import { registerSecretRoutes } from './routes/secrets.js'
import type { SecretStore } from '../secrets/store.js'
import { registerGitCredentialRoutes } from './routes/git-credentials.js'
import { registerClaudeAccountRoutes } from './routes/claude-accounts.js'
import type { ClaudeIdentify } from '../claude-accounts/identity.js'
import { registerCodexAccountRoutes } from './routes/codex-accounts.js'
import { registerGrokAccountRoutes } from './routes/grok-accounts.js'
import { CloneJobs } from '../clone-jobs.js'
import { RepoCatalog } from '../git-credential/catalog.js'
import { ForgeClient } from '../git-credential/forges.js'
import type { GitCredentialStore } from '../git-credential/store.js'
import type { ClaudeAccountStore } from '../claude-accounts/store.js'
import type { ClaudeLoginService } from '../claude-accounts/login.js'
import type { CodexAccountHomes } from '../codex-accounts/homes.js'
import type { CodexLoginService } from '../codex-accounts/login.js'
import type { CodexAccountStore } from '../codex-accounts/store.js'
import type { GrokAccountHomes } from '../grok-accounts/homes.js'
import type { GrokLoginService } from '../grok-accounts/login.js'
import type { GrokAccountStore } from '../grok-accounts/store.js'
import { registerAttachmentRoutes } from './routes/attachments.js'
import { registerArtifactRoutes } from './routes/artifacts.js'
import { ArtifactStore } from '../artifacts/store.js'
import { registerAuthRoutes } from './routes/auth.js'
import { registerAuthHooks } from './auth-hooks.js'
import { registerClaudeSessionRoutes } from './routes/claude-sessions.js'
import { registerCardRoutes } from './routes/cards.js'
import { registerCardRunRoutes } from './routes/card-runs.js'
import type { CardRuns } from '../card-runs/card-runs.js'
import { registerIssueRoutes } from './routes/issues.js'
import { registerConversationRoutes } from './routes/conversations.js'
import { registerSessionMessageRoutes } from './routes/session-messages.js'
import { registerFileRoutes } from './routes/files.js'
import { registerGitActionRoutes } from './routes/git-actions.js'
import { registerGitViewRoutes } from './routes/git-views.js'
import { registerJournalRoutes } from './routes/journal.js'
import { registerCheckpointRoutes } from './routes/checkpoints.js'
import { registerFsRoutes } from './routes/fs.js'
import { registerDesktopRoutes } from './routes/desktop.js'
import { registerHealthRoutes } from './routes/health.js'
import { registerPaletteRoutes } from './routes/palette.js'
import { registerProjectRoutes } from './routes/projects.js'
import { registerProjectBackgroundRoutes } from './routes/project-background.js'
import { registerPushRoutes } from './routes/push.js'
import { registerDecisionRoutes } from './routes/decisions.js'
import { registerSearchRoutes } from './routes/search.js'
import { registerSettingsRoutes } from './routes/settings.js'
import { registerSttRoutes } from './routes/stt.js'
import { registerSystemRoutes } from './routes/system.js'
import { registerServiceRoutes } from './routes/services.js'
import { registerTerminalRoutes } from './routes/terminals.js'
import { registerTreeRoutes } from './routes/tree.js'
import { registerVaultRoutes } from './routes/vault.js'
import { registerUserSettingsRoutes } from './routes/user-settings.js'
import { registerUserRoutes } from './routes/users.js'
import { registerWorktreeRoutes } from './routes/worktrees.js'
import { registerPullRequestRoutes } from './routes/pull-requests.js'
import { ghForge } from '../reviews/forge.js'
import { ProjectPullRequests, ghListPullRequests } from '../reviews/pull-requests.js'
import { registerWebRoutes } from './routes/web.js'
import { registerFrameGuard } from './frame-guard.js'
import { registerLocalOriginGuard } from './local-origin.js'
import { INSTANCE_PROFILE } from '../instance/profile.js'
import { registerDesignSystemRelay } from './routes/design-system-relay.js'
import type { StorybookSupervisor } from '../design-system/storybooks.js'
import type { WorktreeCleanup } from '../worktrees/cleanup.js'
import type { WorktreeStatusService } from '../worktrees/status-service.js'

export async function buildApp(
  ctx: AppContext,
  log: EventLog,
  sessions: SessionManager,
  registry: AgentRegistry,
  attachments: AttachmentStore,
  terminals: TerminalManager,
  push: PushService,
  secrets: SecretStore,
  gitCredentials: GitCredentialStore,
  claudeAccounts: ClaudeAccountStore,
  claudeLogin: ClaudeLoginService,
  claudeIdentify: ClaudeIdentify,
  codexAccounts: { store: CodexAccountStore; homes: CodexAccountHomes },
  codexLogin: CodexLoginService,
  grokAccounts: { store: GrokAccountStore; homes: GrokAccountHomes },
  grokLogin: GrokLoginService,
  webhooks: WebhookService,
  scheduler: Scheduler,
  relay: SessionRelay,
  tasks: TaskScheduler,
  vault: VaultIndex,
  storybooks: StorybookSupervisor,
  notifications: Notifications,
  decisions: Decisions,
  worktreeStatus: WorktreeStatusService,
  worktreeCleanup: WorktreeCleanup,
  actions: ActionRunner,
  cardClosure?: CardClosure,
  issues?: IssueSources,
  cardRuns?: CardRuns,
  pullRequests?: ProjectPullRequests,
  /** Les demandes des agents, que les outils MCP portés appellent sans passer par la table. */
  agentRequests?: AgentRequests,
): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: process.env.SOLERA_LOG_LEVEL ?? 'info',
      transport:
        process.env.NODE_ENV === 'production'
          ? undefined
          : { target: 'pino-pretty', options: { translateTime: 'HH:MM:ss', ignore: 'pid,hostname' } },
    },
    bodyLimit: 2 * 1024 * 1024,
    trustProxy: ctx.config.server.trustedProxies,
  })

  registerErrorHandler(app)
  registerFrameGuard(app)
  if (INSTANCE_PROFILE === 'desktop') registerLocalOriginGuard(app)

  /**
   * Rien ne compressait sur le chemin : ni Solera, ni le nginx qui le précède, dont le
   * `gzip_types` par défaut ne couvre que `text/html`. Une conversation longue relit son
   * journal en clair, 32 Mo pour la plus lourde, ce qui se voit surtout depuis
   * l'extérieur où la montante de la maison est le facteur limitant.
   *
   * Le niveau reste bas : le journal passe de 32 à 14 Mo dès le niveau 1, et monter à 6
   * ne gagne que 0,6 Mo pour le double de temps processeur, payé par le daemon qui porte
   * déjà les CLI.
   */
  await app.register(compress, { global: true, zlibOptions: { level: 1 }, threshold: 1024 })
  await app.register(cookie)
  await app.register(multipart, {
    limits: { files: 1, fileSize: MAX_ATTACHMENT_BYTES },
  })

  registerAuthHooks(app, ctx, sessions.mcpTokens)

  registerHealthRoutes(app, ctx.db)
  registerAuthRoutes(app, ctx)
  registerProjectRoutes(app, ctx, attachments, new CloneJobs(), terminals, registry, sessions.environments, sessions.statusBus)
  registerConversationRoutes(app, ctx, log, sessions, registry, attachments, webhooks, cardClosure)
  registerCheckpointRoutes(app, ctx, sessions)
  registerSessionMessageRoutes(app, ctx, relay)
  registerClaudeSessionRoutes(app, ctx, log, sessions, registry)
  registerFsRoutes(app)
  registerAgentRoutes(
    app,
    ctx,
    registry,
    new CliInstaller(ctx.config.paths.agents, (kind) => registry.find(kind)?.cli.invalidate()),
    claudeAccounts,
    codexAccounts,
    grokAccounts,
  )
  registerMcpRoutes(app, ctx)
  if (INSTANCE_PROFILE === 'desktop') registerDesktopRoutes(app, sessions)
  // Les sources lisent la bibliothèque pour installer, la bibliothèque lit leurs
  // catalogues pour signaler une mise à jour : les sources d'abord.
  const skillSources = new SkillSources(ctx.db, ctx.config.paths.skillSourcesCache)
  const skillLibrary = new SkillLibrary(
    ctx.db,
    ctx.config.paths.skillLibrary,
    (projectId) => sessions.reloadSkillLibrary(projectId),
    skillSources,
  )
  registerSkillLibraryRoutes(app, ctx, skillLibrary)
  registerInstructionRoutes(app, ctx)
  registerMemoryRoutes(app, ctx)
  registerSkillSourceRoutes(app, ctx, skillLibrary, skillSources)
  // Les skills de Solera, installés d'office au premier démarrage qui connaît leur source.
  // Sans l'attendre : le clone passe par le réseau. Seulement pour une version publiée :
  // sans tag (`dev`, les suites UI qui lancent `src/main.ts`), on clonerait `main` à
  // chaque base jetable, et un skill de `main` peut citer un outil que ce code n'a pas.
  if (ctx.config.skills.library && versionRef(CURRENT_VERSION)) {
    void installSoleraSkills(ctx.db, skillSources, skillLibrary)
      .then((skills) => {
        if (skills.length > 0) app.log.info({ skills }, 'skills de Solera installes')
      })
      .catch((err: unknown) => app.log.warn({ err }, 'skills de Solera non installes, nouvel essai au prochain demarrage'))
  }
  registerSecretRoutes(app, ctx, secrets)
  registerGitCredentialRoutes(app, gitCredentials, new RepoCatalog(), new ForgeClient())
  registerClaudeAccountRoutes(app, claudeAccounts, claudeLogin, claudeIdentify)
  registerCodexAccountRoutes(app, codexAccounts.store, codexLogin)
  registerGrokAccountRoutes(app, grokAccounts.store, grokLogin)
  registerAgentLoginRoutes(app, { claude: claudeLogin, codex: codexLogin, grok: grokLogin })
  registerWorktreeRoutes(app, ctx, terminals, worktreeStatus, worktreeCleanup)
  // Un jeton GitHub enregistré passe devant `gh`, comme pour la revue ; un jeton qui ne
  // se déchiffre plus laisse `gh` répondre avec le sien.
  const githubToken = (userId: string): string | undefined => {
    try {
      return gitCredentials.resolve(userId, 'github.com')?.token
    } catch {
      return undefined
    }
  }
  registerPullRequestRoutes(
    app,
    ctx,
    pullRequests ?? new ProjectPullRequests(ctx.db, ghListPullRequests, githubToken),
    { forge: ghForge, worktreeStatus, token: githubToken },
  )
  registerCardRoutes(app, ctx, attachments)
  if (cardRuns) registerCardRunRoutes(app, ctx, cardRuns)
  if (issues) registerIssueRoutes(app, ctx, issues)
  registerJournalRoutes(app, ctx)
  registerUserRoutes(app, ctx)
  registerApiTokenRoutes(app, ctx, registry)
  const artifacts = new ArtifactStore(ctx.db, ctx.config.paths.artifacts)
  registerV1Routes(app, ctx, log, sessions, registry, webhooks, agentRequests, artifacts)
  registerAttachmentRoutes(app, attachments, ctx)
  registerArtifactRoutes(app, artifacts, ctx)
  registerPushRoutes(app, push)
  registerDecisionRoutes(app, decisions)
  registerSearchRoutes(app, ctx)
  registerPaletteRoutes(app, ctx, skillLibrary)
  registerSettingsRoutes(app, ctx, scheduler, vault)
  const agentActions = registerScheduleRoutes(app, ctx, sessions, registry, tasks)
  registerActionRoutes(app, ctx, sessions, actions, agentActions)
  registerSttRoutes(app, ctx, secrets)
  registerUserSettingsRoutes(app, ctx, registry)
  registerSystemRoutes(app, ctx)
  registerServiceRoutes(app, ctx, sessions, terminals)
  registerProjectBackgroundRoutes(app, ctx, log)
  registerTreeRoutes(app, ctx)
  registerVaultRoutes(app, ctx, vault, log)
  registerWebRoutes(app)
  registerDesignSystemRelay(app, storybooks)
  registerFileRoutes(app, ctx)
  registerGitViewRoutes(app, ctx)
  registerGitActionRoutes(app, ctx, worktreeStatus)
  registerTerminalRoutes(app, ctx, sessions, terminals)
  await registerWebSocketHub(app, ctx, log, sessions, notifications)
  // Après le hub : c'est lui qui enregistre le plugin websocket dont dépendent le terminal
  // et la route des hôtes de runner. Déclarée avant, `{ websocket: true }` est ignoré sans
  // bruit : la route répond en HTTP et aucun hôte ne se connecte.
  sessions.registerRunnerHosts(app)
  registerTerminalHub(app, ctx, terminals)

  await registerWebClient(app, ctx)

  return app
}

/**
 * Le frontend buildé est servi en statique par le même process (pas de serveur Node
 * front). En développement, Vite sert l'UI et proxifie /api, donc dist/ est absent
 * et on se contente de répondre en JSON.
 */
async function registerWebClient(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const indexPath = join(ctx.config.paths.webRoot, 'index.html')
  const hasBuild = existsSync(indexPath)

  if (hasBuild) {
    await app.register(fastifyStatic, {
      root: ctx.config.paths.webRoot,
      index: false,
      // Le cache-control intégré du plugin écraserait celui posé par setHeaders.
      cacheControl: false,
      /**
       * Seuls les fichiers de `assets/` portent un hash dans leur nom : eux seuls
       * peuvent être figés. Tout le reste (index.html, sw.js, manifest, icônes) garde
       * un nom stable, et un cache immutable y empêcherait toute mise à jour, service
       * worker compris.
       */
      setHeaders: (res, path) => {
        const hashed = path.includes(`${sep}assets${sep}`)
        res.setHeader(
          'cache-control',
          hashed ? 'public, max-age=31536000, immutable' : 'no-cache',
        )
      },
    })

    // Sans index, le plugin statique répond 403 sur la racine au lieu de la déléguer.
    app.get('/', (_request, reply) => reply.sendFile('index.html'))
  }

  app.setNotFoundHandler((request, reply) => {
    const path = request.url.split('?')[0] ?? request.url
    // Un asset manquant doit répondre 404, pas du HTML : sinon le navigateur remonte
    // une erreur de type MIME au lieu du vrai problème.
    const looksLikeAsset = /\.[a-z0-9]+$/i.test(path)

    if (path.startsWith('/api/') || looksLikeAsset || !hasBuild) {
      return reply.status(404).send({ error: { code: 'not_found', message: 'Route inconnue.' } })
    }
    // Repli SPA : react-router gère les routes côté client.
    return reply.sendFile('index.html')
  })
}
