import { and, eq, isNull } from 'drizzle-orm'
import { conversations, projects, type Db } from '@solera/db'
import {
  autonomousEnvironment,
  DEVCONTAINER_CONFINED_ENVIRONMENT,
  DEVCONTAINER_ENVIRONMENT,
  environmentKey,
  HOST_CONFINED_ENVIRONMENT,
  HOST_ENVIRONMENT,
  sameEnvironment,
  type ConfinedServices,
  type EnvironmentWhere,
  type ExecutionEnvironment,
} from '@solera/protocol'
import type { Unavailable } from './confined/backend.js'
import { ConfinedEnvironment } from './confined/confined.js'
import { hasNativeConfinement, nativeConfinement, type NativeConfinement } from './confined/native.js'
import type { ConfinementScope } from './confined/plan.js'
import { terminalScope } from './confined/scope.js'
import type { ContainerNeed, Devcontainers } from './devcontainer/containers.js'
import { ContainerRefusal } from './devcontainer/refusal.js'
import { hostEnvironment } from './host.js'
import type { PodEnvironments } from './kubernetes/pods.js'
import type { ContainerProject, ProjectContainers } from './project-containers.js'
import { EnvironmentUnavailableError, type EnvironmentProvider } from './provider.js'

/** Les deux colonnes d'une ligne de `projects` ou de `conversations`. */
export interface EnvironmentColumns {
  environmentWhere: EnvironmentWhere
  environmentConfined: boolean
}

export function environmentOf(row: EnvironmentColumns): ExecutionEnvironment {
  return { where: row.environmentWhere, confined: row.environmentConfined }
}

export function environmentColumns(environment: ExecutionEnvironment): EnvironmentColumns {
  return { environmentWhere: environment.where, environmentConfined: environment.confined }
}

/**
 * Qui lance quoi, et où : l'environnement d'un projet ou d'une session, et le
 * fournisseur qui sait y lancer un processus.
 *
 * L'hôte, et l'hôte confiné là où la plateforme a un confinement natif (#144) ; le dev
 * container du projet (#140), et pour une session confinée un conteneur à elle sur son
 * image (#145). Dans le cluster, des pods à la place des conteneurs et de bwrap (#312).
 */
export class Environments {
  constructor(
    private readonly db: Db,
    /** Absent (tests, serveur sans dossier de données) : pas de dev container. */
    readonly devcontainers: Devcontainers | null = null,
    /** La sonde du confinement natif ; un test la remplace pour ne pas dépendre de bwrap. */
    private readonly confinement: () => Promise<NativeConfinement> | NativeConfinement = nativeConfinement,
    /**
     * Dans un cluster Kubernetes, le moteur des dev containers : un pod par projet
     * (ADR 0002), et un pod éphémère par session confinée (#312), dev container ou hôte.
     * Il remplace alors Docker, et bwrap quand Solera connaît sa propre image.
     */
    readonly pods: PodEnvironments | null = null,
  ) {}

  /** La dernière réponse de la sonde, que `provider` lit sans relancer d'essai. */
  private native: NativeConfinement | null = null

  /**
   * Avant de lancer quoi que ce soit dans l'hôte confiné par bwrap ou Seatbelt : sonde le
   * confinement natif, sans bloquer le serveur, et refuse avec la raison s'il manque.
   * Sans effet pour les autres environnements, et pour l'hôte confiné dans un pod.
   */
  async assertConfinable(environment: ExecutionEnvironment): Promise<void> {
    if (!sameEnvironment(environment, HOST_CONFINED_ENVIRONMENT) || this.confinesHostInPod()) return
    const native = await this.confinement()
    this.native = native
    if ('unavailable' in native) refuseConfinement(native.unavailable)
  }

  /** Le moteur des dev containers de ce serveur : les pods dans un cluster, Docker ailleurs. */
  get containers(): ProjectContainers | null {
    return this.pods ?? this.devcontainers
  }

  /**
   * Ce qu'on peut choisir, pour ce projet, sur ce serveur. L'hôte confiné est proposé
   * sur toute plateforme qui en a un, même si l'essai échoue : c'est au choix que le
   * refus dit pourquoi et quoi lancer, plutôt qu'une option qui disparaît sans raison.
   * Le dev container, confiné ou non, l'est pour un projet qui a un `devcontainer.json`,
   * le sien ou celui que Solera garde pour lui, même si Docker manque : son démarrage
   * dira quoi installer.
   */
  choices(projectId: string | null): ExecutionEnvironment[] {
    const host = this.confinesHostInPod() || hasNativeConfinement() ? [HOST_ENVIRONMENT, HOST_CONFINED_ENVIRONMENT] : [HOST_ENVIRONMENT]
    if (!this.hasDevcontainer(projectId)) return host
    return [...host, DEVCONTAINER_ENVIRONMENT, DEVCONTAINER_CONFINED_ENVIRONMENT]
  }

  /**
   * Dans le cluster, l'hôte confiné est un pod éphémère sur l'image de Solera (#312) :
   * bwrap n'y a pas d'espaces de noms utilisateur. Ailleurs, c'est toujours bwrap.
   */
  private confinesHostInPod(): boolean {
    return this.pods?.confinesHost ?? false
  }

  /**
   * Un environnement qui demande `prepare` avant d'y lancer quoi que ce soit : le dev
   * container, et l'hôte confiné quand c'est un pod, qui doit apporter le CLI de l'agent.
   */
  needsPreparation(environment: ExecutionEnvironment): boolean {
    return environment.where === 'devcontainer' || (sameEnvironment(environment, HOST_CONFINED_ENVIRONMENT) && this.confinesHostInPod())
  }

  /** Le projet a-t-il un `devcontainer.json` que ce serveur saurait démarrer ? */
  hasDevcontainer(projectId: string | null): boolean {
    const workspacePath = projectId === null ? null : this.workspaceOf(projectId)
    if (projectId === null || workspacePath === null) return false
    return this.containers?.available({ id: projectId, workspacePath }) ?? false
  }

  /**
   * Ce qu'un environnement doit avoir fait avant qu'on y lance quoi que ce soit : le
   * dev container démarre (journal de `up` par `need.onLog`) et reçoit le CLI de
   * l'agent. Confiné, c'est son image qu'on prend : le conteneur de la session démarre
   * ensuite, à l'`open` de son fournisseur. Sans effet pour l'hôte. Lève, avec la
   * raison, quand il ne peut pas servir.
   */
  async prepare(environment: ExecutionEnvironment, projectId: string | null, need: ContainerNeed): Promise<void> {
    if (!this.needsPreparation(environment)) return
    if (environment.where === 'host') {
      try {
        this.pods!.prepareHostConfined(need)
      } catch (err) {
        throw unavailable(environment, err)
      }
      return
    }
    const workspacePath = projectId === null ? null : this.workspaceOf(projectId)
    const containers = this.containers
    if (!containers || projectId === null || workspacePath === null) {
      throw new EnvironmentUnavailableError(environment, 'Only a project session can run in a dev container.')
    }
    try {
      await containers.prepare(this.containerProjectOf(projectId, workspacePath), need, environment.confined)
    } catch (err) {
      throw unavailable(environment, err)
    }
  }

  /**
   * Refuse un environnement que ce serveur ne sait pas lancer, avant qu'on l'enregistre :
   * une session ne retombe jamais en silence sur un autre.
   */
  async assertAvailable(projectId: string | null, environment: ExecutionEnvironment): Promise<void> {
    if (!this.choices(projectId).some((choice) => sameEnvironment(choice, environment))) {
      if (sameEnvironment(environment, HOST_CONFINED_ENVIRONMENT)) refuseConfinement({ code: 'confinement_platform' })
      throw new EnvironmentUnavailableError(
        environment,
        `The ${environmentKey(environment)} environment is not available on this server yet.`,
      )
    }
    await this.assertConfinable(environment)
  }

  /**
   * Le fournisseur d'un environnement. Lève si ce serveur ne sait pas y lancer.
   * L'hôte confiné par bwrap ou Seatbelt demande d'avoir passé `assertConfinable`.
   *
   * Un environnement confiné demande sa portée (`scope`) : ce que la session ou le
   * terminal doit voir de l'hôte. Son fournisseur est à lui seul, et le propriétaire le
   * ferme à sa fin : c'est ce qui tue ses processus et efface son home privé.
   */
  provider(
    environment: ExecutionEnvironment,
    scope?: ConfinementScope,
    projectId?: string | null,
    /** Le CLI qu'un pod confiné apporte à son ouverture (#312) ; absent pour un terminal. */
    agent?: ContainerNeed['agent'],
  ): EnvironmentProvider {
    if (sameEnvironment(environment, HOST_ENVIRONMENT)) return hostEnvironment
    // Préparé d'abord par `prepare`, qui l'a démarré : ici, on ne fait que le désigner.
    const containers = this.containers
    if (sameEnvironment(environment, DEVCONTAINER_ENVIRONMENT) && containers && projectId) return containers.provider(projectId)
    if (sameEnvironment(environment, DEVCONTAINER_CONFINED_ENVIRONMENT) && containers && projectId && scope) {
      const workspacePath = this.workspaceOf(projectId)
      if (workspacePath !== null) return containers.ephemeral(this.containerProjectOf(projectId, workspacePath), scope, agent)
    }
    if (sameEnvironment(environment, HOST_CONFINED_ENVIRONMENT) && scope && this.confinesHostInPod()) {
      const workspacePath = projectId ? this.workspaceOf(projectId) : null
      const project = projectId && workspacePath !== null ? this.containerProjectOf(projectId, workspacePath) : null
      return this.pods!.hostConfined(project, scope, agent)
    }
    if (sameEnvironment(environment, HOST_CONFINED_ENVIRONMENT) && scope) {
      const native = this.native ?? { unavailable: { code: 'confinement_failed', detail: 'confinement not probed yet' } }
      if ('unavailable' in native) refuseConfinement(native.unavailable)
      return new ConfinedEnvironment(native.backend, scope)
    }
    throw new EnvironmentUnavailableError(
      environment,
      `This session runs in the ${environmentKey(environment)} environment, which this server cannot start yet.`,
    )
  }

  /** L'environnement par défaut d'un projet ; l'hôte pour un projet disparu. */
  ofProject(projectId: string): ExecutionEnvironment {
    const row = this.db
      .select({ environmentWhere: projects.environmentWhere, environmentConfined: projects.environmentConfined })
      .from(projects)
      .where(eq(projects.id, projectId))
      .get()
    return row ? environmentOf(row) : HOST_ENVIRONMENT
  }

  /**
   * L'environnement d'une session autonome du projet (#146) : celui du projet, confiné
   * si son lancement le demande (`confined`), ou à défaut si le projet le règle.
   */
  forAutonomous(projectId: string, confined: boolean | null): ExecutionEnvironment {
    const row = this.db
      .select({ autonomousConfined: projects.autonomousConfined })
      .from(projects)
      .where(eq(projects.id, projectId))
      .get()
    return autonomousEnvironment(this.ofProject(projectId), row?.autonomousConfined ?? false, confined)
  }

  /** L'environnement figé d'une session ; l'hôte pour une session disparue. */
  ofConversation(conversationId: string): ExecutionEnvironment {
    const row = this.db
      .select({
        environmentWhere: conversations.environmentWhere,
        environmentConfined: conversations.environmentConfined,
      })
      .from(conversations)
      .where(eq(conversations.id, conversationId))
      .get()
    return row ? environmentOf(row) : HOST_ENVIRONMENT
  }

  /**
   * Où ouvrir un terminal : dans l'environnement de la session qui l'ouvre, et hors
   * session dans celui du projet. Confiné, il n'écrit que dans son dossier, et le
   * gestionnaire de terminaux ferme son fournisseur quand il se termine. Dans un dev
   * container confiné, il a son propre conteneur, démarré ici.
   */
  async forTerminal(projectId: string, conversationId: string | null, cwd: string): Promise<EnvironmentProvider> {
    const environment = this.terminalEnvironment(projectId, conversationId)
    await this.assertConfinable(environment)
    const provider = this.provider(environment, environment.confined ? terminalScope(cwd) : undefined, projectId)
    try {
      await provider.open?.()
    } catch (err) {
      await provider.close().catch(() => undefined)
      throw unavailable(environment, err)
    }
    return provider
  }

  /**
   * Démarre le fournisseur d'une session, s'il a quelque chose à démarrer : un refus de
   * son conteneur remonte avec son code, comme celui de `prepare`.
   */
  async open(provider: EnvironmentProvider, onLog?: (line: string) => void): Promise<void> {
    try {
      await provider.open?.(onLog)
    } catch (err) {
      throw unavailable(provider.environment, err)
    }
  }

  /** Ce que le moteur lit d'un projet : sa mémoire (#310, les pods seuls), ses services en confiné (#380). */
  private containerProjectOf(projectId: string, workspacePath: string): ContainerProject {
    return { id: projectId, workspacePath, memoryLimit: this.podMemoryOf(projectId), confinedServices: this.confinedServicesOf(projectId) }
  }

  /** Les services docker-compose que voit le conteneur d'une session confinée du projet. */
  private confinedServicesOf(projectId: string): ConfinedServices {
    return (
      this.db.select({ confinedServices: projects.confinedServices }).from(projects).where(eq(projects.id, projectId)).get()
        ?.confinedServices ?? 'shared'
    )
  }

  /** L'environnement d'un terminal, à préparer avant `forTerminal`. */
  terminalEnvironment(projectId: string, conversationId: string | null): ExecutionEnvironment {
    return conversationId ? this.ofConversation(conversationId) : this.ofProject(projectId)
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
  return new EnvironmentUnavailableError(environment, err.message, { code: err.code, params: { detail: err.message } })
}

/** Le refus d'une session confinée : pourquoi, et la commande qui y remédie. */
function refuseConfinement(unavailable: Unavailable): never {
  throw new EnvironmentUnavailableError(
    HOST_CONFINED_ENVIRONMENT,
    `This server cannot confine a session: ${unavailable.code}${unavailable.detail ? ` (${unavailable.detail})` : ''}.`,
    { code: unavailable.code, params: { fix: unavailable.fix ?? '', detail: unavailable.detail ?? '' } },
  )
}

/** Les utilisateurs des sessions non archivées d'un projet dans son pod partagé, dev container non confiné (#398). */
export function podUsersOf(db: Db, projectId: string): string[] {
  return db
    .selectDistinct({ userId: conversations.userId })
    .from(conversations)
    .where(
      and(
        eq(conversations.projectId, projectId),
        eq(conversations.environmentWhere, 'devcontainer'),
        eq(conversations.environmentConfined, false),
        isNull(conversations.archivedAt),
      ),
    )
    .all()
    .map((row) => row.userId)
}
