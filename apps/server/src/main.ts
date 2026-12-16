import { join } from 'node:path'
import { mkdirSync } from 'node:fs'
import { openDatabase, projects } from '@solera/db'
import { eq } from 'drizzle-orm'
import { UNKNOWN_AUTH } from './agents/auth.js'
import { createAgentRegistry } from './agents/registry.js'
import { purgeIdempotencyKeys } from './auth/api-tokens.js'
import { bindServerLog } from './logger.js'
import { WebhookService } from './webhooks/service.js'
import { ReplyTimeouts } from './sessions/reply-timeouts.js'
import { purgeExpiredSessions } from './auth/sessions.js'
import { loadConfig } from './config.js'
import { AttachmentStore } from './attachments/store.js'
import { ActionRunner } from './actions/actions.js'
import { CommandScheduler } from './actions/scheduled.js'
import { EventLog } from './events/event-log.js'
import { buildApp } from './http/app.js'
import { listenForAgents, listenForRunners } from './http/agent-listener.js'
import { registerServerMetrics } from './metrics/collect.js'
import { runnerHostLogLinesDropped } from './runner-hosts/log-intake.js'
import { listenForMetrics } from './metrics/listener.js'
import { readMemoryBudget } from './platform/memory.js'
import { announceToLauncher, openDesktopSession, scrubLauncherEnv } from './instance/desktop.js'
import { INSTANCE_PROFILE } from './instance/profile.js'
import { migrationsFolder, runPendingMigrations } from './migrations.js'
import { PushService } from './push/push-service.js'
import { Notifications } from './notifications/dispatcher.js'
import { Decisions } from './decisions/decisions.js'
import { registerMaintenanceJobs } from './scheduler/jobs.js'
import { Scheduler } from './scheduler/scheduler.js'
import { TaskScheduler } from './scheduler/task-scheduler.js'
import { AgentRequests } from './sessions/agent-requests.js'
import { CardRuns } from './card-runs/card-runs.js'
import { SessionRelay } from './sessions/session-relay.js'
import { GitCredentialStore } from './git-credential/store.js'
import { ghForge } from './reviews/forge.js'
import { IssueSources } from './issues/service.js'
import { githubIssues } from './issues/github.js'
import { CardClosure } from './cards/close.js'
import { installCredentialLauncher } from './git-credential/helper.js'
import { upgradeCredentialHelpers } from './git-credential/migrate.js'
import { ClaudeAccountStore } from './claude-accounts/store.js'
import { ClaudeLoginService } from './claude-accounts/login.js'
import { ClaudeAccountGauges } from './claude-accounts/gauges.js'
import { backfillClaudeEmails, checkGauges, claudeIdentity } from './claude-accounts/identity.js'
import { CodexAccountHomes } from './codex-accounts/homes.js'
import { CodexLoginService } from './codex-accounts/login.js'
import { CodexAccountStore } from './codex-accounts/store.js'
import { GrokAccountHomes } from './grok-accounts/homes.js'
import { GrokLoginService } from './grok-accounts/login.js'
import { GrokAccountStore } from './grok-accounts/store.js'
import { loadOrCreateKey } from './secrets/cipher.js'
import { SecretStore } from './secrets/store.js'
import { SessionManager } from './sessions/session-manager.js'
import { TerminalManager } from './terminals/terminal-manager.js'
import { linkedDesignSystems, StorybookSupervisor } from './design-system/storybooks.js'
import { VaultIndex } from './vault/index-service.js'
import { backfillCommandPaths } from './worktrees/backfill.js'
import { backfillConfigLayers } from './conversations/config-backfill.js'
import { migrateSubtasksToCards } from './cards/subtask-migration.js'
import { WorktreeCleanup } from './worktrees/cleanup.js'
import { watchMergedCards } from './worktrees/merged-cards.js'
import { ReleaseHolds, watchMergedWorktrees } from './worktrees/release-merged.js'
import { WorktreeStatusService } from './worktrees/status-service.js'
import { ProjectPullRequests, ghListPullRequests } from './reviews/pull-requests.js'
import { leaveTheHost } from './environments/kubernetes/leave-host.js'
import { PodEnvironment } from './environments/kubernetes/environment.js'
import { agentCwd } from './workspace.js'
import { RunnerHosts } from './runner-hosts/registry.js'
import { detachedLauncher, runnerConnectUrl, runnerHostEntry, runnerHostRouting } from './runner-hosts/launcher.js'
import { ConfinedRunnerHosts } from './runner-hosts/confined.js'
import { ContainerRunnerHosts, HostedDevcontainer } from './environments/devcontainer/hosted.js'
import { machineAddressOf, soleraUrlOnMachine } from './instance/agent-url.js'

async function main(): Promise<void> {
  const config = loadConfig()
  if (INSTANCE_PROFILE === 'desktop') scrubLauncherEnv()
  for (const dir of [config.paths.attachments, config.paths.worktrees, config.paths.logs]) {
    mkdirSync(dir, { recursive: true })
  }

  const { db, sqlite } = openDatabase(config.paths.database)
  runPendingMigrations(db, migrationsFolder())
  backfillCommandPaths(db)
  // L'héritage vivant (#120) : les copies complètes deviennent des écarts, sans perte.
  backfillConfigLayers(db)
  // Tout-cartes (#450) : les cases `- [ ]` des descriptions deviennent des sous-cartes.
  const subtaskMigration = migrateSubtasksToCards(db)
  await purgeExpiredSessions(db)
  purgeIdempotencyKeys(db)

  const log = new EventLog(db)
  // Partagé entre le gestionnaire de sessions et les routes : les adaptateurs portent
  // les caches de catalogue et de quota, qui ne doivent exister qu'une fois.
  const registry = createAgentRegistry(config)
  // L'aperçu de consommation survit au redémarrage par les signaux des derniers tours.
  registry.usageLedger.seed(db)
  // La clé vit à côté de la base, pas dedans : c'est ce qui fait qu'une base copiée
  // seule ne livre pas les secrets qu'elle contient.
  const encryptionKey = loadOrCreateKey(config.paths.secretKey)
  const secrets = new SecretStore(db, encryptionKey)
  const gitCredentials = new GitCredentialStore(db, encryptionKey)
  const claudeGauges = new ClaudeAccountGauges(config.paths.claudeAccounts)
  const claudeAccounts = new ClaudeAccountStore(db, encryptionKey, claudeGauges)
  // La connexion guidée pilote le CLI, résolu comme pour les conversations.
  // La relecture forcée de la connexion du CLI : elle confirme une connexion menée depuis
  // l'interface, et rafraîchit le cache que sert `/api/agents/auth`.
  const cliAuth = (agent: 'claude' | 'codex') => () => registry.adapter(agent).auth?.(true) ?? Promise.resolve(UNKNOWN_AUTH)
  const claudeIdentify = claudeIdentity(registry.adapter('claude').cli)
  const claudeLogin = new ClaudeLoginService(claudeAccounts, registry.adapter('claude').cli, claudeGauges, cliAuth('claude'), claudeIdentify)

  const codexAccounts = { store: new CodexAccountStore(db), homes: new CodexAccountHomes(config.paths.codexAccounts) }
  // La connexion d'un compte Codex lance l'app-server du CLI, résolu comme pour les
  // conversations : le binaire que Solera gère passe avant celui du PATH.
  const codexLogin = new CodexLoginService(codexAccounts.homes, codexAccounts.store, registry.adapter('codex').cli, cliAuth('codex'))
  const grokAccounts = { store: new GrokAccountStore(db), homes: new GrokAccountHomes(config.paths.grokAccounts) }
  const grokLogin = new GrokLoginService(grokAccounts.homes, grokAccounts.store, registry.adapter('grok').cli)
  const sessions = new SessionManager(db, log, config, registry, secrets, claudeAccounts, codexAccounts, grokAccounts)
  const storybooks = new StorybookSupervisor({
    directory: config.paths.designSystems,
    prototypesDirectory: config.paths.prototypes,
    inUse: (path) => sessions.designSystemInUse(path),
    linked: () => linkedDesignSystems(db),
  })
  sessions.setStorybooks(storybooks)
  // Le MCP d'une session `sealed` sur l'hôte se joint par IP (#753) : un `server.host`
  // qui ne se résout pas arrête le démarrage ici, en le disant.
  sessions.setMachineAddress(await machineAddressOf(config.server.host))
  // Les runners hors du serveur (ADR 0006) : ceux de la machine si la configuration le
  // demande ; ceux des pods (#652) et des dev containers (#653) toujours, l'hôte y portant
  // tous leurs processus.
  const containerHosts = sessions.environments.devcontainers?.runnerHosts ?? null
  // Les sessions confinées de la machine ont chacune le leur, sous srt (#732), quand les
  // runners quittent le serveur et que l'hôte est construit : sous tsx, ses sources et
  // leurs `node_modules` ne sont pas lisibles d'un bac à sable.
  const confinedHosts =
    config.runners.host && runnerHostEntry().endsWith('.js') ? new ConfinedRunnerHosts(config.paths.runnerHosts) : null
  const runnerHosts = new RunnerHosts({
    db,
    journal: log,
    ...runnerHostRouting({
      machineUrl: runnerConnectUrl(soleraUrlOnMachine(config.server)),
      launchMachine: detachedLauncher(config.paths.runnerHosts),
      podUrl: sessions.environments.pods?.runnerUrl ?? null,
      containers: containerHosts && {
        handles: (key) => ContainerRunnerHosts.handles(key),
        connectUrl: (key) => containerHosts.connectUrl(key),
        launch: (key, boot) => containerHosts.launch(key, boot),
        alive: (key) => containerHosts.alive(key),
      },
      confined: confinedHosts && {
        handles: (key) => ConfinedRunnerHosts.handles(key),
        launch: (key, boot) => confinedHosts.launch(key, boot),
      },
    }),
    spoolDir: join(config.paths.runnerHosts, 'spool'),
    orphanMs: config.runners.orphanHours * 3_600_000,
    log: (line) => console.info(`[runner-hosts] ${line}`),
  })
  sessions.setRunnerHosts(runnerHosts)
  sessions.environments.devcontainers?.useRunnerHosts(runnerHosts)
  if (confinedHosts) {
    confinedHosts.useRunnerHosts(runnerHosts)
    sessions.environments.useConfinedRunnerHosts(confinedHosts)
  }
  const attachments = new AttachmentStore(db, config.paths.attachments)
  const terminals = new TerminalManager(config)
  // Boutons des projets : commandes jouées dans un terminal ou une unité systemd.
  const actions = new ActionRunner(db, config, terminals, sessions.environments, undefined, (id) => sessions.runnerEnvironment(id))
  // Un pod de projet sans session ni terminal s'arrête au bout de son délai (#741). Les
  // actions et les services lancés par l'utilisateur y tournent dans un terminal.
  sessions.environments.pods?.stopWhenIdle(
    (podName) =>
      sessions.liveEnvironments().some((session) => PodEnvironment.runsIn(session.environment, podName)) ||
      terminals.live().some((terminal) => PodEnvironment.runsIn(terminal.environment, podName)),
    (projectId) => db.select({ workspacePath: projects.workspacePath }).from(projects).where(eq(projects.id, projectId)).get()?.workspacePath ?? null,
  )
  // Hors cluster, de même pour le dev container Docker d'un projet (#744).
  if (!sessions.environments.pods) {
    sessions.environments.devcontainers?.stopWhenIdle(
      (containerId) =>
        sessions.liveEnvironments().some((session) => HostedDevcontainer.runsIn(session.environment, containerId)) ||
        terminals.live().some((terminal) => HostedDevcontainer.runsIn(terminal.environment, containerId)),
      () => db.select({ id: projects.id, workspacePath: projects.workspacePath }).from(projects).all(),
    )
  }
  // Dans un cluster, plus rien ne tourne dans le pod de Solera (#408) : avant la reprise des sessions.
  if (sessions.environments.pods) {
    const left = await leaveTheHost(db, config.paths, (conversation) => {
      try {
        return agentCwd(db, config, conversation)
      } catch {
        return null
      }
    })
    if (left.projects + left.conversations > 0) {
      console.info(
        `[environments] ${left.projects} projet(s) et ${left.conversations} session(s) passé(s) de la machine au dev container, ${left.transcripts} transcript(s) copié(s)`,
      )
    }
    if (left.withoutClaudeAccount.length > 0) {
      console.warn(
        `[environments] ${left.withoutClaudeAccount.length} session(s) Claude sans compte de Solera, refusée(s) dans leur pod tant qu'on ne leur en choisit pas un : ${left.withoutClaudeAccount.join(', ')}`,
      )
    }
  }
  const recovered = sessions.recoverInterrupted()
  await sessions.prepareReclaimed()
  const webhooks = new WebhookService(db, log, config.server.publicUrl)
  // Une demande sans réponse dans une session seule est refusée au bout du délai, et le
  // run s'arrête (D15, #687) ; les tâches de l'API y gardent l'échéance de leur appelant.
  const replyTimeouts = new ReplyTimeouts(db, log, sessions)
  // Construit avant l'application, dont les routes remettent ou écartent un message
  // retenu, mais démarré après elle, faute de logger avant.
  const relay = new SessionRelay(db, sessions, log)
  // Tâches planifiées par l'utilisateur ou par un agent, tirées dans des sessions neuves.
  const tasks = new TaskScheduler({ db, config }, sessions, registry, log)
  // Les commandes planifiées, tirées dans la même passe, détachées de tout terminal.
  // Après l'`ActionRunner`, qui clôt au démarrage les passages qu'un arrêt a emportés.
  // Un service planifié démarre et s'arrête par l'`ActionRunner`, comme d'un clic.
  const scheduledCommands = new CommandScheduler(db, config, sessions.environments, { services: actions })
  tasks.setCommands(scheduledCommands)

  // Les fichiers téléversés puis jamais envoyés s'accumuleraient sinon sans limite.
  const orphans = await attachments.purgeOrphans()

  const push = new PushService(db, config.paths.vapidKeys, config.server.publicUrl)
  // Toast sur l'appareil où l'application est visible, notification système ailleurs ;
  // le hub WebSocket lui dira qui regarde quoi.
  const notifications = new Notifications(db, push)
  sessions.setNotifier(notifications)
  scheduledCommands.setNotifications(notifications)
  // Les décisions que les sessions demandent : déposées et échues par le balayage des
  // demandes d'agent, tranchées par la route. Elles notifient par l'aiguillage.
  const decisions = new Decisions({ db, config }, log, sessions.statusBus, notifications)
  // Un jeton qui ne se déchiffre plus ne doit pas empêcher la revue : `gh` a le sien.
  const githubToken = (userId: string) => {
    try {
      return gitCredentials.resolve(userId, 'github.com')?.token
    } catch {
      return undefined
    }
  }
  // Le proxy d'une session `sealed` pose ce jeton à sa place sur GitHub (#774).
  sessions.setGitHubToken(githubToken)
  // Les PR du projet, lues une fois par minute : les badges de l'Activité, et l'état des
  // worktrees qui y reconnaît une branche fusionnée par squash (#126).
  const pullRequests = new ProjectPullRequests(db, ghListPullRequests, githubToken)
  // L'avancement des worktrees, par projet, invalidé à chaque fin de tour.
  const worktreeStatus = new WorktreeStatusService(db, log, pullRequests.merged)
  // Nettoyer un chantier ferme ses terminaux et range ses sessions. C'est un geste de la
  // vue Chantiers : une fusion ne le propose plus dans « À décider », réservé à ce qu'un
  // agent demande à une personne, et les propositions d'avant sont retirées ici.
  const worktreeCleanup = new WorktreeCleanup(db, config.paths.processOrigins, worktreeStatus, terminals, sessions)
  tasks.setCleanup(worktreeCleanup)
  decisions.retireWorktreeProposals()
  decisions.retireReviewDecisions()
  // Une fusion détectée passe en « Terminé » les cartes des sessions qui vivaient dans l'arbre.
  watchMergedCards(db, worktreeStatus)
  // Et l'arbre fusionné est retiré, ses sessions gardées : leur prochain message le recrée (#304).
  // Celui où il reste du travail est gardé, et la liste des worktrees dit pourquoi (#316).
  const releaseHolds = new ReleaseHolds()
  worktreeStatus.setHolds(releaseHolds)
  watchMergedWorktrees(db, worktreeStatus, worktreeCleanup, config.paths.worktrees, {
    occupants: (path) => worktreeCleanup.occupants(path),
    queued: (conversationId) => sessions.queuedCount(conversationId),
  }, releaseHolds)
  // Lancements, cartes, projets, rangements et décisions demandés par les agents, par le
  // serveur MCP.
  // Clore une carte finie (#69) : l'agent le propose, le clic archive ses sessions, retire
  // ses worktrees et supprime ses branches fusionnées.
  const cardClosure = new CardClosure(db, worktreeStatus, worktreeCleanup, ghForge, githubToken)
  // Les issues de GitHub qui entrent dans le board, et l'état des cartes qui en repart (#84).
  const issueSources = new IssueSources(db, { github: githubIssues }, githubToken)
  const agentRequests = new AgentRequests({ db, config }, sessions, registry, log, decisions, worktreeStatus, actions, {
    forge: ghForge,
    notifications,
    token: githubToken,
    closure: cardClosure,
  })
  // Les jalons lancés (#72) : leurs cartes partent en sessions dans l'ordre de leurs liens
  // « bloque ». Construit avant l'application, qui expose ses routes, démarré après elle.
  const cardRuns = new CardRuns({ db, config }, sessions, registry, notifications)
  // Construit avant l'application, qui expose la route capable de le reprogrammer, mais
  // démarré après elle, faute de logger avant.
  const scheduler = new Scheduler()
  // L'index du vault : construit avant l'application, qui expose ses routes, et
  // rattrapé après elle, faute de logger avant.
  const vault = new VaultIndex(db, config)
  const app = await buildApp(
    { db, config },
    log,
    sessions,
    registry,
    attachments,
    terminals,
    push,
    secrets,
    gitCredentials,
    claudeAccounts,
    claudeLogin,
    claudeIdentify,
    codexAccounts,
    codexLogin,
    grokAccounts,
    grokLogin,
    webhooks,
    scheduler,
    relay,
    tasks,
    vault,
    storybooks,
    notifications,
    decisions,
    worktreeStatus,
    worktreeCleanup,
    actions,
    cardClosure,
    issueSources,
    cardRuns,
    pullRequests,
    agentRequests,
  )
  bindServerLog(app.log)
  push.setLogger(app.log)
  if (orphans > 0) app.log.info({ orphans }, 'pieces jointes orphelines supprimees')
  if (subtaskMigration?.failed.length) app.log.error(subtaskMigration, 'sous-taches en cases : des cartes n ont pas migre, retentees au prochain demarrage')
  else if (subtaskMigration) app.log.info(subtaskMigration, 'sous-taches en cases devenues des sous-cartes')
  // Les comptes Claude d'avant les adresses retrouvent la leur sans retarder le démarrage,
  // puis les jauges qui mènent à une autre adresse sont retirées, à refaire.
  void backfillClaudeEmails(claudeAccounts, claudeIdentify)
    .then(async (found) => {
      if (found > 0) app.log.info({ found }, 'adresse retrouvee pour des comptes Claude')
      const removed = await checkGauges(claudeAccounts, claudeIdentify)
      if (removed.length > 0) app.log.warn({ accounts: removed }, 'jauges Claude d une autre adresse retirees')
    })
    .catch((err: unknown) => app.log.warn({ err }, 'adresses des comptes Claude non retrouvees'))
  if (recovered.length > 0) {
    app.log.info({ recovered: recovered.length }, 'conversations marquees interrompues apres redemarrage')
  }
  // Après buildApp pour que le logger existe, avant listen pour ne rien manquer :
  // chaque tâche d'API tuée par le redémarrage doit le dire à son appelant.
  webhooks.start()
  webhooks.sessionEnded(recovered)
  replyTimeouts.start()

  registerMaintenanceJobs(scheduler, { db, attachments, log: app.log, config })
  scheduler.start(app.log)
  // Après `recoverInterrupted` : les statuts lus pour choisir entre inflexion et relance
  // doivent décrire les runners de ce process, pas ceux du précédent.
  relay.start(app.log)
  agentRequests.start(app.log)
  // Après `recoverInterrupted` : une session coupée par le redémarrage doit se lire
  // interrompue, et bloquer sa carte, plutôt que de compter comme au travail.
  cardRuns.start(app.log)
  issueSources.start(app.log)
  // Après `recoverInterrupted` aussi : un tir coupé par le redémarrage doit se lire
  // « interrompu », pas « en cours » jusqu'à sa durée maximale.
  scheduledCommands.setLogger(app.log)
  tasks.start(app.log)

  /**
   * Le rattrapage de l'index du vault, lancé sans l'attendre.
   *
   * Le vault se modifie ailleurs — un autre éditeur, le téléphone — et c'est au
   * démarrage qu'on rattrape : `git diff` entre le commit que l'index reflète et
   * `HEAD` dit exactement ce qui a bougé. Rien ne doit en dépendre pour écouter : un
   * index en retard rend des faits en retard, un serveur qui n'écoute pas ne rend
   * rien du tout.
   */
  void vault
    .sync()
    .then((run) => {
      if (run.skipped === undefined) {
        app.log.info({ indexed: run.indexed, removed: run.removed, full: run.full }, 'index du vault a jour')
      }
    })
    .catch((err: unknown) => {
      app.log.error({ err }, 'indexation du vault en echec')
    })

  await app.listen({ host: config.server.host, port: config.server.port })
  const agentServer = config.server.agentPort
    ? await listenForAgents(app, config.server.host, config.server.agentPort, [
        sessions.environments.pods?.credentials,
        sessions.environments.devcontainers?.credentials,
      ])
    : null
  const runnerServer = config.server.runnerPort ? await listenForRunners(app, config.server.host, config.server.runnerPort) : null
  let metricsServer: Awaited<ReturnType<typeof listenForMetrics>> | null = null
  if (config.server.metricsPort) {
    const pods = sessions.environments.pods
    registerServerMetrics({
      runners: () => sessions.metricsSnapshot(),
      pendingFragments: () => log.pendingFragments(),
      hostLogLinesDropped: runnerHostLogLinesDropped,
      serverMemory: () => readMemoryBudget(),
      podMemory: pods ? (pod) => pods.usage(pod) : undefined,
      ready: () => app.readiness.check().ready,
    })
    metricsServer = await listenForMetrics(config.server.host, config.server.metricsPort)
  }
  // Sous Linux natif, un dev container joint ce serveur par la passerelle de son réseau
  // Docker : il y écoutera aussi, au même port, quand un conteneur en aura besoin.
  sessions.environments.devcontainers?.serve(app.server)
  // Les hôtes de runner des dev containers `sealed`, à la passerelle de leur réseau interne (#740).
  sessions.environments.devcontainers?.useRunnerListener((host) => listenForRunners(app, host, 0))
  // Les conteneurs de sessions confinées qu'un arrêt brutal aurait laissés (#145).
  void sessions.environments.devcontainers?.sweep()

  // L'application de bureau attend cette annonce pour ouvrir sa fenêtre : le serveur
  // répond déjà, et la session de l'utilisateur est prête à poser en cookie.
  if (INSTANCE_PROFILE === 'desktop') {
    const address = app.server.address()
    const port = typeof address === 'object' && address ? address.port : config.server.port
    announceToLauncher({ port, session: await openDesktopSession(db), cookie: config.sessionCookie })
  }

  // Le lanceur du helper git décrit le Node et la release de ce process : réécrit à
  // chaque démarrage, il suit les mises à jour sans que les dépôts clonés aient à changer.
  // Puis les dépôts clonés avant lui passent au lanceur. Après listen et sans l'attendre :
  // un git par projet n'a pas à retarder l'ouverture du serveur.
  try {
    installCredentialLauncher(config.paths)
    const workspaces = db.select({ path: projects.workspacePath }).from(projects).all().map((row) => row.path)
    upgradeCredentialHelpers(workspaces, config.paths)
      .then((upgraded) => {
        if (upgraded.length > 0) app.log.info({ repos: upgraded }, 'helper git des depots clones mis a jour')
      })
      .catch((err: unknown) => app.log.warn({ err }, 'mise a jour du helper git des depots impossible'))
  } catch (err) {
    // Installation incomplète (pas de `.mjs`) : le serveur sert quand même, sans helper.
    app.log.warn({ err }, 'lanceur du helper git non installe')
  }

  // Deux demandes d'arrêt peuvent se croiser (un signal, puis l'app de bureau qui ferme
  // l'entrée standard) : la seconde ne doit pas refermer ce que la première a fermé.
  let stopping = false
  const shutdown = async (signal: string) => {
    if (stopping) return
    stopping = true
    app.log.info({ signal }, 'arrêt en cours')
    // La readiness échoue dès maintenant : le Service cesse d'envoyer du trafic pendant
    // que les sessions s'arrêtent.
    app.readiness.drain()
    // Avant stopAll, qui expire les sollicitations : les statuts disent encore ce qui
    // était en vol, et les livraisons persistées partiront au prochain démarrage.
    webhooks.shutdownFlush()
    webhooks.stop()
    replyTimeouts.stop()
    scheduler.stop()
    relay.stop()
    agentRequests.stop()
    tasks.stop()
    await sessions.stopAll()
    await terminals.shutdown()
    storybooks.shutdown()
    agentServer?.close()
    runnerServer?.close()
    metricsServer?.close()
    await app.close()
    // Les derniers fragments de flux encore en tampon, avant que la base se ferme.
    log.flush()
    sqlite.close()
    process.exit(0)
  }
  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  // L'app de bureau demande l'arrêt en fermant l'entrée standard : sous Windows, il n'y a
  // pas de signal à envoyer, et tuer le serveur laisserait les CLI des sessions orphelins.
  // L'entrée se ferme aussi quand l'app disparaît sans prévenir : le serveur part avec elle.
  // Tuée, l'app peut laisser un tube rompu plutôt qu'une fin propre, d'où `close` et
  // `error` en plus de `end`.
  if (INSTANCE_PROFILE === 'desktop') {
    for (const event of ['end', 'close', 'error'] as const) {
      process.stdin.once(event, () => void shutdown('launcher'))
    }
    process.stdin.resume()
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
