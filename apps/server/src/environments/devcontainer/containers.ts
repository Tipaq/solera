import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import type { Server as HttpServer } from 'node:http'
import { lookup } from 'node:dns/promises'
import { isIP, type AddressInfo, type Server as NetServer } from 'node:net'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import {
  DEVCONTAINER_ENVIRONMENT,
  DEVCONTAINER_WORKSPACE_ENVIRONMENT,
  type AgentKind,
  type ExecutionEnvironment,
  type ForwardedPortDto,
} from '@solera/protocol'
import type { Config, Paths } from '../../config.js'
import { soleraUrlForAgents } from '../../instance/agent-url.js'
import type { HostProcessRelay } from '../../runner-hosts/registry.js'
import { errorMessage } from '../../text.js'
import type { EnvironmentProvider } from '../provider.js'
import { AGENTS_MOUNT, ContainerAgents, type LinuxTarget } from './agents.js'
import { alive } from '../confined/confined.js'
import { CredentialRoutes } from '../confined/egress/routes.js'
import { endpointOf } from '../confined/sealed/policy.js'
import { startFilteredRelay, type FilteredRelay } from '../confined/sealed/relay.js'
import { enterStep, silentLog, type StartupLog } from '../startup-log.js'
import { upSteps } from './up-steps.js'
import type { ConfinementScope } from '../confined/plan.js'
import { BridgeListeners } from './bridge.js'
import {
  copiedCompose,
  copiedNetwork,
  ephemeralConfig,
  EphemeralContainer,
  ephemeralMounts,
  ephemeralPlan,
  unconfinedParts,
  type EphemeralLauncher,
  type EphemeralSpec,
  type SealedContainerNetwork,
  type StartedEphemeral,
  type StartedSealed,
} from './ephemeral.js'
import { binaryName, containerUrlOfHost, LOOPBACK_HOSTS, type RunningContainer } from './environment.js'
import { ContainerRunnerHosts, HostedDevcontainer } from './hosted.js'
import { RunnerBundle } from './runner-bundle.js'
import { ContainerRefusal, SEALED_DOCKER_DESKTOP } from './refusal.js'
import { ProjectStartups, type ContainerProject, type ProjectContainers } from '../project-containers.js'
import { PortForwarder, portsConfigOf, type PortsConfig, type RelayLauncher } from './ports.js'
import { ManagedDevcontainers } from './managed.js'
import { devcontainerTrust, type DevcontainerTrust } from './trust.js'
import { composeFilesOf, devcontainerConfigOf, DevcontainerTools, type Mount } from './tools.js'
import { IdleStops } from '../idle.js'
import { RUNNING_FORMAT, runningProjectContainers, vscodeIn, type RunningProjectContainer } from './running.js'

export { composeFilesOf }

/** Ce qu'un fournisseur de conteneur rend de plus qu'un autre : son conteneur, et ses serveurs vus de l'hôte. */
export interface ContainerProvider {
  readonly containerId: string
  urlFromHost(url: string): Promise<{ url: string; close(): void }>
  /** Pose `env` par-dessus chaque lancement suivant : le proxy d'un conteneur `sealed` (#740). */
  force?(env: Record<string, string>): void
}

const run = promisify(execFile)

/** Ce qu'un lancement attend du conteneur. */
export interface ContainerNeed {
  /** L'agent d'une session : son CLI Linux, à la version de l'hôte. Absent pour un terminal, qui n'est jamais confiné (D11). */
  agent?: { kind: AgentKind; binary: string; version: string }
  /** Le dossier où le lancement travaille, sur l'hôte. */
  cwd: string
  /** Chaque ligne du journal de démarrage, et chaque étape (#743), pendant qu'il démarre. */
  onLog?: StartupLog
  /** L'utilisateur de la session : un pod d'environnement monte son home de CLI (ADR 0002). */
  userId?: string
  /** Le `CODEX_HOME` ou `GROK_HOME` de la session, sur l'hôte : le dev container doit le monter. */
  accountHome?: string
}

/**
 * Ce qu'un dev container montre des comptes du serveur : les utilisateurs de ses sessions
 * et les homes de leurs comptes Codex et Grok. Rien des autres utilisateurs (#705).
 */
export interface ContainerAccounts {
  /** Les utilisateurs des sessions non archivées et non confinées du projet dans son dev container. */
  usersOf(projectId: string): string[]
  /** Les homes des comptes Codex et Grok d'un utilisateur, sur l'hôte. */
  accountHomesOf(userId: string): string[]
}

interface Project {
  id: string
  workspacePath: string
}

/** Ce que les dev containers demandent au registre des hôtes de runner. */
export interface ContainerHostRegistry {
  processRelay(key: string): HostProcessRelay
  /** Oublie l'hôte d'un conteneur supprimé : sa clé, sa ligne en base, ce qu'il portait. */
  retire(key: string): void
}

/**
 * Les dev containers des projets : un par projet, partagé par ses sessions non
 * confinées et ses terminaux (ADR 0001, #140).
 *
 * Solera démarre le conteneur à la première session ou au premier terminal qui en a
 * besoin, et l'arrête, ses services docker-compose avec, quand plus rien ne s'en sert
 * depuis `devcontainers.idleMinutes` (#744) : la session suivante le relance. Un
 * conteneur qui tourne déjà pour le dossier, y compris celui de VS Code, est réutilisé
 * tel quel.
 *
 * Les dossiers que l'agent doit voir sont montés **au même chemin** que sur l'hôte : un
 * worktree garde ses liens git (`.git`, `gitdir` dans le dépôt principal), et rien
 * n'est à traduire dans ce que Solera passe au CLI (homes de compte, mémoire, pièces
 * jointes). Le serveur ne démarre pas de dev container sous Windows natif : il y
 * tourne dans WSL2 (#407).
 */
export class Devcontainers implements ProjectContainers {
  /** Le journal de chaque `devcontainer up`, pour Services, et l'échec du dernier. */
  private readonly startups = new ProjectStartups<RunningContainer>()
  private readonly ports = new Map<string, PortForwarder>()
  /** La configuration lue au dernier démarrage de chaque projet : le conteneur d'une session confinée la reprend. */
  private readonly configurations = new Map<string, { configuration: unknown; path: string | null }>()
  private swept: Promise<void> | null = null
  private lazy: { tools: DevcontainerTools; agents: ContainerAgents } | null = null
  private managedStore: ManagedDevcontainers | null = null
  private trustStore: DevcontainerTrust | null = null
  /** Ce que le conteneur de chaque projet monte, chemins vus de l'intérieur. */
  private readonly mountTargets = new Map<string, Set<string>>()
  /** L'inactivité des dev containers de projet (#744). */
  private readonly idle: IdleStops
  /** Les arrêts pour inactivité en cours : un démarrage du même projet les attend. */
  private readonly idleStopping = new Map<string, Promise<unknown>>()
  private idleSweeping = false

  constructor(
    private readonly paths: Paths,
    private readonly accounts: ContainerAccounts,
    /**
     * Où le serveur écoute : un conteneur ne joint la boucle locale de l'hôte que par
     * Docker Desktop, qui la relaie derrière `host.docker.internal`.
     */
    private readonly server: Pick<Config['server'], 'host' | 'port' | 'agentUrl'> = { host: '127.0.0.1', port: 0, agentUrl: '' },
    /** Les minutes sans usage après lesquelles le conteneur d'un projet s'arrête (#744) ; 0 : jamais. */
    private readonly idleMinutes = 0,
  ) {
    this.idle = new IdleStops(idleMinutes * 60_000)
    this.credentials = new CredentialRoutes(
      () => soleraUrlForAgents(this.server),
      'The Solera server is not listening yet: a container cannot reach the credential gateway.',
    )
    this.runnerHosts = new ContainerRunnerHosts({
      docker: () => this.tools.docker(),
      bundle: new RunnerBundle(paths.containerAgents),
      agentUrl: () => soleraUrlForAgents(this.server),
      log: (line) => console.info(`[devcontainers] ${line}`),
    })
  }

  /**
   * Les hôtes de runner des conteneurs (#653) : le registre des hôtes les lance par eux,
   * sous les clés `container:<id>`.
   */
  readonly runnerHosts: ContainerRunnerHosts

  /** Le registre des hôtes de runner, une fois construit ; sans lui, rien ne se lance dans un conteneur. */
  private hosts: ContainerHostRegistry | null = null

  useRunnerHosts(hosts: ContainerHostRegistry): void {
    this.hosts = hosts
  }

  /** Sous Linux natif, les écoutes du serveur sur les passerelles Docker. */
  private readonly bridges = new BridgeListeners()

  /**
   * Ouvre une écoute des seuls hôtes de runner à une adresse, sur un port libre
   * (`listenForRunners`) : celle d'un conteneur `sealed`, à la passerelle de son réseau
   * interne (#740). Sans elle, pas de dev container `sealed`.
   */
  private runnerListener: ((host: string) => Promise<NetServer>) | null = null

  /** Les écoutes des hôtes de runner des conteneurs `sealed`, et leur relais, par label du conteneur. */
  private readonly sealedListeners = new Map<string, { listener: NetServer; relay: FilteredRelay | null }>()

  useRunnerListener(open: (host: string) => Promise<NetServer>): void {
    this.runnerListener = open
  }

  /**
   * Les passerelles de jetons des conteneurs de session (D12, #739), servies sur le
   * serveur principal, à l'adresse où ces conteneurs joignent déjà le MCP.
   */
  readonly credentials: CredentialRoutes

  /** Le serveur HTTP que les conteneurs joignent, une fois qu'il écoute. */
  serve(server: HttpServer): void {
    this.credentials.serveOn(server)
    this.bridges.serve(server)
  }

  /** Les `devcontainer.json` que Solera garde pour les projets qui n'en ont pas (#143). */
  get managed(): ManagedDevcontainers {
    this.managedStore ??= managedDevcontainers(this.paths)
    return this.managedStore
  }

  /** La confiance donnée au `devcontainer.json` du dépôt de chaque projet (#402). */
  get trust(): DevcontainerTrust {
    this.trustStore ??= devcontainerTrust(this.paths)
    return this.trustStore
  }

  /** Construits au premier usage : un serveur sans dev container n'en touche aucun chemin. */
  private get tools(): DevcontainerTools {
    return this.parts().tools
  }

  private get agents(): ContainerAgents {
    return this.parts().agents
  }

  private parts() {
    this.lazy ??= {
      tools: new DevcontainerTools(this.paths.agents),
      agents: new ContainerAgents(this.paths.containerAgents),
    }
    return this.lazy
  }

  /** Le projet a-t-il un `devcontainer.json`, le sien ou celui de Solera ? Seul cas où on le propose. */
  available(project: Project): boolean {
    return this.configOf(project) !== null
  }

  /**
   * Le `devcontainer.json` d'un projet : celui du dépôt d'abord, qui reste la source de
   * vérité, puis celui que Solera garde pour lui (`managed`), passé au CLI par `--config`.
   */
  configOf(project: Project): { path: string; managed: boolean } | null {
    const own = devcontainerConfigOf(project.workspacePath)
    if (own) return { path: own, managed: false }
    const managed = this.managed.configOf(project.id)
    return managed ? { path: managed, managed: true } : null
  }

  /**
   * Démarre le conteneur du projet s'il ne tourne pas, et y apporte le CLI de l'agent.
   * Rend le fournisseur où lancer. Un conteneur arrêté entre-temps est redémarré.
   */
  async prepare(project: Project, need: ContainerNeed, confined = false): Promise<void> {
    if (!this.available(project)) {
      throw new ContainerRefusal(
        'devcontainer_missing',
        `${project.workspacePath} has no .devcontainer/devcontainer.json, and Solera keeps none for it: create one from the project settings to run it in a dev container.`,
      )
    }
    // Avant tout, conteneur déjà démarré compris : un `devcontainer.json` changé redemande.
    this.trust.assertTrusted(project)
    // Avant et après le démarrage : une session qui arrive n'est pas de l'inactivité, même
    // tant que son agent n'est pas encore lancé.
    this.idle.touch(project.id)
    const container = await this.ensureRunning(project, need.onLog ?? silentLog, need.userId)
    this.idle.touch(project.id)
    await this.hostRunner(container, DEVCONTAINER_ENVIRONMENT)
    // Une session confinée ne prend que l'image du conteneur du projet : peu importe qui l'a démarré.
    if (!confined && (need.agent || need.cwd !== project.workspacePath)) {
      if (!container.solerasMounts) {
        throw new ContainerRefusal(
          'devcontainer_foreign',
          `The dev container ${container.id.slice(0, 12)} was started outside Solera (by VS Code, for instance), without the mounts Solera needs for agent sessions and worktrees. Remove it (\`docker rm -f ${container.id.slice(0, 12)}\`) and Solera will recreate it with them; VS Code will attach to that one.`,
        )
      }
      const needed = [...(need.userId ? [join(this.paths.containerHomes, need.userId)] : []), ...(need.accountHome ? [need.accountHome] : [])]
      if (unmounted(this.mountTargets.get(project.id) ?? new Set(), needed).length > 0) {
        throw new ContainerRefusal(
          'devcontainer_failed',
          'The dev container of this project was started before your first session in it, or before you added this account, and does not mount its folder: rebuild it from Services.',
        )
      }
    }
    if (need.agent) {
      enterStep(need.onLog ?? silentLog, 'cli')
      const target = await this.target(container)
      try {
        const inside = await this.agents.ensure(need.agent.kind, need.agent.version, target)
        container.agents.set(binaryName(need.agent.binary), inside)
      } catch (err) {
        throw new ContainerRefusal(
          'devcontainer_failed',
          `The Linux ${need.agent.kind} CLI ${need.agent.version} could not be fetched for the dev container: ${(err as Error).message}`,
        )
      }
    }
  }

  /**
   * Où en est le conteneur d'un projet, vu de Solera : en démarrage, l'id de celui qu'il
   * a démarré, l'échec de son dernier démarrage. Docker dit le reste.
   */
  status(projectId: string): { starting: boolean; containerId: string | null; failure: string | null } {
    return { ...this.startups.status(projectId), containerId: this.startups.get(projectId)?.id ?? null }
  }

  /** Le journal du dernier `devcontainer up` du projet, vide si Solera n'en a pas lancé. */
  startupLog(projectId: string): string[] {
    return this.startups.startupLog(projectId)
  }

  /**
   * Reconstruit le conteneur du projet : `devcontainer up --remove-existing-container`,
   * qui supprime l'ancien (celui de VS Code compris) et en crée un neuf, avec les
   * montages de Solera. Ce qui tournait dedans meurt avec lui : l'appelant arrête
   * d'abord les sessions et les terminaux qui s'en servent.
   */
  rebuild(project: Project): Promise<RunningContainer> {
    return this.startups.replace(project.id, 'This dev container is already starting.', () => this.start(project, () => undefined, true))
  }

  /**
   * Oublie le conteneur démarré d'un projet, arrêté ou redémarré depuis Services : la
   * prochaine session repasse par `up`, qui le relance et relit son environnement.
   */
  forget(projectId: string): void {
    this.startups.forget(projectId)
    // Arrêté ou redémarré à la main : rien à dire de son inactivité.
    this.idle.forget(projectId)
  }

  /**
   * Arrête les dev containers de projet dont plus rien ne se sert (#744), relevé toutes
   * les `everyMs` : ni session vivante ni terminal (`inUse`, qui sait les compter, d'après
   * l'id court du conteneur), ni démarrage en cours, ni connexion sur ses ports
   * redirigés, ni VS Code attaché. Les conteneurs des sessions confinées partent déjà
   * avec leur session. Sans délai réglé, rien.
   */
  stopWhenIdle(inUse: (containerId: string) => boolean, projects: () => Project[], everyMs = 30_000): () => void {
    if (!this.idle.enabled) return () => undefined
    const timer = setInterval(() => {
      void this.sweepIdle(inUse, projects).catch((err: unknown) => console.warn('[environments] relevé de l\'inactivité des dev containers impossible :', err))
    }, everyMs)
    timer.unref()
    return () => clearInterval(timer)
  }

  /** Un relevé de l'inactivité : arrête les dev containers dont le délai est écoulé, et rend leurs projets. */
  async sweepIdle(inUse: (containerId: string) => boolean, projects: () => Project[]): Promise<string[]> {
    if (this.idleSweeping || !this.idle.enabled) return []
    this.idleSweeping = true
    try {
      // Sans Docker, ou Docker arrêté, rien ne tourne à arrêter : pas d'avertissement à chaque relevé.
      let docker: string
      let stdout: string
      try {
        docker = this.tools.docker()
        stdout = (await run(docker, ['ps', '--format', RUNNING_FORMAT], { timeout: 30_000, windowsHide: true })).stdout
      } catch {
        return []
      }
      const running = runningProjectContainers(stdout, projects(), (projectId) => this.startups.get(projectId)?.id ?? null)
      const due: RunningProjectContainer[] = []
      for (const container of running) {
        const { projectId } = container
        const forwarder = this.ports.get(projectId)
        const usedAt = forwarder?.usedAt()
        if (usedAt) this.idle.touch(projectId, usedAt)
        const busy =
          this.startups.isStarting(projectId) ||
          this.idleStopping.has(projectId) ||
          inUse(container.id) ||
          (forwarder?.inUse() ?? false) ||
          // Le plus cher en dernier : un `docker top`, seulement quand rien d'autre ne le garde.
          (await this.vscodeAttached(docker, container.id))
        if (this.idle.observe(projectId, busy)) due.push(container)
      }
      this.idle.keepOnly(new Set(running.map((container) => container.projectId)))
      // Sans `await` entre la décision et l'oubli : un démarrage qui arrive après trouve
      // le conteneur oublié, et attend son arrêt avant de le relancer. Un usage arrivé
      // pendant le relevé l'annule.
      const stops = due.filter(({ projectId }) => this.idle.due(projectId) && !this.startups.isStarting(projectId)).map(({ projectId, ids }) => {
        this.startups.forget(projectId)
        this.idle.markStopped(projectId)
        const forwarder = this.ports.get(projectId)
        this.ports.delete(projectId)
        const stopping = Promise.all([
          forwarder?.close(),
          run(docker, ['stop', ...ids], { timeout: 120_000, windowsHide: true }),
        ]).finally(() => this.idleStopping.delete(projectId))
        this.idleStopping.set(projectId, stopping)
        console.info(`[environments] dev container ${ids[0]} arrêté après ${this.idleMinutes} min sans usage`)
        return stopping.then(() => projectId)
      })
      return await Promise.all(stops)
    } finally {
      this.idleSweeping = false
    }
  }

  /**
   * Où en est l'inactivité du dev container d'un projet, pour Services : quand il
   * s'arrêtera si rien ne s'en sert d'ici là, et quand il s'est arrêté faute d'usage.
   */
  idleStatus(projectId: string): { stopsAt: number | null; stoppedAt: number | null } {
    // Quelqu'un est sur l'aperçu : rien ne s'annonce, son délai repart à chaque relevé.
    const stopsAt = this.ports.get(projectId)?.inUse() ? null : this.idle.stopsAt(projectId)
    return { stopsAt, stoppedAt: this.idle.stoppedAt(projectId) }
  }

  private async vscodeAttached(docker: string, containerId: string): Promise<boolean> {
    try {
      const { stdout } = await run(docker, ['top', containerId, '-eo', 'args'], { timeout: 30_000, windowsHide: true })
      return vscodeIn(stdout)
    } catch {
      // Sans réponse, rien ne dit qu'il est libre.
      return true
    }
  }

  /**
   * Le conteneur d'une session confinée (#145), à démarrer par son
   * `open` : sur l'image du conteneur du projet, que `prepare(…, true)` a démarré.
   */
  ephemeral(project: ContainerProject, scope: ConfinementScope): EphemeralContainer {
    return this.sessionContainer(project, scope)
  }

  /** Le conteneur d'une session `sealed` (#740) : le même, sur un réseau interne à lui, et son proxy. */
  sealedEphemeral(project: ContainerProject, scope: ConfinementScope, sealed: SealedContainerNetwork): EphemeralContainer {
    return this.sessionContainer(project, scope, sealed)
  }

  private sessionContainer(project: ContainerProject, scope: ConfinementScope, sealed?: SealedContainerNetwork): EphemeralContainer {
    return new EphemeralContainer(
      this.ephemeralLauncher,
      {
        projectId: project.id,
        plan: ephemeralPlan(scope),
        cwd: scope.workspaces[0]!,
        masked: scope.masked ?? [],
        ...(sealed ? { sealed } : {}),
      },
      this.credentials,
    )
  }

  private readonly ephemeralLauncher: EphemeralLauncher = {
    provider: (container, environment) => this.containerProvider(container, environment),
    start: (spec, onLog) => this.startEphemeral(spec, onLog),
    remove: (started) => this.removeEphemeral(started),
    seal: (started, proxyPort) => this.sealEphemeral(started, proxyPort),
  }

  /** L'environnement du conteneur d'une session confinée, d'après sa spec. */
  private ephemeralEnvironment(spec: EphemeralSpec): ExecutionEnvironment {
    return spec.sealed ? { toolchain: 'devcontainer', profile: 'sealed' } : DEVCONTAINER_WORKSPACE_ENVIRONMENT
  }

  /** Le fournisseur d'un projet dont le conteneur a été préparé. */
  provider(projectId: string): EnvironmentProvider {
    const container = this.startups.get(projectId)
    if (!container) throw new Error(`The dev container of project ${projectId} has not been started.`)
    return this.containerProvider(container, DEVCONTAINER_ENVIRONMENT)
  }

  /**
   * Le fournisseur d'un conteneur démarré, par son hôte de runner (#653) : plus rien n'y
   * est lancé par `docker exec` processus par processus (#654).
   */
  private containerProvider(container: RunningContainer, environment: ExecutionEnvironment): EnvironmentProvider & ContainerProvider {
    const key = ContainerRunnerHosts.key(container.id)
    if (!this.hosts || !this.runnerHosts.has(key)) {
      throw new ContainerRefusal('devcontainer_failed', `The runner host of the dev container ${container.id.slice(0, 12)} is not set up.`)
    }
    return new HostedDevcontainer(container, this.tools.docker(), this.hosts.processRelay(key), key, environment)
  }

  /**
   * Les relais de ports d'un conteneur, lancés par son hôte de runner (#749). Le conteneur
   * d'un projet ouvre ses ports avant que `prepare` lui prépare son hôte : une connexion
   * arrivée avant, ou après un hôte en échec, est refusée, et le journal le dit une fois.
   */
  private relayLauncher(container: RunningContainer, environment: ExecutionEnvironment): RelayLauncher {
    let warned = false
    return ([command = '', ...args]) => {
      try {
        return this.containerProvider(container, environment).spawn({ command, args })
      } catch (err) {
        if (!warned) console.warn(`[devcontainer] connexion relayée refusée, ${container.id.slice(0, 12)} : ${errorMessage(err)}`)
        warned = true
        throw err
      }
    }
  }

  /**
   * Prépare l'hôte de runner d'un conteneur démarré, une fois : sa cible, son Node et le
   * bundle, montés ou copiés dans le conteneur. Il n'est lancé qu'au premier processus.
   * Sans lui, rien ne tourne dans le conteneur : un échec (un serveur sous tsx, sans
   * bundle) refuse le démarrage en disant pourquoi.
   */
  private async hostRunner(container: RunningContainer, environment: ExecutionEnvironment): Promise<void> {
    // Le même objet : déjà fait. Un conteneur redémarré depuis Services garde son id mais
    // relit son environnement : l'hôte suivant doit le recevoir.
    if (this.runnerHosts.holds(container)) return
    if (!this.hosts) throw new ContainerRefusal('devcontainer_failed', 'The runner hosts of this server are not set up.')
    try {
      await this.runnerHosts.register(container, await this.target(container), environment)
    } catch (err) {
      if (err instanceof ContainerRefusal) throw err
      throw new ContainerRefusal(
        'devcontainer_failed',
        `The runner host could not be set up in the dev container ${container.id.slice(0, 12)}: ${errorMessage(err)}`,
      )
    }
  }

  private async ensureRunning(project: Project, onLog: StartupLog, userId?: string): Promise<RunningContainer> {
    // Un arrêt pour inactivité en cours : `up` relance le conteneur une fois arrêté.
    await this.idleStopping.get(project.id)?.catch(() => undefined)
    return this.startups.ensure(
      project.id,
      async (known) => (await this.tools.inspect(known.id))?.running ?? false,
      () => this.start(project, onLog, false, userId),
    )
  }

  private start(project: Project, onLog: StartupLog, rebuild = false, userId?: string): Promise<RunningContainer> {
    return this.startups.journaled(project.id, onLog, (log) => this.startContainer(project, log, rebuild, userId))
  }

  private async startContainer(
    project: Project,
    onLog: StartupLog,
    rebuild: boolean,
    userId: string | undefined,
  ): Promise<RunningContainer> {
    // La première étape avant tout refus : un échec dit laquelle (#743).
    enterStep(onLog, 'image')
    // `up` exécute `initializeCommand` sur l'hôte : la reconstruction depuis Services y passe aussi.
    this.trust.assertTrusted(project)
    try {
      this.tools.docker()
      await this.tools.assertDockerRunning()
      await this.tools.devcontainer()
    } catch (err) {
      const tool = (err as { tool?: string }).tool
      throw new ContainerRefusal(
        tool === 'devcontainer' ? 'devcontainer_cli_missing' : 'devcontainer_docker_missing',
        (err as Error).message,
      )
    }
    try {
      const config = this.configOf(project)
      // Seul celui de Solera passe par `--config` : celui du dépôt garde l'identité que
      // VS Code lui donne, et son conteneur reste partagé.
      const configPath = config?.managed ? config.path : undefined
      const { workspaceFolder, configuration } = await this.tools.readConfiguration(project.workspacePath, configPath)
      this.configurations.set(project.id, { configuration, path: config?.path ?? null })
      const mounts = await this.mounts(project, workspaceFolder, userId)
      const steps = upSteps(onLog)
      const up = await this.tools.up(project.workspacePath, mounts, steps.log, rebuild, configPath)
      steps.finish()
      enterStep(onLog, 'checks')
      const info = await this.tools.inspect(up.containerId)
      // Ceux du conteneur, pas ceux demandés : `up` réutilise tel quel un conteneur déjà créé.
      this.mountTargets.set(project.id, new Set(info?.mountTargets ?? []))
      const container: RunningContainer = {
        id: up.containerId,
        user: up.remoteUser,
        workspace: project.workspacePath,
        remoteWorkspaceFolder: up.remoteWorkspaceFolder,
        solerasMounts: info?.mountTargets.includes(AGENTS_MOUNT) ?? false,
        loginShell: '/bin/sh',
        env: {},
        agents: new Map(),
        hostAddress: await this.hostAddress(up.containerId),
      }
      await this.reachServer(container.hostAddress)
      await this.assertMcpReachable(container)
      await this.probe(container)
      // Connu avant ses redirections de ports, que le conteneur d'une session confinée reprend.
      this.startups.set(project.id, container)
      await this.forward(project.id, container, portsConfigOf(configuration))
      return container
    } catch (err) {
      if (err instanceof ContainerRefusal) throw err
      throw new ContainerRefusal('devcontainer_failed', (err as Error).message)
    }
  }

  /** L'hôte vu du conteneur ; un conteneur qui ne le voit pas du tout est refusé. */
  private async hostAddress(containerId: string): Promise<string> {
    const address = await this.tools.hostAddress(containerId)
    if (address) return address
    throw new ContainerRefusal(
      'devcontainer_host_unreachable',
      'The container has no network to reach this machine (network mode "none", or the network of another container), so the agents would run without the Solera MCP server. Give it a bridge network, or the network of this machine: `"runArgs": ["--network=host"]` in its devcontainer.json, or `network_mode: host` in its docker-compose file.',
    )
  }

  /**
   * Sert les ports du conteneur sur l'hôte, pour l'aperçu web (#141). Un conteneur
   * recréé remplace les redirections du précédent ; un conteneur arrêté les relâche.
   */
  private async forward(projectId: string, container: RunningContainer, config: PortsConfig): Promise<void> {
    const previous = this.ports.get(projectId)
    if (previous?.containerId === container.id) return
    await previous?.close()
    const forwarder = new PortForwarder(container.id, this.tools.docker(), config, this.relayLauncher(container, DEVCONTAINER_ENVIRONMENT), {
      onGone: () => {
        if (this.ports.get(projectId) === forwarder) this.ports.delete(projectId)
      },
    })
    this.ports.set(projectId, forwarder)
    await forwarder.start()
  }

  /** Les ports du dev container d'un projet et leur adresse sur l'hôte ; vide s'il ne tourne pas. */
  forwardedPorts(projectId: string): ForwardedPortDto[] {
    return this.ports.get(projectId)?.list() ?? []
  }

  /**
   * Le MCP de Solera doit se joindre depuis le conteneur, sans quoi une session y
   * partirait sans lui. Sous Linux natif, l'hôte vu du conteneur est la passerelle du
   * réseau Docker, où un serveur qui n'écoute que sur sa boucle locale ne répond pas :
   * il y écoute alors en plus, à son port (#149). Sur le réseau de l'hôte, la boucle
   * locale suffit.
   */
  private async reachServer(hostAddress: string): Promise<void> {
    if (hostAddress === 'host.docker.internal' || LOOPBACK_HOSTS.includes(hostAddress) || this.server.agentUrl) return
    if (!LOOPBACK_HOSTS.includes(this.server.host)) return
    try {
      await this.bridges.ensure(hostAddress)
    } catch (err) {
      throw new ContainerRefusal(
        'devcontainer_host_unreachable',
        `The Solera server listens on ${this.server.host} only, and could not also listen on ${hostAddress}, where the container sees this machine: ${(err as Error).message}. Set server.agentUrl to an address of this machine reachable from Docker, and make the server listen on it.`,
      )
    }
  }

  /**
   * Écouter ne suffit pas : un pare-feu de l'hôte (ufw, firewalld) peut filtrer ce qui
   * entre par le pont Docker. On le vérifie depuis le conteneur, à l'adresse même que
   * ses sessions recevront. Sans outil pour sonder, on laisse passer.
   */
  private async assertMcpReachable(container: RunningContainer): Promise<void> {
    const url = containerUrlOfHost(container, soleraUrlForAgents(this.server))
    if ((await this.tools.reaches(container.id, url)) !== false) return
    throw new ContainerRefusal(
      'devcontainer_host_unreachable',
      `The container cannot connect to ${url}, where the agents would find the Solera MCP server. ${unreachableAdvice(url, container.hostAddress)}`,
    )
  }

  /**
   * Ce que Solera monte dans un conteneur qu'il crée, chacun au même chemin que sur l'hôte.
   * Non confiné : l'agent n'y voit rien qu'une session sur l'hôte ne lise déjà, sauf les
   * comptes des autres utilisateurs du serveur, qui n'y sont pas (#705).
   */
  private async mounts(project: Project, workspaceFolder: string | null, userId: string | undefined): Promise<Mount[]> {
    const same = [
      project.workspacePath,
      join(this.paths.worktrees, project.id),
      this.paths.attachments,
      this.paths.memory,
      this.paths.skillLibrary,
      this.paths.prototypes,
    ]
    for (const dir of [...same, this.agents.root]) await mkdir(dir, { recursive: true })
    const accounts = accountDirs(this.paths, this.accounts, project.id, userId)
    for (const dir of accounts) await privateDir(dir)
    same.push(...accounts)
    const mounts: Mount[] = [{ source: this.agents.root, target: AGENTS_MOUNT }]
    for (const dir of same) {
      if (dir !== workspaceFolder) mounts.push({ source: dir, target: dir })
    }
    return mounts
  }

  /** Le shell de l'utilisateur et l'environnement que `devcontainer exec` lui donnerait. */
  private async probe(container: RunningContainer): Promise<void> {
    const shell = await this.tools
      .execIn(container.id, ['/bin/sh', '-c', '(getent passwd "$0" || grep "^$0:" /etc/passwd) | cut -d: -f7', container.user], 'root')
      .catch(() => '')
    container.loginShell = shell.trim().split('\n')[0] || '/bin/sh'
    const env = await this.tools.execIn(container.id, [container.loginShell, '-lc', 'env'], container.user).catch(() => '')
    container.env = parseEnv(env)
  }

  /** Ce qui distingue cette instance de Solera d'une autre sur le même Docker. */
  private get instance(): string {
    return createHash('sha256').update(this.paths.data).digest('hex').slice(0, 8)
  }

  /**
   * Démarre le conteneur d'une session confinée : l'image du conteneur du projet, sa
   * configuration sans ce qui construit ni ce qui ouvre l'hôte, les seuls montages de la
   * session, et sa propre copie des services docker-compose (#409). Il ne rejoint jamais
   * le réseau du projet, ni celui de l'hôte : le réseau de sa copie, ou à défaut le pont
   * par défaut de Docker, où rien du projet n'est joignable par son nom. Refusé s'il
   * montre quand même un dossier de l'hôte (une feature qui monte le socket de Docker)
   * ou tourne en mode privilégié.
   */
  private async startEphemeral(spec: EphemeralSpec, onLog: StartupLog): Promise<StartedEphemeral> {
    // La première étape avant tout refus ; `up` la reprend après la copie des services.
    enterStep(onLog, 'container', 'created')
    const base = this.startups.get(spec.projectId)
    const config = this.configurations.get(spec.projectId)
    if (!base || !config) {
      throw new ContainerRefusal('devcontainer_failed', `The dev container of project ${spec.projectId} has not been started.`)
    }
    await this.sweep()
    const project = await this.tools.describe(base.id)
    if (!project) throw new ContainerRefusal('devcontainer_failed', 'The dev container of the project is gone.')
    const id = randomUUID()
    const copyName = `solera-${this.instance}-${process.pid}-${id.slice(0, 8)}`
    const composeProject = project.labels['com.docker.compose.project'] ?? null
    let composeCopy: string | null = null
    let ports: PortForwarder | null = null
    let sealed: StartedSealed | null = null
    const dir = join(this.paths.ephemeral, id)
    try {
      const runArgs = ['--label', `${INSTANCE_LABEL}=${this.instance}`, '--label', `${PID_LABEL}=${process.pid}`]
      if (spec.sealed && (await this.tools.dockerDesktop())) throw new ContainerRefusal('sealed_docker_desktop', SEALED_DOCKER_DESKTOP)
      if (composeProject && config.path) {
        enterStep(onLog, 'services')
        const copy = await this.copyServices(config.configuration, config.path, copyName, dir, onLog)
        if (copy) {
          composeCopy = copyName
          runArgs.push(`--network=${copiedNetwork(project.networks[0], composeProject, copyName, copy.networks)}`)
        }
      }
      const mounts = ephemeralMounts(spec.plan, spec.cwd, { source: this.agents.root, target: AGENTS_MOUNT })
      const override = ephemeralConfig({
        configuration: config.configuration,
        image: project.image,
        cwd: spec.cwd,
        workspaceMount: mounts.workspaceMount,
        mounts: mounts.mounts,
        runArgs,
        containerEnv: project.env,
      })
      await mkdir(dir, { recursive: true })
      const overridePath = join(dir, 'devcontainer.json')
      await writeFile(overridePath, JSON.stringify(override, null, 2))
      const steps = upSteps(onLog, { image: false })
      const up = await this.tools.upEphemeral(spec.cwd, overridePath, `${EPHEMERAL_LABEL}=${id}`, steps.log)
      steps.finish()
      enterStep(onLog, 'checks')
      const started = await this.tools.describe(up.containerId)
      const issues = started ? unconfinedParts(started, mounts.sources) : ['the container is gone']
      if (spec.sealed && started) issues.push(...networkCapabilities(started.capAdd))
      if (issues.length > 0) {
        throw new ContainerRefusal(
          'devcontainer_unconfined',
          `The image of this dev container opens the host to a confined session (${issues.join('; ')}): a feature of its devcontainer.json asks for it, docker-in-docker or docker-outside-of-docker for instance. Run this session unconfined, or confined on the host.`,
        )
      }
      const container: RunningContainer = {
        id: up.containerId,
        user: up.remoteUser,
        workspace: spec.cwd,
        remoteWorkspaceFolder: spec.cwd,
        solerasMounts: true,
        loginShell: '/bin/sh',
        env: {},
        agents: new Map(base.agents),
        hostAddress: await this.hostAddress(up.containerId),
      }
      await this.reachServer(container.hostAddress)
      await this.assertMcpReachable(container)
      await this.probe(container)
      container.env = { ...container.env, ...spec.plan.env }
      await this.linkHome(container, spec.plan.homeLinks)
      // Après `hostAddress` : l'hôte vu du conteneur reste celui de son autre réseau.
      if (spec.sealed) sealed = await this.internalNetwork(id, copyName, container)
      await this.hostRunner(container, this.ephemeralEnvironment(spec))
      ports = new PortForwarder(
        container.id,
        this.tools.docker(),
        portsConfigOf(config.configuration),
        this.relayLauncher(container, this.ephemeralEnvironment(spec)),
      )
      await ports.start()
      return { label: id, container, composeCopy, ports, ...(sealed ? { sealed } : {}) }
    } catch (err) {
      await this.removeEphemeral({ label: id, ports, composeCopy: composeCopy ?? (composeProject ? copyName : null) })
      if (err instanceof ContainerRefusal) throw err
      throw new ContainerRefusal('devcontainer_failed', (err as Error).message)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  /**
   * Le réseau interne d'un conteneur `sealed` (#740), à lui seul : créé sous le label du
   * conteneur, qui l'emporte avec lui, et branché avant son hôte de runner. Celui-ci se
   * connecte à la passerelle de ce réseau, par un relais qui ne laisse entrer que le
   * conteneur, vers une écoute des seuls hôtes sur la boucle locale du serveur. Cette
   * connexion survit au débranchement de l'autre réseau, à `seal`.
   */
  private async internalNetwork(label: string, copyName: string, container: RunningContainer): Promise<StartedSealed> {
    if (!this.runnerListener) throw new ContainerRefusal('devcontainer_failed', 'This server cannot listen for the runner host of a sealed container.')
    const network = `${copyName}-sealed`
    const gateway = await this.tools.createInternalNetwork(network, [
      `${EPHEMERAL_LABEL}=${label}`,
      `${INSTANCE_LABEL}=${this.instance}`,
      `${PID_LABEL}=${process.pid}`,
    ])
    await this.tools.connectNetwork(network, container.id)
    const address = (await this.tools.describe(container.id))?.addresses[network]
    if (!address) throw new ContainerRefusal('devcontainer_failed', `The sealed container has no address on its internal network ${network}.`)
    const listener = await this.runnerListener('127.0.0.1')
    const entry: { listener: NetServer; relay: FilteredRelay | null } = { listener, relay: null }
    this.sealedListeners.set(label, entry)
    try {
      entry.relay = await startFilteredRelay({ listen: { host: gateway }, target: { host: '127.0.0.1', port: (listener.address() as AddressInfo).port }, allowed: address })
    } catch (err) {
      // Un serveur qui tourne lui-même dans un conteneur, ou un Docker qui ne donne pas d'adresse à l'hôte sur ce réseau.
      throw new ContainerRefusal(
        'devcontainer_host_unreachable',
        `Solera cannot listen on ${gateway}, the address of this machine on the internal network of the sealed container: ${errorMessage(err)}.`,
      )
    }
    container.runnerUrl = `http://${gateway}:${String(entry.relay.port)}`
    return { network, gateway, address, probe: await this.directProbe(container) }
  }

  /**
   * Ce que le conteneur joint en direct avant d'être scellé, et plus ensuite : le serveur,
   * à l'adresse où le MCP vient d'être sondé. Une IP : un nom (`server.agentUrl`) ne se
   * résoudrait plus une fois le conteneur coupé, et la sonde ne dirait rien de la coupure.
   */
  private async directProbe(container: RunningContainer): Promise<StartedSealed['probe']> {
    const endpoint = endpointOf(containerUrlOfHost(container, soleraUrlForAgents(this.server)))
    if (isIP(endpoint.host) !== 0) return endpoint
    try {
      return { host: (await lookup(endpoint.host, { family: 4 })).address, port: endpoint.port }
    } catch (err) {
      throw new ContainerRefusal('devcontainer_host_unreachable', `${endpoint.host}, where the agents reach Solera, does not resolve on this machine: ${errorMessage(err)}.`)
    }
  }

  /**
   * Coupe un conteneur `sealed` de tout réseau sauf le sien, et la copie de ses services
   * avec lui : branchés sur son réseau interne sous leur nom de service, ils restent
   * joignables, mais ne servent pas de relais vers l'extérieur. Puis vérifie qu'il joint
   * son proxy : un pare-feu de l'hôte peut filtrer ce qui entre par ce réseau.
   */
  private async sealEphemeral(started: StartedEphemeral, proxyPort: number): Promise<void> {
    const sealed = started.sealed
    if (!sealed) throw new Error('This container has no internal network.')
    const leave = async (id: string) => {
      const description = await this.tools.describe(id)
      if (!description) throw new ContainerRefusal('devcontainer_failed', `The container ${id.slice(0, 12)} is gone.`)
      for (const network of description.networks) {
        if (network !== sealed.network) await this.tools.disconnectNetwork(network, id)
      }
    }
    if (started.composeCopy) {
      for (const { id, value } of await this.tools.labelled(`com.docker.compose.project=${started.composeCopy}`, 'com.docker.compose.service')) {
        await this.tools.connectNetwork(sealed.network, id, value ? [value] : [])
        await leave(id)
      }
    }
    await leave(started.container.id)
    const url = `http://${sealed.gateway}:${String(proxyPort)}`
    if ((await this.tools.reaches(started.container.id, url)) === false) {
      throw new ContainerRefusal(
        'devcontainer_host_unreachable',
        `The sealed container cannot connect to its proxy at ${url}. ${unreachableAdvice(url, sealed.gateway)}`,
      )
    }
  }

  /**
   * Une copie des services docker-compose du projet, sauf celui du dev container, sous
   * un projet docker-compose à la session : ses conteneurs, son réseau et ses volumes
   * lui appartiennent. Lancée depuis la configuration résolue et réécrite
   * (`copiedCompose`) : ni ports publiés ni nom fixe, qui heurteraient les services du
   * projet, ni dossier de l'hôte partagé avec eux, ni réseau externe qui les
   * rejoindrait. Rend les réseaux de ses conteneurs ; null quand il n'y a rien à copier.
   */
  private async copyServices(
    configuration: unknown,
    configPath: string,
    copyName: string,
    dir: string,
    onLog: StartupLog,
  ): Promise<{ networks: string[] } | null> {
    const files = composeFilesOf(configuration, configPath)
    if (files.length === 0) return null
    const resolved = JSON.parse(
      await this.tools.compose(
        ['-p', copyName, '--project-directory', dirname(files[0]!), ...files.flatMap((file) => ['-f', file]), 'config', '--format', 'json'],
        60_000,
      ),
    ) as unknown
    const { service, runServices } = (configuration ?? {}) as { service?: unknown; runServices?: unknown }
    const copy = copiedCompose(resolved, {
      copy: copyName,
      exclude: typeof service === 'string' ? service : null,
      only: Array.isArray(runServices) ? runServices.filter((name): name is string => typeof name === 'string') : null,
    })
    if (copy.services.length === 0) return null
    onLog(`Starting a copy of the docker-compose services for this session: ${copy.services.join(', ')}`)
    const file = join(dir, 'compose.json')
    await mkdir(dir, { recursive: true })
    await writeFile(file, JSON.stringify(copy.config, null, 2))
    await this.tools.compose(['-p', copyName, '--project-directory', dirname(files[0]!), '-f', file, 'up', '-d', ...copy.services])
    const networks = new Set<string>()
    for (const { id } of await this.tools.labelled(`com.docker.compose.project=${copyName}`, 'com.docker.compose.service')) {
      const started = await this.tools.describe(id)
      for (const network of started?.networks ?? []) networks.add(network)
      const issues = started ? unconfinedParts(started, []) : []
      if (issues.length > 0) {
        throw new ContainerRefusal(
          'devcontainer_unconfined',
          `A copied docker-compose service would open the host (${issues.join('; ')}). Run this session unconfined.`,
        )
      }
    }
    return { networks: [...networks] }
  }

  /** Les liens du home de la session vers ce qui est monté de l'hôte : les transcripts de Claude, ses consignes. */
  private async linkHome(container: RunningContainer, links: ConfinementScope['homeLinks']): Promise<void> {
    if (links.length === 0) return
    await this.tools.execIn(
      container.id,
      [
        '/bin/sh',
        '-c',
        'while [ $# -gt 1 ]; do mkdir -p "$HOME/$(dirname "$1")" && ln -sfn "$2" "$HOME/$1"; shift 2; done',
        'link',
        ...links.flatMap((link) => [link.path, link.target]),
      ],
      container.user,
    )
  }

  /**
   * Le ménage de ce qu'un serveur mort a laissé, une fois par serveur : au démarrage, et
   * au plus tard avant le premier conteneur éphémère. Sans Docker, rien à faire.
   */
  sweep(): Promise<void> {
    this.swept ??= this.sweepEphemeral().catch(() => undefined)
    return this.swept
  }

  /** Supprime un conteneur éphémère, ses ports et la copie de ses services. */
  private async removeEphemeral(started: Pick<StartedEphemeral, 'label' | 'composeCopy'> & Partial<StartedEphemeral>): Promise<void> {
    await started.ports?.close()
    const sealed = this.sealedListeners.get(started.label)
    this.sealedListeners.delete(started.label)
    await sealed?.relay?.close()
    sealed?.listener.close()
    if (started.container) {
      // Son hôte meurt avec lui : rien à attendre de lui, ni à garder en base.
      const key = ContainerRunnerHosts.key(started.container.id)
      if (this.runnerHosts.has(key)) {
        this.runnerHosts.unregister(key)
        this.hosts?.retire(key)
      }
    }
    await this.tools.removeLabelled(`${EPHEMERAL_LABEL}=${started.label}`)
    if (started.composeCopy) {
      await this.tools.removeLabelled(`com.docker.compose.project=${started.composeCopy}`)
      // Le réseau interne d'un conteneur `sealed` ne part qu'une fois ses services débranchés.
      await this.tools.removeLabelled(`${EPHEMERAL_LABEL}=${started.label}`)
    }
  }

  /**
   * Les conteneurs éphémères et les copies de services qu'un serveur mort a laissés : le
   * pid dans leurs labels les attribue, ceux d'un serveur vivant ne sont pas touchés.
   */
  private async sweepEphemeral(): Promise<void> {
    const instance = this.instance
    const dead = (pid: number) => pid > 0 && pid !== process.pid && !alive(pid)
    // Les réseaux aussi : celui d'un conteneur `sealed` peut rester seul, son conteneur parti.
    const labelled = [
      ...(await this.tools.labelled(`${INSTANCE_LABEL}=${instance}`, PID_LABEL)),
      ...(await this.tools.labelledNetworks(`${INSTANCE_LABEL}=${instance}`, PID_LABEL)),
    ]
    const pids = new Set(labelled.map((entry) => Number(entry.value)))
    for (const pid of pids) {
      if (dead(pid)) await this.tools.removeLabelled(`${INSTANCE_LABEL}=${instance}`, `${PID_LABEL}=${pid}`)
    }
    const copies = new Set(
      (await this.tools.labelled('com.docker.compose.project', 'com.docker.compose.project')).map((entry) => entry.value),
    )
    for (const name of copies) {
      if (dead(Number(new RegExp(`^solera-${instance}-(\\d+)-`).exec(name)?.[1]))) {
        await this.tools.removeLabelled(`com.docker.compose.project=${name}`)
      }
    }
    // Les réseaux internes des conteneurs `sealed`, que leurs services retenaient encore.
    for (const pid of pids) {
      if (dead(pid)) await this.tools.removeLabelled(`${INSTANCE_LABEL}=${instance}`, `${PID_LABEL}=${pid}`)
    }
  }

  private async target(container: RunningContainer): Promise<LinuxTarget> {
    let out: string
    try {
      out = await this.tools.execIn(
        container.id,
        ['/bin/sh', '-c', 'uname -m; ls /lib/ld-musl-* 2>/dev/null | head -n 1'],
        'root',
      )
    } catch (err) {
      throw new ContainerRefusal('devcontainer_failed', `The dev container does not answer: ${(err as Error).message}`)
    }
    const [machine = '', musl = ''] = out.split('\n').map((line) => line.trim())
    const arch = targetArch(machine)
    if (!arch) {
      throw new ContainerRefusal(
        'devcontainer_arch',
        `The dev container runs on ${machine || 'an unknown architecture'}: the agent CLIs only exist for x86_64 and aarch64.`,
      )
    }
    return { arch, musl: musl.length > 0 }
  }
}

/**
 * Les capacités qui laisseraient un conteneur `sealed` refaire son réseau : se donner une
 * route (NET_ADMIN), ou toutes. NET_RAW, que Docker donne par défaut, reste : forger ses
 * paquets ne lui ouvre pas les écoutes des autres sessions, que leurs relais filtrent par
 * adresse, et le réseau interne n'a pas de sortie.
 */
export function networkCapabilities(capAdd: string[]): string[] {
  return capAdd
    .map((cap) => cap.toUpperCase().replace(/^CAP_/u, ''))
    .filter((cap) => cap === 'NET_ADMIN' || cap === 'ALL')
    .map((cap) => `the ${cap} capability`)
}

/** Les labels des conteneurs éphémères : le leur, l'instance de Solera, et le serveur qui les a créés. */
const EPHEMERAL_LABEL = 'solera.ephemeral'
const INSTANCE_LABEL = 'solera.instance'
const PID_LABEL = 'solera.pid'


/**
 * Quoi faire quand le conteneur ne joint pas `url`. Un pare-feu n'est en cause que si
 * l'URL vise la passerelle Docker : ailleurs (`server.agentUrl`, Docker Desktop, réseau
 * de l'hôte), c'est l'adresse elle-même qu'il faut revoir.
 */
export function unreachableAdvice(url: string, hostAddress: string): string {
  const { hostname, port, protocol } = new URL(url)
  const throughGateway = hostAddress !== 'host.docker.internal' && !LOOPBACK_HOSTS.includes(hostAddress)
  if (!throughGateway || hostname.replace(/^\[|\]$/g, '') !== hostAddress) {
    return 'Check that the Solera server answers there, or set server.agentUrl to an address of this machine the container can reach.'
  }
  const target = port || (protocol === 'https:' ? '443' : '80')
  const family = hostAddress.includes(':') ? 'ipv6' : 'ipv4'
  return `A firewall on this machine (ufw, firewalld) probably drops what comes in from the Docker networks: allow TCP to ${hostAddress} on port ${target}, for instance \`sudo ufw allow in to ${hostAddress} port ${target} proto tcp\`, or \`sudo firewall-cmd --permanent --add-rich-rule='rule family="${family}" destination address="${hostAddress}" port port="${target}" protocol="tcp" accept' && sudo firewall-cmd --reload\`.`
}

/** L'architecture d'un CLI pour ce que `uname -m` dit du conteneur ; null sans CLI pour elle. */
export function targetArch(machine: string): LinuxTarget['arch'] | null {
  if (machine === 'x86_64' || machine === 'amd64') return 'x64'
  if (machine === 'aarch64' || machine === 'arm64') return 'arm64'
  return null
}

/** Les `devcontainer.json` gardés par Solera, un dossier par projet. */
export function managedDevcontainers(paths: Pick<Paths, 'devcontainers'>): ManagedDevcontainers {
  return new ManagedDevcontainers(paths.devcontainers)
}

/** Ce qui ne décrit que le shell de la sonde, pas l'utilisateur. */
const PROBE_ONLY = new Set(['PWD', 'OLDPWD', 'SHLVL', '_', 'HOSTNAME', 'TERM'])

/** La sortie de `env`, sans les valeurs sur plusieurs lignes qu'on ne saurait découper. */
export function parseEnv(output: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const line of output.split('\n')) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line)
    if (match && !PROBE_ONLY.has(match[1]!)) env[match[1]!] = match[2]!
  }
  return env
}

/**
 * Les dossiers de comptes qu'un dev container monte : le home de CLI de chacun des
 * utilisateurs de ses sessions et de celui qui le démarre, et les homes de leurs comptes
 * Codex et Grok. Pas ceux des autres utilisateurs du serveur (#705).
 */
export function accountDirs(
  paths: Pick<Paths, 'containerHomes'>,
  accounts: ContainerAccounts,
  projectId: string,
  userId: string | undefined,
): string[] {
  const users = sessionUsers(accounts.usersOf, projectId, userId)
  return [...new Set(users.flatMap((user) => [join(paths.containerHomes, user), ...accounts.accountHomesOf(user)]))]
}

/**
 * Les utilisateurs dont un conteneur ou un pod monte les comptes : ceux des sessions du
 * projet qui y tournent, et celui qui le démarre. Pas les autres comptes du serveur :
 * leurs identifiants n'ont rien à faire là (#398). Un nom qui sortirait du dossier des
 * homes est écarté.
 */
export function sessionUsers(usersOf: (projectId: string) => string[], projectId: string, userId: string | undefined): string[] {
  const users = [...usersOf(projectId), ...(userId ? [userId] : [])]
  return [...new Set(users.filter((name) => /^[A-Za-z0-9_-]+$/.test(name)))]
}

/**
 * Crée un dossier de comptes réservé à son propriétaire, comme là où Solera les crée
 * d'ordinaire, et resserre en 0700 celui qu'une version d'avant #714 a laissé en 0755 :
 * `mkdir` ne règle le mode qu'à la création.
 */
export async function privateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await chmod(dir, 0o700)
}

/** Ceux de `dirs`, sur l'hôte, que le conteneur ne monte pas parmi `targets`. */
export function unmounted(targets: Set<string>, dirs: string[]): string[] {
  return dirs.filter((dir) => !targets.has(dir))
}
