import { and, eq, isNull } from 'drizzle-orm'
import { conversations, projects, type Db } from '@solera/db'
import {
  autonomousEnvironment,
  type AutonomousLaunch,
  DEVCONTAINER_ENVIRONMENT,
  DEVCONTAINER_WORKSPACE_ENVIRONMENT,
  isConfined,
  MACHINE_ENVIRONMENT,
  MACHINE_WORKSPACE_ENVIRONMENT,
  type EngineGuarantees,
  type EngineResolutionDto,
  type ExecutionEnvironment,
  type IsolationProfile,
  type Toolchain,
} from '@solera/protocol'
import { ConfinedRunnerHosts } from '../runner-hosts/confined.js'
import { ConfinedEnvironment } from './confined/confined.js'
import { sealedPolicy } from './confined/sealed/policy.js'
import type { SealedCa, TrustFiles } from './confined/sealed/proxy.js'
import { probeSealedRelay, serverSocat } from './confined/srt.js'
import { nativeConfinement, type NativeConfinement } from './confined/native.js'
import type { ConfinementScope } from './confined/plan.js'
import type { ContainerNeed, Devcontainers } from './devcontainer/containers.js'
import { ContainerRefusal } from './devcontainer/refusal.js'
import { ALL_ENGINE_MODULES, confinementRefusal, currentOs, type Engine, type EngineId, type PlatformFacts, type Refusal, type ResolverOs } from './engines.js'
import { hostEnvironment } from './host.js'
import { sealedSettingsRefusal, THREADS_POD_PROJECT, type PodEnvironments } from './kubernetes/pods.js'
import type { ContainerProject, ProjectContainers } from './project-containers.js'
import { EnvironmentUnavailableError, type EnvironmentProvider } from './provider.js'
import type { StartupLog } from './startup-log.js'
import { resolve, type Resolution } from './resolver.js'

/** Les deux colonnes d'une ligne de `projects` ou de `conversations`. */
export interface EnvironmentColumns {
  toolchain: Toolchain
  profile: IsolationProfile
}

export function environmentOf(row: EnvironmentColumns): ExecutionEnvironment {
  return { toolchain: row.toolchain, profile: row.profile }
}

export function environmentColumns(environment: ExecutionEnvironment): EnvironmentColumns {
  return { toolchain: environment.toolchain, profile: environment.profile }
}

/** Ce qu'une conversation garde du moteur qui l'a lancée (D3). */
export function engineColumns(engine: Engine): { engineId: EngineId; engineVersion: number; engineGuarantees: EngineGuarantees } {
  return { engineId: engine.id, engineVersion: engine.version, engineGuarantees: engine.guarantees }
}

/** Le moteur qu'une conversation garde, tel que l'API le rend ; null avant le premier passage par le résolveur. */
export function engineOf(row: {
  engineId: string | null
  engineVersion: number | null
  engineGuarantees: EngineGuarantees | null
}): EngineResolutionDto | null {
  if (row.engineId === null || row.engineVersion === null || row.engineGuarantees === null) return null
  return { id: row.engineId, version: row.engineVersion, guarantees: row.engineGuarantees }
}

/** La conversation dont un fournisseur portera le runner, et l'hôte qui le porte déjà après un redémarrage. */
export interface RunnerOf {
  conversationId: string
  hostKey?: string
}

/** Une conversation pas encore passée par le résolveur. */
export const NO_ENGINE = { engineId: null, engineVersion: null, engineGuarantees: null } as const

/** Ce que le résolveur lit du CLI d'une session : les pods ne portent que Claude. */
type SessionAgent = Pick<NonNullable<ContainerNeed['agent']>, 'kind'>

/** `provider` sans `assertNativeConfinement` avant lui : refusé plutôt que sondé en bloquant le serveur. */
const NOT_PROBED: NativeConfinement = { unavailable: { code: 'confinement_failed', detail: 'confinement not probed yet' } }

/** Les environnements qu'un sélecteur peut proposer, dans son ordre ; `sealed` y entrera avec son moteur (#412). */
const CANDIDATES: readonly ExecutionEnvironment[] = [
  MACHINE_ENVIRONMENT,
  MACHINE_WORKSPACE_ENVIRONMENT,
  { toolchain: 'machine', profile: 'sealed' },
  DEVCONTAINER_ENVIRONMENT,
  DEVCONTAINER_WORKSPACE_ENVIRONMENT,
  { toolchain: 'devcontainer', profile: 'sealed' },
]

/**
 * Qui lance quoi, et où : l'environnement d'un projet ou d'une session, et le
 * fournisseur qui sait y lancer un processus.
 *
 * Le moteur d'un environnement vient d'un seul endroit, le résolveur (`resolve`, D2) :
 * ici, on ne fait que lui dire ce que ce serveur et ce projet ont, puis démarrer le
 * moteur qu'il a retenu.
 */
export class Environments {
  constructor(
    private readonly db: Db,
    /** Absent (tests, serveur sans dossier de données) : pas de dev container. */
    readonly devcontainers: Devcontainers | null = null,
    /** La sonde du confinement natif ; un test la remplace pour ne pas dépendre de bwrap. */
    private readonly confinement: () => Promise<NativeConfinement> | NativeConfinement = nativeConfinement,
    /**
     * Dans un cluster Kubernetes, le moteur de toutes les sessions : un pod par projet
     * (ADR 0002), et un pod éphémère par session confinée (#312). Il remplace alors
     * Docker, et la machine n'y est plus proposée (#408).
     */
    readonly pods: PodEnvironments | null = null,
    /** Le système du serveur ; un test le remplace pour parcourir les plateformes. */
    private readonly os: ResolverOs = currentOs(),
    /**
     * La CA de terminaison TLS des sessions `sealed` (#412), lue ou créée au premier
     * besoin ; absente (tests, serveur sans dossier de données) : pas de `sealed`.
     */
    private readonly sealedCa: (() => { ca: SealedCa; trust: TrustFiles }) | null = null,
  ) {}

  /** La dernière réponse de la sonde, que `provider` lit sans relancer d'essai. */
  private native: NativeConfinement | null = null

  /**
   * Les hôtes de runner des sessions confinées sur la machine (#732), posés au démarrage
   * quand les runners quittent le serveur (`runners.host`) et que l'hôte est construit.
   * Null : leurs runners restent dans le serveur.
   */
  private confinedHosts: ConfinedRunnerHosts | null = null

  useConfinedRunnerHosts(hosts: ConfinedRunnerHosts): void {
    this.confinedHosts = hosts
  }

  /**
   * Avant de lancer quoi que ce soit sur un moteur de confinement natif (bwrap, Seatbelt) :
   * sonde le confinement, sans bloquer le serveur, et refuse avec la raison s'il manque.
   * Le résolveur et `provider` lisent ensuite cette réponse. Sans effet pour les autres
   * moteurs, et pour une demande que le résolveur refuse d'emblée.
   */
  async assertNativeConfinement(environment: ExecutionEnvironment, projectId: string | null = null): Promise<void> {
    const resolution = this.resolution(environment, this.platform(projectId, false))
    if (!('engine' in resolution) || resolution.engine.module !== 'native-confinement') return
    const native = await this.confinement()
    this.native = native
    if ('unavailable' in native) throw refused(environment, confinementRefusal(native.unavailable))
  }

  /** Le moteur des dev containers de ce serveur : les pods dans un cluster, Docker ailleurs. */
  get containers(): ProjectContainers | null {
    return this.pods ?? this.devcontainers
  }

  /**
   * Ce que le résolveur sait de ce serveur et de ce projet. `probe` faux : le
   * confinement natif est supposé démarrer, pour la liste des choix.
   */
  private platform(projectId: string | null, probe: boolean): PlatformFacts {
    return {
      os: this.os,
      cluster: this.pods !== null,
      devcontainer: this.hasDevcontainer(projectId),
      // La dernière réponse de la sonde, jouée par `assertNativeConfinement` : le résolveur reste synchrone.
      nativeConfinement: () => {
        if (!probe) return null
        const native = this.native ?? NOT_PROBED
        return 'unavailable' in native ? native.unavailable : null
      },
      // Sur un hôte, socat ; dans un cluster, les réglages des proxys que le chart pose.
      sealedRelay: () => {
        if (this.pods) return this.pods.settings?.sealed ? null : { code: 'confinement_failed', detail: 'the chart does not set environments.sealed for sealed pods' }
        return probe ? probeSealedRelay() : null
      },
    }
  }

  /** Le moteur d'un environnement pour ce projet et ce CLI ; lève le refus qui dit pourquoi. */
  resolve(environment: ExecutionEnvironment, projectId: string | null, agent: SessionAgent | null = null): Engine {
    const outside = this.outsideProjectRefusal(environment, projectId)
    if (outside) throw refused(environment, outside)
    const resolution = this.resolution(environment, this.platform(projectId, true), agent)
    if ('refusal' in resolution) throw refused(environment, resolution.refusal)
    return resolution.engine
  }

  private resolution(environment: ExecutionEnvironment, platform: PlatformFacts, agent: SessionAgent | null = null): Resolution {
    return resolve(
      { toolchain: environment.toolchain, profile: environment.profile, agent: agent?.kind ?? null, modules: ALL_ENGINE_MODULES },
      platform,
    )
  }

  /**
   * Ce qu'on peut choisir, pour ce projet, sur ce serveur : ce que le résolveur sait y
   * lancer. Le confinement natif est proposé sur toute plateforme qui en a un, même si
   * l'essai échoue : c'est au choix que le refus dit pourquoi et quoi lancer, plutôt
   * qu'une option qui disparaît sans raison. Le dev container l'est pour un projet qui
   * a un `devcontainer.json`, le sien ou celui que Solera garde pour lui, même si Docker
   * manque : son démarrage dira quoi installer.
   */
  choices(projectId: string | null): ExecutionEnvironment[] {
    const platform = this.platform(projectId, false)
    return CANDIDATES.filter(
      (environment) => !this.outsideProjectRefusal(environment, projectId) && 'engine' in this.resolution(environment, platform),
    )
  }

  /**
   * Ce qui refuse une session sans projet dans un cluster (#408), avant le résolveur : le
   * pod des sessions hors projet est partagé, il ne confine pas ; et sans image par
   * défaut, il n'a pas d'image. Null ailleurs, et pour une session de projet.
   */
  private outsideProjectRefusal(environment: ExecutionEnvironment, projectId: string | null): Refusal | null {
    if (!this.pods || projectId !== null || environment.toolchain !== 'devcontainer') return null
    if (isConfined(environment)) {
      return { code: 'confined_without_project', message: 'Only a project session can be confined: a session outside a project shares its pod.' }
    }
    if (!this.hasDevcontainer(null)) {
      return {
        code: 'default_image_missing',
        message: "A session outside a project runs in a pod on the cluster's default image, and this server has none: set environments.defaultImage in the chart.",
      }
    }
    return null
  }

  /**
   * Un environnement qui demande `prepare` avant d'y lancer quoi que ce soit : le dev
   * container, qui doit démarrer et recevoir le CLI de l'agent.
   * Le dev container est supposé présent : s'il manque, c'est `prepare` qui le refuse,
   * avec la raison et quoi faire, après les vérifications propres au conteneur.
   */
  needsPreparation(environment: ExecutionEnvironment, projectId: string | null): boolean {
    const resolution = this.resolution(environment, { ...this.platform(projectId, false), devcontainer: true })
    // Refusé : le refus remontera de `prepare` ou de `provider`, avec sa raison.
    return 'engine' in resolution && resolution.engine.prepares
  }

  /**
   * Le projet a-t-il un `devcontainer.json` que ce serveur saurait démarrer ? Dans un
   * cluster, un fil sans projet a le sien : le pod des fils, sur l'image par défaut.
   */
  hasDevcontainer(projectId: string | null): boolean {
    const project = this.containerProjectFor(projectId)
    return project !== null && (this.containers?.available(project) ?? false)
  }

  /** L'environnement d'un fil sans projet : le pod des fils dans un cluster (#408), la machine ailleurs. */
  ofThread(): ExecutionEnvironment {
    return this.pods ? DEVCONTAINER_ENVIRONMENT : MACHINE_ENVIRONMENT
  }

  /** Ce que le moteur des dev containers lit d'un projet, ou du pod des fils pour un fil sans projet ; null sans l'un ni l'autre. */
  private containerProjectFor(projectId: string | null): ContainerProject | null {
    if (projectId === null) return this.pods?.threads ?? null
    const workspacePath = this.workspaceOf(projectId)
    return workspacePath === null ? null : this.containerProjectOf(projectId, workspacePath)
  }

  /**
   * Ce qu'un environnement doit avoir fait avant qu'on y lance quoi que ce soit : le
   * dev container démarre (journal de `up` par `need.onLog`) et reçoit le CLI de
   * l'agent. Confiné, c'est son image qu'on prend : le conteneur de la session démarre
   * ensuite, à l'`open` de son fournisseur. Sans effet pour un moteur sans préparation.
   * Lève, avec la raison, quand il ne peut pas servir.
   */
  async prepare(environment: ExecutionEnvironment, projectId: string | null, need: ContainerNeed): Promise<void> {
    // Refusé avant tout démarrage : sans cela, une session hors projet confinée ferait
    // démarrer le pod partagé avant que `provider` ne la refuse (#729).
    const outside = this.outsideProjectRefusal(environment, projectId)
    if (outside) throw refused(environment, outside)
    // Sans lire la sonde : seul compte ici que le moteur se prépare, et le confinement natif
    // n'a rien à préparer. `assertNativeConfinement` la joue avant `provider`.
    const resolution = this.resolution(environment, this.platform(projectId, false), need.agent ?? null)
    if ('refusal' in resolution) throw refused(environment, resolution.refusal)
    const engine = resolution.engine
    if (!engine.prepares) return
    const project = this.containerProjectFor(projectId)
    const containers = this.containers
    if (!containers || project === null) {
      throw new EnvironmentUnavailableError(environment, 'Only a project session can run in a dev container.')
    }
    try {
      await containers.prepare(project, need, isConfined(environment))
    } catch (err) {
      throw unavailable(environment, err)
    }
  }

  /**
   * Refuse un environnement que ce serveur ne sait pas lancer, avant qu'on l'enregistre :
   * une session ne retombe jamais en silence sur un autre. Rend le moteur retenu, que la
   * conversation garde (D3).
   */
  async assertAvailable(projectId: string | null, environment: ExecutionEnvironment, agent: SessionAgent | null = null): Promise<Engine> {
    await this.assertNativeConfinement(environment, projectId)
    return this.resolve(environment, projectId, agent)
  }

  /**
   * Le fournisseur d'un environnement. Lève si ce serveur ne sait pas y lancer.
   * L'hôte confiné par bwrap ou Seatbelt demande d'avoir passé `assertNativeConfinement`.
   *
   * Un environnement confiné demande sa portée (`scope`) : ce que la session doit voir
   * de l'hôte. Son fournisseur est à elle seule, et elle le ferme à sa fin : c'est ce
   * qui tue ses processus et efface son home privé.
   */
  provider(
    environment: ExecutionEnvironment,
    scope?: ConfinementScope,
    projectId?: string | null,
    /** Le CLI qu'un pod confiné apporte à son ouverture (#312). */
    agent?: ContainerNeed['agent'],
  ): EnvironmentProvider {
    return this.launch(environment, scope, projectId, agent).provider
  }

  /** `provider`, avec le moteur que le résolveur a retenu : une session le garde (D3). */
  launch(
    environment: ExecutionEnvironment,
    scope?: ConfinementScope,
    projectId?: string | null,
    agent?: ContainerNeed['agent'],
    /**
     * La conversation dont ce fournisseur portera le runner : une session confinée sur la
     * machine le fait alors tourner dans un hôte à elle, si ce serveur en lance (#732), ou
     * reprend celui de `hostKey` après un redémarrage. Absent : un fournisseur le temps
     * d'un geste (un fork).
     */
    runnerOf?: RunnerOf,
  ): { provider: EnvironmentProvider; engine: Engine } {
    const engine = this.resolve(environment, projectId ?? null, agent ?? null)
    const provider = this.engineProvider(engine, scope, projectId ?? null, agent, runnerOf)
    if (!provider) {
      throw new EnvironmentUnavailableError(
        environment,
        `This session runs in the ${environment.toolchain}.${environment.profile} environment, which this server cannot start yet.`,
      )
    }
    return { provider, engine }
  }

  /** Le fournisseur du moteur retenu ; null quand il manque ce qu'il demande (une portée, un projet). */
  private engineProvider(
    engine: Engine,
    scope: ConfinementScope | undefined,
    projectId: string | null,
    agent: ContainerNeed['agent'] | undefined,
    runnerOf?: RunnerOf,
  ): EnvironmentProvider | null {
    const project = this.containerProjectFor(projectId)
    switch (engine.launcher) {
      case 'process':
        return hostEnvironment
      case 'native': {
        if (!scope) return null
        const native = this.native ?? NOT_PROBED
        const environment: ExecutionEnvironment = { toolchain: 'machine', profile: engine.guarantees.network === 'proxied' ? 'sealed' : 'workspace' }
        if ('unavailable' in native) throw refused(environment, confinementRefusal(native.unavailable))
        if (engine.guarantees.network === 'open') {
          // Un jeton masqué passe par une passerelle du serveur, qui ne survit pas à son
          // redémarrage : ce runner-là reste dans le serveur, comme celui d'une session `sealed`.
          const key = runnerOf?.hostKey && ConfinedRunnerHosts.handles(runnerOf.hostKey) ? runnerOf.hostKey : undefined
          const hosted =
            runnerOf && this.confinedHosts && !scope.masked?.length
              ? { conversationId: runnerOf.conversationId, hosts: this.confinedHosts, ...(key ? { key } : {}) }
              : null
          return new ConfinedEnvironment(native.backend, scope, undefined, null, hosted)
        }
        return new ConfinedEnvironment(native.backend, scope, undefined, this.sealedNetwork(environment, scope))
      }
      // Préparé d'abord par `prepare`, qui l'a démarré : ici, on ne fait que le désigner.
      case 'project-container':
        return project ? this.containers!.provider(project.id) : null
      // Un fil sans projet n'est jamais confiné : `createConversation` le refuse.
      case 'session-container': {
        if (!projectId || !project || !scope) return null
        if (engine.guarantees.network === 'open') return this.containers!.ephemeral(project, scope, agent)
        if (this.pods) return this.pods.ephemeral(project, scope, agent, this.sealedPodNetwork(scope))
        return this.devcontainers!.sealedEphemeral(project, scope, this.sealedContainerNetwork(scope))
      }
    }
  }

  /** Ce qu'il faut au réseau d'une session `sealed` sur l'hôte ; lève ce qui manque, avec la raison. */
  private sealedNetwork(environment: ExecutionEnvironment, scope: ConfinementScope) {
    const socat = serverSocat()
    if (!socat) throw refused(environment, confinementRefusal(probeSealedRelay()!))
    if (!scope.network || !this.sealedCa) {
      throw new EnvironmentUnavailableError(environment, 'This server cannot give a sealed session its proxy.', { code: 'sealed_unavailable' })
    }
    return { policy: scope.network, ca: this.sealedCa().ca, socat }
  }

  /** Ce qu'il faut au réseau d'un pod `sealed` (#412) ; lève ce qui manque, avec la raison. */
  private sealedPodNetwork(scope: ConfinementScope) {
    const environment: ExecutionEnvironment = { toolchain: 'devcontainer', profile: 'sealed' }
    const settings = this.pods?.settings?.sealed
    if (this.pods?.settings && !settings) throw unavailable(environment, sealedSettingsRefusal(this.pods.settings))
    if (!scope.network || !this.sealedCa || !settings) {
      throw new EnvironmentUnavailableError(environment, 'This server cannot give a sealed session its proxy.', { code: 'sealed_unavailable' })
    }
    const { ca, trust } = this.sealedCa()
    return {
      policy: sealedPolicy(scope.network),
      ca,
      trust,
      listen: { host: settings.host, ports: settings.ports },
      mcp: scope.network.mcp,
      probe: { host: settings.host, port: settings.agentPort },
    }
  }

  /** Ce qu'il faut au réseau d'un dev container `sealed` sous Docker (#740) ; lève ce qui manque. */
  private sealedContainerNetwork(scope: ConfinementScope) {
    if (!scope.network || !this.sealedCa) {
      const environment: ExecutionEnvironment = { toolchain: 'devcontainer', profile: 'sealed' }
      throw new EnvironmentUnavailableError(environment, 'This server cannot give a sealed session its proxy.', { code: 'sealed_unavailable' })
    }
    const { ca, trust } = this.sealedCa()
    return { policy: sealedPolicy(scope.network), ca, trust, mcp: scope.network.mcp }
  }

  /** L'environnement par défaut d'un projet ; la machine, `open`, pour un projet disparu. */
  ofProject(projectId: string): ExecutionEnvironment {
    const row = this.db
      .select({ toolchain: projects.toolchain, profile: projects.profile })
      .from(projects)
      .where(eq(projects.id, projectId))
      .get()
    return row ? environmentOf(row) : MACHINE_ENVIRONMENT
  }

  /**
   * L'environnement d'une session autonome du projet (D15) : celui du projet, confiné si
   * son lancement le demande (`confined`), ou à défaut pour une tâche planifiée.
   */
  forAutonomous(projectId: string, confined: boolean | null, launch: AutonomousLaunch): ExecutionEnvironment {
    return autonomousEnvironment(this.ofProject(projectId), confined, launch)
  }

  /** L'environnement figé d'une session ; la machine, `open`, pour une session disparue. */
  ofConversation(conversationId: string): ExecutionEnvironment {
    const row = this.db
      .select({ toolchain: conversations.toolchain, profile: conversations.profile })
      .from(conversations)
      .where(eq(conversations.id, conversationId))
      .get()
    return row ? environmentOf(row) : MACHINE_ENVIRONMENT
  }

  /**
   * Où ouvrir le terminal de l'utilisateur, ou y jouer la commande qu'il lance : dans la
   * chaîne d'outils de la session qui l'ouvre, et hors session dans celle du projet,
   * jamais confiné (D11). Le dev container du projet démarre au premier terminal qui en
   * a besoin. Le fournisseur n'est pas à lui : rien à fermer à sa fin.
   */
  async userTerminal(projectId: string, conversationId: string | null, cwd: string): Promise<EnvironmentProvider> {
    const environment = this.terminalEnvironment(projectId, conversationId)
    await this.prepare(environment, projectId, { cwd })
    return this.provider(environment, undefined, projectId)
  }

  /**
   * Démarre le fournisseur d'une session, s'il a quelque chose à démarrer : un refus de
   * son conteneur remonte avec son code, comme celui de `prepare`.
   */
  async open(provider: EnvironmentProvider, onLog?: StartupLog): Promise<void> {
    try {
      await provider.open?.(onLog)
    } catch (err) {
      throw unavailable(provider.environment, err)
    }
  }

  /** Ferme le réseau d'une session `sealed` (#412) ; un refus de son pod remonte avec son code. */
  async seal(provider: EnvironmentProvider, credentials?: Record<string, string>): Promise<void> {
    try {
      await provider.seal?.(credentials)
    } catch (err) {
      throw unavailable(provider.environment, err)
    }
  }

  /** Ce que le moteur lit d'un projet : sa mémoire (#310, les pods seuls). */
  private containerProjectOf(projectId: string, workspacePath: string): ContainerProject {
    return { id: projectId, workspacePath, memoryLimit: this.podMemoryOf(projectId) }
  }

  /** L'environnement du terminal de l'utilisateur : la chaîne d'outils de la session, sans confinement (D11). */
  terminalEnvironment(projectId: string, conversationId: string | null): ExecutionEnvironment {
    const { toolchain } = conversationId ? this.ofConversation(conversationId) : this.ofProject(projectId)
    return { toolchain, profile: 'open' }
  }

  /** La session, ou hors session le projet, est-elle confinée ? Son terminal le dit (D11). */
  confinedPlace(projectId: string, conversationId: string | null): boolean {
    return isConfined(conversationId ? this.ofConversation(conversationId) : this.ofProject(projectId))
  }

  /** La mémoire du pod réglée dans le projet (#310) ; null : le défaut du chart. */
  podMemoryOf(projectId: string): number | null {
    return this.db.select({ limit: projects.podMemoryLimit }).from(projects).where(eq(projects.id, projectId)).get()?.limit ?? null
  }

  private workspaceOf(projectId: string): string | null {
    return (
      this.db.select({ workspacePath: projects.workspacePath }).from(projects).where(eq(projects.id, projectId)).get()
        ?.workspacePath ?? null
    )
  }
}

/** Le refus d'un conteneur, dit avec son code ; une autre erreur passe telle quelle. */
function unavailable(environment: ExecutionEnvironment, err: unknown): unknown {
  if (!(err instanceof ContainerRefusal)) return err
  return new EnvironmentUnavailableError(environment, err.message, { code: err.code, params: { detail: err.message, ...err.params } })
}

/** Un refus du résolveur, dit avec son code. */
function refused(environment: ExecutionEnvironment, refusal: Refusal): EnvironmentUnavailableError {
  return new EnvironmentUnavailableError(environment, refusal.message, { code: refusal.code, params: refusal.params })
}

/**
 * Les utilisateurs des sessions non archivées d'un projet dans son pod partagé, dev
 * container non confiné (#398) ; pour le pod des fils, ceux des fils sans projet (#408).
 */
export function podUsersOf(db: Db, projectId: string): string[] {
  return db
    .selectDistinct({ userId: conversations.userId })
    .from(conversations)
    .where(
      and(
        projectId === THREADS_POD_PROJECT ? isNull(conversations.projectId) : eq(conversations.projectId, projectId),
        eq(conversations.toolchain, 'devcontainer'),
        eq(conversations.profile, 'open'),
        isNull(conversations.archivedAt),
      ),
    )
    .all()
    .map((row) => row.userId)
}
