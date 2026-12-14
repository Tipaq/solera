import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, posix } from 'node:path'
import { promisify } from 'node:util'
import { DEVCONTAINER_ENVIRONMENT, DEVCONTAINER_WORKSPACE_ENVIRONMENT, type ExecutionEnvironment, type ForwardedPortDto } from '@solera/protocol'
import type { Config, Paths } from '../../config.js'
import { cgroupMemoryOf } from '../../platform/memory.js'
import type { RunnerHosts } from '../../runner-hosts/registry.js'
import { AGENTS_MOUNT, ContainerAgents, type LinuxTarget } from '../devcontainer/agents.js'
import { RunnerBundle } from '../devcontainer/runner-bundle.js'
import { managedDevcontainers, parseEnv, privateDir, sessionUsers, targetArch, type ContainerNeed } from '../devcontainer/containers.js'
import { binaryName } from '../devcontainer/environment.js'
import { stripJsonc, type ManagedDevcontainers } from '../devcontainer/managed.js'
import { devcontainerTrust, type DevcontainerTrust } from '../devcontainer/trust.js'
import { portsConfigOf } from '../devcontainer/ports.js'
import { ContainerRefusal } from '../devcontainer/refusal.js'
import { podAgentRefusal } from '../engines.js'
import { ProjectStartups, type ProjectContainers } from '../project-containers.js'
import { devcontainerConfigOf } from '../devcontainer/tools.js'
import type { ConfinementScope } from '../confined/plan.js'
import { ephemeralPlan } from '../devcontainer/ephemeral.js'
import { KubeApi, KubeError } from './api.js'
import { devcontainerComposeOf, type DevcontainerCompose } from './compose.js'
import { confinedMounts, EphemeralPod, type EphemeralPodLauncher, type EphemeralPodSpec, type PodProject } from './confined.js'
import { PodEnvironment, podRunnerKey, type RunningPod } from './environment.js'
import { PodPreviews, VITE_ALLOWED_HOSTS } from './preview.js'
import {
  bytesOfQuantity,
  CONFINED_LABEL,
  devMemoryOf,
  INSTANCE_LABEL,
  githubRepositoryOf,
  podDevcontainerOf,
  podManifest,
  podNameOf,
  podPortsConfig,
  podServicesOf,
  POD_CONTAINER,
  POD_UID,
  PREPARE_CONTAINER,
  SERVICE_CONTAINER_PREFIX,
  SERVICE_DATA_ROOT,
  SERVICES_ANNOTATION,
  type ServiceContainerInfo,
  PROJECT_LABEL,
  resolveContainerEnv,
  RUNNER_BOOT_FILE,
  RUNNER_VOLUME,
  runnerSecretManifest,
  runsInPods,
  subPathOf,
  targetOfLog,
  type PodRunnerPlan,
  type PodDevcontainer,
  type PodServices,
  type ServicesPlan,
  type VolumeMount,
} from './spec.js'


const run = promisify(execFile)
type Project = PodProject

/**
 * Le pseudo-projet des fils sans projet (#408) : un pod partagé par ceux de l'instance,
 * sur l'image par défaut, qui monte `threads/` et la mémoire des fils depuis `solera-data`.
 * Une instance est à une personne (D6) : ses fils n'ont rien à se cacher.
 */
export const THREADS_POD_PROJECT = 'threads'

/** Les réglages propres au cluster, lus de l'environnement du serveur, que le chart pose. */
export interface PodSettings {
  namespace: string
  /** Solera vu d'un pod d'environnement : son Service. */
  soleraUrl: string
  /** Où le volume des projets est monté dans le pod de Solera. */
  workspaceDir: string
  workspaceClaim: string
  dataClaim: string
  /**
   * La mémoire des pods, en octets (#310) : ce que le conteneur `dev` réserve au plus, la
   * limite d'un projet qui n'a rien réglé, et la plus haute qu'un projet peut demander,
   * celle du LimitRange du namespace.
   */
  memory: { request: number; limit: number; max: number }
  /**
   * Le tag Tailscale des aperçus (#309) ; null sans aperçu sur le tailnet. Il doit
   * figurer dans les tagOwners de l'ACL, au nom de l'opérateur.
   */
  previewTag: string | null
  /**
   * L'image des pods d'un projet sans `devcontainer.json` (#408), que le chart pose :
   * l'image `workstation`, avec les outils de développement courants. Null : un tel
   * projet est refusé, et dit de créer son `devcontainer.json`.
   */
  defaultImage: string | null
}

/**
 * Les réglages du fournisseur « pod » dans ce cluster, ou null hors d'un cluster (ou
 * quand `SOLERA_ENVS=off` l'éteint). Hors cluster, rien ne change : Docker reste le
 * moteur des dev containers.
 */
export function podSettingsOf(env: NodeJS.ProcessEnv, server: Pick<Config['server'], 'port'>): PodSettings | null {
  if (!runsInPods(env)) return null
  return {
    namespace: env.SOLERA_ENVS_NAMESPACE || 'solera-envs',
    soleraUrl: (env.SOLERA_ENVS_SOLERA_URL || `http://solera.${KubeApi.ownNamespace() ?? 'solera'}.svc:${server.port}`).replace(/\/+$/, ''),
    workspaceDir: env.SOLERA_ENVS_WORKSPACE_DIR || join(homedir(), 'workspace'),
    workspaceClaim: 'solera-workspace',
    dataClaim: 'solera-data',
    memory: podMemorySettingsOf(env),
    previewTag: env.SOLERA_ENVS_PREVIEW_TAG || null,
    defaultImage: env.SOLERA_ENVS_DEFAULT_IMAGE || null,
  }
}

/** La mémoire des pods selon le chart ; une valeur illisible prend son défaut, et la limite ne dépasse pas le plafond. */
function podMemorySettingsOf(env: NodeJS.ProcessEnv): PodSettings['memory'] {
  const read = (value: string | undefined, fallback: string) => bytesOfQuantity(value || fallback) ?? bytesOfQuantity(fallback)!
  const max = read(env.SOLERA_ENVS_MEMORY_MAX, '8Gi')
  return { request: read(env.SOLERA_ENVS_MEMORY_REQUEST, '512Mi'), limit: Math.min(read(env.SOLERA_ENVS_MEMORY_LIMIT, '4Gi'), max), max }
}

/** Ce que l'API dit d'un pod, réduit à ce qu'on lit. */
export interface PodObject {
  metadata: { name: string; uid?: string; labels?: Record<string, string>; annotations?: Record<string, string>; deletionTimestamp?: string }
  spec?: {
    containers?: { name?: string; command?: string[]; volumeMounts?: { subPath?: string }[]; resources?: { limits?: { memory?: string } } }[]
    volumes?: { name?: string; secret?: { secretName?: string } }[]
  }
  status?: {
    phase?: string
    startTime?: string
    containerStatuses?: ContainerStatus[]
    initContainerStatuses?: ContainerStatus[]
  }
}

/** L'état d'un conteneur du pod. */
export interface ContainerStatus {
  name?: string
  ready?: boolean
  state?: {
    waiting?: { reason?: string; message?: string }
    running?: { startedAt?: string }
    terminated?: { reason?: string; exitCode?: number; message?: string }
  }
  lastState?: { terminated?: { exitCode?: number } }
}
/** La limite, l'usage et `memory.stat` du cgroup du conteneur, puis ses sockets, séparés par `---`. */
const USAGE_SCRIPT = [
  'c=/sys/fs/cgroup',
  'if [ -f $c/memory.current ]; then l=$c/memory.max u=$c/memory.current s=$c/memory.stat',
  'else l=$c/memory/memory.limit_in_bytes u=$c/memory/memory.usage_in_bytes s=$c/memory/memory.stat; fi',
  'cat $l 2>/dev/null; echo ---; cat $u 2>/dev/null; echo ---; cat $s 2>/dev/null; echo ---',
  'cat /proc/net/tcp /proc/net/tcp6 2>/dev/null',
].join('\n')

/** Le délai laissé au premier démarrage, tirage de l'image compris. */
const START_TIMEOUT_MS = 10 * 60 * 1000

/** Le temps laissé au conteneur prêt pour dire sa cible dans sa sortie. */
const TARGET_TIMEOUT_MS = 30_000

/** L'annotation du Secret d'un pod où Solera note sa cible, `x64` ou `arm64-musl`. */
const TARGET_ANNOTATION = 'solera.dev/target'

function targetLabel(target: LinuxTarget): string {
  return `${target.arch}${target.musl ? '-musl' : ''}`
}

function parseTarget(label: string | undefined): LinuxTarget | null {
  const match = /^(x64|arm64)(-musl)?$/.exec(label ?? '')
  return match ? { arch: match[1] as LinuxTarget['arch'], musl: match[2] !== undefined } : null
}

/** Le spool de l'hôte d'un pod : dans son tmp, perdu avec lui comme ses runners. */
const POD_SPOOL_DIR = '/tmp/solera-runner-host/spool'

/** Ce dont les pods ont besoin pour faire tourner l'hôte de runner de chacun (#652). */
export interface PodRunners {
  hosts: Pick<RunnerHosts, 'provision' | 'retire' | 'processRelay'>
  /** Le Node et le bundle de l'hôte, sous le cache des CLI monté à `/opt/solera/agents`. */
  bundle: Pick<RunnerBundle, 'ensureBundle' | 'ensureNode'>
}

/**
 * La copie des services d'une session confinée (#380) : le temps qu'un service doit
 * tenir avant que la session démarre, et ce qu'on l'attend au plus. Son pod ne
 * redémarre rien : un service qui sort dans ces secondes-là (image qui exige root, base
 * qui refuse son dossier) refuse la session plutôt que la laisser sans ses bases.
 */
const SERVICES_SETTLE_MS = 3_000
const SERVICES_TIMEOUT_MS = 2 * 60 * 1000
/** Les raisons d'attente d'un conteneur qui ne se résoudront pas seules. */
const STUCK = new Set(['ImagePullBackOff', 'InvalidImageName', 'ErrImageNeverPull', 'CreateContainerConfigError', 'CreateContainerError', 'CrashLoopBackOff'])

/** Le label du niveau de Pod Security qu'un namespace fait respecter. */
const POD_SECURITY_ENFORCE = 'pod-security.kubernetes.io/enforce'

/** Une image préconstruite introuvable : la CI ne l'a pas encore poussée, ou son paquet est privé. */
const PULL_HINT = 'Check that the CI workflow has pushed it, and that its ghcr package is public: the cluster pulls without credentials.'

/**
 * Les pods d'environnement des projets (ADR 0002, #308) : un par projet, partagé par
 * ses sessions non confinées et ses terminaux, dans le namespace verrouillé
 * `solera-envs`. Le même « où » que le dev container Docker de l'ADR 0001, sur un autre
 * moteur : le `devcontainer.json` reste la source de vérité.
 *
 * Solera démarre le pod à la première session ou au premier terminal qui en a besoin,
 * et ne l'arrête jamais de lui-même. Un serveur redémarré retrouve le sien par son nom.
 */
export class PodEnvironments implements ProjectContainers {
  private readonly startups = new ProjectStartups<RunningPod>()
  /** Les homes de CLI que le pod d'un projet monte, par utilisateur. */
  private readonly homes = new Map<string, Set<string>>()
  private readonly agents: ContainerAgents
  private readonly previews: PodPreviews | null
  private trustStore: DevcontainerTrust | null = null
  private runners: PodRunners | null = null
  private managedStore: ManagedDevcontainers | null = null
  /** Combien de temps attendre qu'un pod supprimé disparaisse avant d'effacer ses données ; réduit par les tests. */
  deleteTimeoutMs = 60_000

  constructor(
    private readonly api: KubeApi,
    private readonly settings: PodSettings,
    private readonly paths: Paths,
    /**
     * Les utilisateurs des sessions non confinées d'un projet dans son dev container : les
     * seuls dont son pod monte le home de CLI, avec celui qui le démarre (#398).
     */
    private readonly usersOf: (projectId: string) => string[],
  ) {
    this.agents = new ContainerAgents(paths.containerAgents)
    this.previews = settings.previewTag ? new PodPreviews(api, settings.namespace, this.instance, settings.previewTag) : null
  }

  /** Les pods d'environnement de ce cluster, si ce serveur tourne dans un pod qui en a le droit. */
  static inCluster(
    paths: Paths,
    server: Pick<Config['server'], 'port'>,
    usersOf: (projectId: string) => string[],
    env: NodeJS.ProcessEnv = process.env,
  ): PodEnvironments | null {
    const settings = podSettingsOf(env, server)
    const api = settings ? KubeApi.inCluster(env) : null
    return settings && api ? new PodEnvironments(api, settings, paths, usersOf) : null
  }

  get namespace(): string {
    return this.settings.namespace
  }

  /** Solera vu d'un pod : l'adresse où son hôte de runner se connecte (le port des agents). */
  get soleraUrl(): string {
    return this.settings.soleraUrl
  }

  /**
   * Les hôtes de runner du serveur, posés au démarrage : sans eux, aucun pod ne démarre.
   * `bundle` se remplace dans un test, où le bundle n'est pas construit.
   */
  useRunnerHosts(hosts: PodRunners['hosts'], bundle: PodRunners['bundle'] = new RunnerBundle(this.paths.containerAgents)): void {
    this.runners = { hosts, bundle }
  }

  private requireRunners(): PodRunners {
    if (!this.runners) throw new ContainerRefusal('devcontainer_failed', 'The runner hosts of this server are not set up: no pod can run.')
    return this.runners
  }

  /** Un pod démarré, par son hôte de runner. */
  private environmentOf(pod: RunningPod, confined: ExecutionEnvironment | null = null): PodEnvironment {
    return new PodEnvironment(pod, this.requireRunners().hosts.processRelay(podRunnerKey(pod.name)), confined)
  }

  private get managed(): ManagedDevcontainers {
    this.managedStore ??= managedDevcontainers(this.paths)
    return this.managedStore
  }

  /** La confiance donnée au `devcontainer.json` du dépôt de chaque projet (#402). */
  get trust(): DevcontainerTrust {
    this.trustStore ??= devcontainerTrust(this.paths)
    return this.trustStore
  }

  /** Ce qui distingue cette instance de Solera d'une autre dans le même namespace. */
  private get instance(): string {
    return createHash('sha256').update(this.paths.data).digest('hex').slice(0, 8)
  }

  podName(projectId: string): string {
    return podNameOf(this.instance, projectId)
  }

  /** La mémoire qu'un projet peut donner à son pod : son défaut et son plafond, en octets (#310). */
  get memory(): { default: number; max: number } {
    return { default: this.settings.memory.limit, max: this.settings.memory.max }
  }

  /** Le budget du pod d'un projet : son réglage, ramené au plafond, sinon le défaut du chart. */
  private memoryBudgetOf(project: Project): number {
    return Math.min(project.memoryLimit ?? this.settings.memory.limit, this.settings.memory.max)
  }

  /** Le projet a-t-il un `devcontainer.json`, le sien ou celui de Solera, ou à défaut l'image par défaut des pods ? */
  available(project: Project): boolean {
    return this.configPathOf(project) !== null || this.settings.defaultImage !== null
  }

  /**
   * La porte de confiance (#402), sur le `devcontainer.json` que le pod lira vraiment :
   * celui qu'un agent poserait sous le dossier des fils sans projet est ignoré, comme par
   * le pod lui-même, qui y prend l'image par défaut.
   */
  private assertTrusted(project: Project): void {
    if (project.id !== THREADS_POD_PROJECT) this.trust.assertTrusted(project)
  }

  private configPathOf(project: Project): string | null {
    // Le pod des fils prend toujours l'image par défaut : un `devcontainer.json` posé par
    // un agent dans `threads/` ne le change pas.
    if (project.id === THREADS_POD_PROJECT) return null
    return devcontainerConfigOf(project.workspacePath) ?? this.managed.configOf(project.id)
  }

  /** Le pseudo-projet des fils sans projet : leur dossier commun, dans `solera-data`. */
  get threads(): Project {
    return { id: THREADS_POD_PROJECT, workspacePath: this.paths.threads }
  }

  /**
   * Démarre le pod du projet s'il ne tourne pas, et y apporte le CLI de l'agent. Lève un
   * `ContainerRefusal`, avec sa raison, quand il ne peut pas servir.
   */
  async prepare(project: Project, need: ContainerNeed, confined: boolean): Promise<void> {
    refuseOtherAgents(need)
    // Avant tout, pod déjà démarré compris : un `devcontainer.json` changé redemande.
    this.assertTrusted(project)
    if (confined) {
      // Le pod de la session démarre à l'`open` de son fournisseur : ici, on vérifie
      // seulement que le `devcontainer.json` donne une image qu'il sait démarrer.
      await this.devcontainerOf(project)
      return
    }
    if (!this.available(project)) {
      throw new ContainerRefusal(
        'devcontainer_missing',
        `${project.workspacePath} has no .devcontainer/devcontainer.json, Solera keeps none for it, and this cluster has no default image: create one from the project settings to run it in a pod.`,
      )
    }
    const pod = await this.ensureRunning(project, need.onLog ?? (() => undefined), need.userId)
    if (need.userId && !this.homes.get(project.id)?.has(need.userId)) {
      throw new ContainerRefusal(
        'devcontainer_failed',
        'The pod of this project was started before your first session in it, and does not mount your Claude folder: restart it from Services.',
      )
    }
    if (need.agent) {
      const target = await this.target(pod)
      try {
        const inside = await this.agents.ensure(need.agent.kind, need.agent.version, target)
        pod.agents.set(binaryName(need.agent.binary), inside)
      } catch (err) {
        throw new ContainerRefusal(
          'devcontainer_failed',
          `The Linux ${need.agent.kind} CLI ${need.agent.version} could not be fetched for the pod: ${(err as Error).message}`,
        )
      }
    }
  }

  /**
   * Le pod d'une session confinée dans le dev container (#312), à
   * démarrer par son `open` : sur l'image du dev container du projet.
   */
  ephemeral(project: Project, scope: ConfinementScope, agent?: ContainerNeed['agent']): EphemeralPod {
    return new EphemeralPod(this.ephemeralLauncher, {
      project,
      agent: agent ?? null,
      plan: ephemeralPlan(scope),
      cwd: scope.workspaces[0]!,
    })
  }

  private readonly ephemeralLauncher: EphemeralPodLauncher = {
    start: (spec, onLog) => this.startEphemeral(spec, onLog),
    remove: (podName) => this.removeEphemeral(podName),
  }

  /**
   * Supprime les pods confinés de cette instance : au démarrage du serveur, ceux qu'un
   * serveur arrêté a laissés. Une seule réplique de Solera tourne sur ses données (le
   * volume est ReadWriteOnce) : aucun n'a plus de propriétaire. Rend leur nombre.
   */
  async sweepEphemeral(): Promise<number> {
    const selector = encodeURIComponent(`${INSTANCE_LABEL}=${this.instance},${CONFINED_LABEL}`)
    const list = await this.api.request<{ items: PodObject[] }>('GET', `/api/v1/namespaces/${this.namespace}/pods?labelSelector=${selector}`)
    const orphans = list?.items ?? []
    await Promise.all(orphans.map((pod) => this.removeEphemeral(pod.metadata.name)))
    return orphans.length
  }

  /**
   * Le fournisseur d'un projet dont le pod a été préparé. Juste après un redémarrage, une
   * session que l'hôte du pod porte encore est reprise avant tout démarrage (#640) : elle
   * reçoit le pod par son nom, sans son environnement de connexion, que le prochain
   * `prepare` relira.
   */
  provider(projectId: string): PodEnvironment {
    return this.environmentOf(this.startups.get(projectId) ?? this.bareRunning(this.podName(projectId)))
  }

  status(projectId: string): { starting: boolean; podName: string | null; failure: string | null } {
    return { ...this.startups.status(projectId), podName: this.startups.get(projectId)?.name ?? null }
  }

  startupLog(projectId: string): string[] {
    return this.startups.startupLog(projectId)
  }

  /** Les pods de cette instance dans le namespace, tels que l'API les décrit. */
  async list(): Promise<PodObject[]> {
    const selector = encodeURIComponent(`${INSTANCE_LABEL}=${this.instance}`)
    const list = await this.api.request<{ items: PodObject[] }>('GET', `/api/v1/namespaces/${this.namespace}/pods?labelSelector=${selector}`)
    return list?.items ?? []
  }

  /**
   * Arrête le pod d'un projet : il est supprimé, la prochaine session en recrée un.
   * Refusé pendant un démarrage, qui le recréerait aussitôt, ou garderait pour prêt un
   * pod supprimé sous lui.
   */
  async stop(projectId: string): Promise<void> {
    if (this.startups.isStarting(projectId)) throw new ContainerRefusal('devcontainer_failed', 'This pod is starting: stop it once it has started.')
    this.forget(projectId)
    await this.delete(this.podName(projectId))
  }

  /**
   * Recrée le pod d'un projet, `devcontainer.json` relu : c'est aussi ce qui prend une
   * nouvelle image ou un nouvel utilisateur. Long, suivi dans Services.
   */
  restart(project: Project): Promise<RunningPod> {
    // Avant de supprimer le pod : un refus le laisse tourner tel qu'il est.
    this.assertTrusted(project)
    return this.startups.replace(project.id, 'This pod is already starting.', async () => {
      this.forget(project.id)
      await this.delete(this.podName(project.id))
      return this.start(project, () => undefined, undefined)
    })
  }

  /**
   * Le dossier où les services docker-compose du pod d'un projet gardent leurs volumes
   * nommés (#386), dans `solera-data` : ils survivent au pod, comme un volume Docker.
   */
  serviceDataDir(projectId: string): string {
    if (!/^[A-Za-z0-9_-]+$/.test(projectId)) throw new ContainerRefusal('devcontainer_paths', `${projectId} is not a project id.`)
    return join(this.paths.data, SERVICE_DATA_ROOT, projectId)
  }

  /** Les services du pod du projet ont-ils écrit dans leurs volumes ? Des dossiers vides n'en sont pas. */
  hasServiceData(projectId: string): boolean {
    try {
      const root = this.serviceDataDir(projectId)
      return readdirSync(root).some((volume) => {
        try {
          return readdirSync(join(root, volume)).length > 0
        } catch {
          return false
        }
      })
    } catch {
      return false
    }
  }

  /**
   * Repart de zéro : le pod est supprimé, les volumes de ses services effacés, puis il
   * est recréé. Refusé pendant un démarrage, comme l'arrêt.
   */
  resetServiceData(project: Project): Promise<RunningPod> {
    this.assertTrusted(project)
    return this.startups.replace(project.id, 'This pod is starting: reset its data once it has started.', async () => {
      this.forget(project.id)
      await this.eraseServiceData(project.id)
      return this.start(project, () => undefined, undefined)
    })
  }

  /** Un projet supprimé : son pod s'arrête, et les données de ses services partent avec lui. */
  async removeProject(projectId: string): Promise<void> {
    await this.startups.settled(projectId)
    this.forget(projectId)
    await this.eraseServiceData(projectId)
  }

  /** Les ports du pod d'un projet publiés sur le tailnet ; vide sans aperçu ou sans pod. */
  forwardedPorts(projectId: string): ForwardedPortDto[] {
    return this.previews?.list(projectId) ?? []
  }

  forget(projectId: string): void {
    this.previews?.unwatch(projectId)
    this.startups.forget(projectId)
  }

  /** La fin de la sortie du conteneur. */
  async output(podName: string): Promise<string> {
    try {
      return await this.api.text(`/api/v1/namespaces/${this.namespace}/pods/${podName}/log?tailLines=300`)
    } catch (err) {
      return (err as Error).message
    }
  }

  /**
   * La mémoire du conteneur `dev` (cgroup v2, sinon v1) et ses tables de sockets, pour
   * Services et pour l'admission d'une session (#310). La mémoire est celle de travail,
   * cache de fichiers inactif retiré, comme le kubelet la compte. Les conteneurs des
   * services du pod ont leur propre cgroup : ils n'y figurent pas.
   */
  async usage(podName: string): Promise<{ memoryBytes: number | null; memoryLimitBytes: number | null; tcp: string }> {
    const result = await this.environmentOf(this.bareRunning(podName)).exec({
      command: '/bin/sh',
      args: ['-c', USAGE_SCRIPT],
      cwd: '/',
      timeoutMs: 10_000,
    })
    const [limit = '', current = '', stat = '', tcp = ''] = result.stdout.split('---\n')
    const memory = cgroupMemoryOf(limit, current, stat)
    return { memoryBytes: memory?.workingSet ?? null, memoryLimitBytes: memory?.limit ?? null, tcp }
  }

  private ensureRunning(project: Project, onLog: (line: string) => void, userId: string | undefined): Promise<RunningPod> {
    return this.startups.ensure(
      project.id,
      async (known) => podReady(await this.get(known.name)),
      () => this.start(project, onLog, userId),
    )
  }

  private start(project: Project, onLog: (line: string) => void, userId: string | undefined): Promise<RunningPod> {
    this.previews?.unwatch(project.id)
    return this.startups.journaled(
      project.id,
      onLog,
      (log) => this.startPod(project, log, userId),
      (err) => (err instanceof ContainerRefusal ? err : new ContainerRefusal('devcontainer_failed', kubeMessage(err))),
    )
  }

  /**
   * Le `devcontainer.json` du projet, lu, et ce qu'un pod en prend ; sans lui, l'image par
   * défaut des pods. Lève s'il manque sans image par défaut, ou s'il ne se lit pas.
   */
  private async devcontainerOf(project: Project): Promise<{ configuration: unknown; compose: DevcontainerCompose | null; devcontainer: PodDevcontainer }> {
    const configPath = this.configPathOf(project)
    if (!configPath) {
      if (!this.settings.defaultImage) throw new ContainerRefusal('devcontainer_missing', `${project.workspacePath} has no devcontainer.json.`)
      const configuration = { image: this.settings.defaultImage }
      return { configuration, compose: null, devcontainer: podDevcontainerOf(configuration, project.workspacePath, { managed: true, githubRepository: null }) }
    }
    this.assertTrusted(project)
    let configuration: unknown
    try {
      configuration = JSON.parse(stripJsonc(readFileSync(configPath, 'utf8')))
    } catch (err) {
      throw new ContainerRefusal('devcontainer_failed', `${configPath} cannot be read: ${(err as Error).message}`)
    }
    const compose = composeOf(configuration, configPath)
    const devcontainer = podDevcontainerOf(
      configuration,
      project.workspacePath,
      {
        managed: configPath !== devcontainerConfigOf(project.workspacePath),
        githubRepository: await githubRepositoryOfWorkspace(project.workspacePath),
      },
      compose?.dev ?? null,
    )
    return { configuration, compose, devcontainer }
  }

  private async startPod(project: Project, log: (line: string) => void, userId: string | undefined): Promise<RunningPod> {
    const { configuration, compose, devcontainer } = await this.devcontainerOf(project)
    const name = this.podName(project.id)
    const runners = this.requireRunners()
    let existing = await this.get(name)
    if (existing && (existing.metadata.deletionTimestamp || ['Failed', 'Succeeded'].includes(existing.status?.phase ?? ''))) {
      log(`Removing the previous pod ${name}`)
      await this.delete(name)
      existing = null
    }
    // Le jeton de son hôte, gardé par son Secret : un serveur redémarré le reprend, avec la
    // cible du conteneur, que son journal tourné ne dit peut-être plus.
    const kept = existing ? await this.runnerSecret(existing) : null
    const token = kept?.token ?? null
    if (existing && !token) {
      log(`The pod ${name} has no runner host (started by an older Solera, or its Secret is gone): it is recreated.`)
      await this.delete(name)
      existing = null
    }
    if (existing && token) runners.hosts.provision(podRunnerKey(name), token)
    if (!existing) {
      const homes = sessionUsers(this.usersOf, project.id, userId)
      const services = this.servicesOf(compose, 'shared', project, devcontainer, log)
      const manifest = podManifest({
        name,
        namespace: this.namespace,
        projectId: project.id,
        instance: this.instance,
        devcontainer,
        workspace: { claim: this.settings.workspaceClaim, mounts: project.id === THREADS_POD_PROJECT ? [] : [this.workspaceMount(project)] },
        data: { claim: this.settings.dataClaim, mounts: await this.dataMounts(project, homes) },
        memory: devMemoryOf(this.memoryBudgetOf(project), services?.memoryLimits ?? [], this.settings.memory.request),
        services,
        runner: await this.runnerPlan(name),
      })
      await this.assertRestricted()
      await this.createRunnerSecret({ name, namespace: this.namespace, instance: this.instance, projectId: project.id })
      log(`Creating the pod ${name} from ${devcontainer.image} in ${this.namespace}`)
      if (services && services.names.length > 0) log(`With its docker-compose services: ${services.names.join(', ')}`)
      try {
        const created = await this.api.request<PodObject>('POST', `/api/v1/namespaces/${this.namespace}/pods`, manifest)
        await this.ownSecret(name, created)
      } catch (err) {
        if (!(err instanceof KubeError && err.status === 409)) {
          // Sans pod, son Secret n'aurait personne pour l'emporter.
          await this.deleteRunnerSecret(name).catch(() => undefined)
          throw new ContainerRefusal('devcontainer_failed', kubeMessage(err))
        }
        // Créé entre-temps par un autre démarrage : il monte ce Secret, qui lui appartient.
        await this.ownSecret(name, await this.get(name))
      }
    } else {
      log(`Using the pod ${name}, already in ${this.namespace}`)
      const entry = existing.spec?.containers?.find((container) => container.name === POD_CONTAINER)?.command?.[4]
      const current = await runners.bundle.ensureBundle().catch(() => null)
      if (entry && current && entry !== current) {
        log('This pod runs the runner host of an earlier Solera: restart it from Services to update it.')
      }
      const running = existing.spec?.containers?.find((container) => container.name === POD_CONTAINER)?.resources?.limits?.memory
      // Les services du pod gardent leur part du budget : seul le reste revient au dev container.
      const serviceLimits = (existing.spec?.containers ?? []).flatMap((container) => {
        const bytes = container.name !== POD_CONTAINER && container.resources?.limits?.memory ? bytesOfQuantity(container.resources.limits.memory) : null
        return bytes === null ? [] : [bytes]
      })
      let wanted: string | null = null
      try {
        wanted = devMemoryOf(this.memoryBudgetOf(project), serviceLimits, this.settings.memory.request).limit
      } catch (err) {
        log((err as Error).message)
      }
      if (running && wanted && bytesOfQuantity(running) !== bytesOfQuantity(wanted)) {
        log(`This pod runs with ${running} of memory, and the project now asks for ${wanted}: restart it from Services to apply it.`)
      }
    }
    const ready = await this.waitReady(name, log, devcontainer.prebuilt)
    this.homes.set(project.id, mountedHomes(ready))
    const uid = ready.metadata.uid
    const pod: RunningPod = {
      name,
      namespace: this.namespace,
      workspace: project.workspacePath,
      loginShell: '/bin/sh',
      env: {},
      agents: new Map(),
      soleraUrl: this.settings.soleraUrl,
      ...(kept?.target ? { target: kept.target } : {}),
    }
    await this.startRunnerHost(pod, log)
    await this.probe(pod, devcontainer, log)
    if (this.previews && uid) {
      // Vite refuse un nom d'hôte qu'il ne connaît pas : celui du tailnet en est un.
      pod.env[VITE_ALLOWED_HOSTS] ??= '.ts.net'
      this.previews.watch({
        projectId: project.id,
        workspacePath: project.workspacePath,
        pod: { name, uid },
        ports: podPortsConfig(portsConfigOf(configuration), compose),
        readSockets: () => this.sockets(name),
      })
    }
    return pod
  }

  /**
   * Démarre le pod d'une session confinée. Avant qu'aucune commande n'y tourne, chaque
   * montage est comparé, par son inode, au dossier que Solera voit au même chemin : le
   * kubelet suit les liens symboliques d'un sous-chemin, et un lien posé par un autre
   * agent entre la vérification et la création ouvrirait un autre dossier du volume.
   */
  private async startEphemeral(spec: EphemeralPodSpec, log: (line: string) => void): Promise<PodEnvironment> {
    const project = spec.project
    const read = await this.devcontainerOf(project)
    const devcontainer = read.devcontainer
    // Toujours une copie des services à la session (#380, #409) : des volumes vides, rien
    // du projet ni de `solera-data`, perdus avec le pod. Le pod confiné ne publie aucun
    // port, et ceux du pod du projet lui sont injoignables (la NetworkPolicy de
    // `solera-envs` n'ouvre pas un pod à l'autre).
    const services = this.servicesOf(read.compose, 'copy', project, { ...devcontainer, forwardPorts: [] }, log)
    // La limite du projet (#310) vaut aussi pour chacun de ses pods confinés, services
    // compris ; la réservation reste celle du chart, que le quota de solera-envs compte
    // pod par pod.
    const memory = devMemoryOf(this.memoryBudgetOf(project), services?.memoryLimits ?? [], this.settings.memory.request)
    const mounts = confinedMounts(spec.plan, { workspaceDir: this.settings.workspaceDir, dataDir: this.paths.data }, this.agents.root)
    for (const path of mounts.skipped) log(`Not mounted in the confined pod: ${path}`)
    await mkdir(this.agents.root, { recursive: true })
    const all = [...mounts.workspace, ...mounts.data]
    // Les chemins de la portée sont déjà réels ; un lien posé depuis se voit ici.
    for (const mount of all) {
      const source = mount.mountPath === AGENTS_MOUNT ? this.agents.root : mount.mountPath
      if (realpathSync(source) !== source) {
        throw new ContainerRefusal('devcontainer_unconfined', `${source} goes through a symbolic link: it cannot be mounted in a confined pod.`)
      }
    }
    const id = randomUUID()
    const name = `solera-confined-${this.instance}-${id.slice(0, 8)}`
    const runner = await this.runnerPlan(name)
    const manifest = podManifest({
      name,
      namespace: this.namespace,
      projectId: project.id,
      instance: this.instance,
      devcontainer: { ...devcontainer, forwardPorts: [] },
      workspace: { claim: this.settings.workspaceClaim, mounts: mounts.workspace },
      data: { claim: this.settings.dataClaim, mounts: mounts.data },
      memory,
      workingDir: spec.cwd,
      confined: id,
      services,
      runner,
    })
    await this.assertRestricted()
    log(`Creating the confined pod ${name} from ${devcontainer.image} in ${this.namespace}`)
    if (services && services.names.length > 0) log(`With its own copy of the docker-compose services: ${services.names.join(', ')}`)
    try {
      await this.createRunnerSecret({ name, namespace: this.namespace, instance: this.instance, projectId: project.id, confined: id })
      const created = await this.api.request<PodObject>('POST', `/api/v1/namespaces/${this.namespace}/pods`, manifest)
      await this.ownSecret(name, created)
    } catch (err) {
      await this.removeEphemeral(name).catch(() => undefined)
      throw new ContainerRefusal('devcontainer_failed', kubeMessage(err))
    }
    try {
      await this.waitReady(name, log, devcontainer.prebuilt)
      if (services && services.containers.length > 0) await this.waitServices(name, log)
      const pod: RunningPod = {
        name,
        namespace: this.namespace,
        workspace: spec.cwd,
        loginShell: '/bin/sh',
        env: {},
        agents: new Map(),
        soleraUrl: this.settings.soleraUrl,
      }
      await this.startRunnerHost(pod, log)
      // Avant qu'aucune commande de l'agent n'y tourne : seul l'hôte, lancé du cache des
      // CLI en lecture seule, a tourné jusqu'ici.
      await this.verifyMounts(pod, all.map((mount) => ({ inside: mount.mountPath, source: mount.mountPath === AGENTS_MOUNT ? this.agents.root : mount.mountPath })))
      await this.probe(pod, devcontainer, log)
      // Sans utilisateur à l'uid 1000 dans l'image, un home privé dans le tmp du pod.
      pod.env.HOME ||= '/tmp/solera-home'
      pod.env = { ...pod.env, ...spec.plan.env }
      await this.linkHome(pod, spec.plan.homeLinks)
      const agent = spec.agent
      if (agent) {
        const inside = await this.agents.ensure(agent.kind, agent.version, await this.target(pod)).catch((err: Error) => {
          throw new ContainerRefusal('devcontainer_failed', `The Linux ${agent.kind} CLI ${agent.version} could not be fetched for the pod: ${err.message}`)
        })
        pod.agents.set(binaryName(agent.binary), inside)
      }
      return this.environmentOf(pod, DEVCONTAINER_WORKSPACE_ENVIRONMENT)
    } catch (err) {
      await this.removeEphemeral(name).catch(() => undefined)
      if (err instanceof ContainerRefusal) throw err
      throw new ContainerRefusal('devcontainer_failed', kubeMessage(err))
    }
  }

  /** Les services docker-compose d'un pod, et ce que le pod n'en reprend pas, au journal. */
  private servicesOf(
    compose: DevcontainerCompose | null,
    mode: ServicesPlan['mode'],
    project: Project,
    devcontainer: PodDevcontainer,
    log: (line: string) => void,
  ): PodServices | null {
    if (!compose) return null
    const services = podServicesOf(compose, {
      mode,
      devImage: devcontainer.image,
      workspace: { root: this.settings.workspaceDir, project: project.workspacePath },
      exists: existsSync,
      devPorts: devcontainer.forwardPorts,
      // Les volumes nommés du pod du projet survivent à lui (#386) ; ceux d'une copie, non.
      ...(mode === 'shared' ? { persist: { subPath: subPathOf(this.paths.data, this.serviceDataDir(project.id))! } } : {}),
    })
    for (const note of services.notes) log(note)
    // Créés ici, au nom de l'uid de Solera (1000) : le kubelet créerait un sous-chemin absent au nom de root.
    for (const subPath of services.persisted) mkdirSync(join(this.paths.data, subPath), { recursive: true })
    if (services.persisted.length > 0) log(`The named volumes of its services are kept in ${this.serviceDataDir(project.id)}`)
    return services
  }

  /** Supprime un pod confiné, sans attendre qu'il ait disparu : son nom ne resservira pas. */
  private async removeEphemeral(podName: string): Promise<void> {
    this.runners?.hosts.retire(podRunnerKey(podName))
    await this.api.request('DELETE', `/api/v1/namespaces/${this.namespace}/pods/${podName}`, undefined, { missingOk: true })
    await this.deleteRunnerSecret(podName)
  }

  /** Le Node et le bundle de l'hôte, vus du pod ; le bundle copié avant que le pod existe. */
  private async runnerPlan(name: string): Promise<PodRunnerPlan> {
    let entry: string
    try {
      entry = await this.requireRunners().bundle.ensureBundle()
    } catch (err) {
      throw new ContainerRefusal('devcontainer_failed', `The runner host could not be prepared for the pod: ${(err as Error).message}`)
    }
    return { secret: name, nodeDir: posix.join(AGENTS_MOUNT, RunnerBundle.nodeBase()), entry }
  }

  /**
   * Le Secret du boot de l'hôte d'un pod, avec un jeton neuf : avant le pod, qui le monte.
   * Un Secret du même nom, laissé par un pod disparu, est remplacé.
   */
  private async createRunnerSecret(plan: { name: string; namespace: string; instance: string; projectId: string | null; confined?: string }): Promise<void> {
    const boot = {
      ...this.requireRunners().hosts.provision(podRunnerKey(plan.name)),
      spoolDir: POD_SPOOL_DIR,
      bundledPty: true,
      // Ce que ses runners lisent de leur environnement, comme dans un conteneur (#653).
      environment: plan.confined ? DEVCONTAINER_WORKSPACE_ENVIRONMENT : DEVCONTAINER_ENVIRONMENT,
    }
    await this.deleteRunnerSecret(plan.name)
    await this.api.request('POST', `/api/v1/namespaces/${this.namespace}/secrets`, runnerSecretManifest(plan, boot))
  }

  /**
   * Le Secret appartient à son pod : le ramasse-miettes de Kubernetes le supprime avec
   * lui, même supprimé hors de Solera.
   */
  private async ownSecret(name: string, pod: PodObject | null): Promise<void> {
    const uid = pod?.metadata.uid
    if (!uid) return
    await this.api.request(
      'PATCH',
      `/api/v1/namespaces/${this.namespace}/secrets/${name}`,
      { metadata: { ownerReferences: [{ apiVersion: 'v1', kind: 'Pod', name, uid }] } },
      { contentType: 'application/merge-patch+json' },
    )
  }

  private async deleteRunnerSecret(name: string): Promise<void> {
    await this.api.request('DELETE', `/api/v1/namespaces/${this.namespace}/secrets/${name}`, undefined, { missingOk: true })
  }

  /**
   * Le jeton de l'hôte d'un pod qui tourne, lu dans son Secret, et la cible que Solera y
   * a notée ; null pour un pod sans hôte (démarré par un Solera d'avant #652) ou dont le
   * Secret a disparu.
   */
  private async runnerSecret(pod: PodObject): Promise<{ token: string; target: LinuxTarget | null } | null> {
    const mounted = pod.spec?.volumes?.some((volume) => volume.name === RUNNER_VOLUME && volume.secret?.secretName === pod.metadata.name)
    if (!mounted) return null
    const secret = await this.api.request<{ metadata?: { annotations?: Record<string, string> }; data?: Record<string, string> }>(
      'GET',
      `/api/v1/namespaces/${this.namespace}/secrets/${pod.metadata.name}`,
      undefined,
      { missingOk: true },
    )
    const encoded = secret?.data?.[RUNNER_BOOT_FILE]
    if (!encoded) return null
    let token: unknown
    try {
      token = (JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')) as { token?: unknown }).token
    } catch {
      return null
    }
    if (typeof token !== 'string') return null
    return { token, target: parseTarget(secret?.metadata?.annotations?.[TARGET_ANNOTATION]) }
  }

  /**
   * Apporte à l'hôte du pod le Node de sa cible, que le conteneur dit au début de sa
   * sortie : la seule chose à savoir du pod avant que l'hôte y tourne, et qui ne passe
   * donc pas par lui. Le conteneur lance l'hôte dès que ce Node est là.
   */
  private async startRunnerHost(pod: RunningPod, log: (line: string) => void): Promise<void> {
    const target = await this.target(pod)
    try {
      await this.requireRunners().bundle.ensureNode(target)
    } catch (err) {
      throw new ContainerRefusal('devcontainer_failed', `Node could not be fetched for the runner host of the pod: ${(err as Error).message}`)
    }
    log(`Starting the runner host of the pod (linux-${target.arch}${target.musl ? '-musl' : ''})`)
  }

  /**
   * Chaque montage du pod est-il bien le dossier que Solera a vérifié ? L'inode vu dans
   * le pod doit être celui que Solera lit au même chemin. Lève sinon, pod supprimé par
   * l'appelant, avant qu'une commande de l'agent y tourne.
   */
  private async verifyMounts(pod: RunningPod, mounts: { inside: string; source: string }[]): Promise<void> {
    const result = await this.environmentOf(pod).exec({
      command: '/bin/sh',
      // Le premier mot de `ls -di` : l'inode, que `stat` n'a pas sous la même forme partout.
      args: ['-c', 'for p do i=$(ls -di -- "$p" 2>/dev/null) || i=-; i="${i#"${i%%[! ]*}"}"; echo "${i%% *}"; done', 'verify', ...mounts.map((mount) => mount.inside)],
      cwd: '/',
      timeoutMs: 30_000,
    })
    const inodes = result.stdout.trim().split('\n').map((line) => line.trim())
    mounts.forEach((mount, index) => {
      const expected = String(lstatSync(mount.source).ino)
      if (inodes[index] !== expected) {
        throw new ContainerRefusal(
          'devcontainer_unconfined',
          `The confined pod does not see ${mount.source} at ${mount.inside} (inode ${inodes[index] || 'none'}, expected ${expected}): a symbolic link was swapped in while it started.`,
        )
      }
    })
  }

  /** Les liens du home privé vers les dossiers montés : transcripts, consignes de l'utilisateur. */
  private async linkHome(pod: RunningPod, links: ConfinementScope['homeLinks']): Promise<void> {
    if (links.length === 0) return
    const result = await this.environmentOf(pod).exec({
      command: '/bin/sh',
      args: [
        '-c',
        'h="$0"; mkdir -p "$h" || exit 1; while [ $# -gt 1 ]; do mkdir -p "$h/$(dirname "$1")" && ln -sfn "$2" "$h/$1" || exit 1; shift 2; done',
        pod.env.HOME!,
        ...links.flatMap((link) => [link.path, link.target]),
      ],
      cwd: '/',
      timeoutMs: 30_000,
    })
    if (result.code !== 0) throw new ContainerRefusal('devcontainer_failed', `The private home of the confined pod could not be set up: ${result.stderr.trim()}`)
  }

  /** Les tables de sockets d'un pod, pour l'aperçu. */
  private async sockets(podName: string): Promise<string> {
    const result = await this.environmentOf(this.bareRunning(podName)).exec({
      command: '/bin/sh',
      args: ['-c', 'cat /proc/net/tcp /proc/net/tcp6 2>/dev/null'],
      cwd: '/',
      timeoutMs: 10_000,
    })
    return result.stdout
  }

  /** Un pod à qui l'on ne demande qu'une commande système : ni environnement, ni agent. */
  private bareRunning(podName: string): RunningPod {
    return { name: podName, namespace: this.namespace, workspace: '/', loginShell: '/bin/sh', env: {}, agents: new Map(), soleraUrl: this.settings.soleraUrl }
  }

  /** Attend que le conteneur soit prêt ; lève dès qu'il est coincé (image introuvable, configuration refusée). */
  private async waitReady(name: string, log: (line: string) => void, prebuilt: boolean): Promise<PodObject> {
    const deadline = Date.now() + START_TIMEOUT_MS
    let said = ''
    while (Date.now() < deadline) {
      const pod = await this.get(name)
      if (!pod) throw new ContainerRefusal('devcontainer_failed', `The pod ${name} disappeared while starting.`)
      if (podReady(pod)) return pod
      const state = devStatus(pod)?.state
      const waiting = state?.waiting
      const line = waiting?.reason ? `${waiting.reason}${waiting.message ? `: ${waiting.message}` : ''}` : (pod.status?.phase ?? 'Pending')
      if (line !== said) {
        log(line)
        said = line
      }
      if (waiting?.reason && STUCK.has(waiting.reason)) {
        const pull = prebuilt && waiting.reason === 'ImagePullBackOff' ? ` ${PULL_HINT}` : ''
        throw new ContainerRefusal('devcontainer_failed', `The pod cannot start: ${line}${pull}`)
      }
      // Un service compose dont l'image ne se tire pas bloque le pod entier : on le dit.
      const stuck = stuckService(pod)
      if (stuck) throw new ContainerRefusal('devcontainer_failed', `The pod cannot start: ${stuck}`)
      if (pod.status?.phase === 'Failed' || state?.terminated) {
        const terminated = state?.terminated
        throw new ContainerRefusal(
          'devcontainer_failed',
          `The pod stopped while starting${terminated ? ` (${terminated.reason ?? 'exit'} ${terminated.exitCode ?? ''}${terminated.message ? `: ${terminated.message}` : ''})` : ''}.`,
        )
      }
      await new Promise((resolve) => setTimeout(resolve, 1_000))
    }
    throw new ContainerRefusal('devcontainer_failed', `The pod ${name} was not ready after ${START_TIMEOUT_MS / 60_000} minutes.`)
  }

  /**
   * Attend que la copie des services d'un pod confiné tienne : chaque service tourne
   * depuis quelques secondes, ou, ponctuel, est sorti sans erreur. Lève dès qu'un service
   * est en panne : le pod ne le redémarrera pas. Passé le délai, la session démarre et
   * le journal dit ceux qui démarrent encore.
   */
  private async waitServices(name: string, log: (line: string) => void): Promise<void> {
    const deadline = Date.now() + SERVICES_TIMEOUT_MS
    let pending: string[] = []
    while (Date.now() < deadline) {
      const pod = await this.get(name)
      if (!pod) throw new ContainerRefusal('devcontainer_failed', `The pod ${name} disappeared while starting.`)
      const trouble = servicesTrouble(pod) ?? stuckService(pod)
      if (trouble) throw new ContainerRefusal('devcontainer_failed', `This session's copy of the docker-compose services cannot start: ${trouble}.`)
      const info = servicesInfoOf(pod)
      const statuses = new Map((pod.status?.containerStatuses ?? []).map((status) => [status.name, status]))
      pending = (pod.spec?.containers ?? []).flatMap((container) => {
        if (!container.name || container.name === POD_CONTAINER) return []
        const state = statuses.get(container.name)?.state
        const startedAt = Date.parse(state?.running?.startedAt ?? '')
        const settled = (!Number.isNaN(startedAt) && Date.now() - startedAt >= SERVICES_SETTLE_MS) || (info[container.name]?.oneShot && state?.terminated?.exitCode === 0)
        return settled ? [] : [serviceName(pod, container.name)]
      })
      if (pending.length === 0) return
      await new Promise((resolve) => setTimeout(resolve, 1_000))
    }
    log(`These docker-compose services are still starting: ${pending.join(', ')}.`)
  }

  /** Le shell de l'utilisateur, son environnement de connexion, et `remoteEnv` résolu dessus. */
  private async probe(pod: RunningPod, devcontainer: PodDevcontainer, log: (line: string) => void): Promise<void> {
    const bare = this.environmentOf(pod)
    const who = await bare.exec({
      command: '/bin/sh',
      args: ['-c', 'u=$(id -u); (getent passwd "$u" || grep "^[^:]*:[^:]*:$u:" /etc/passwd) | head -n 1'],
      cwd: '/',
      timeoutMs: 30_000,
    })
    const [user = '', , , , , home = '', shell = ''] = who.stdout.trim().split(':')
    pod.loginShell = shell || '/bin/sh'
    if (!user) log(`The image has no user with uid ${POD_UID}: commands run without a home folder.`)
    else if (devcontainer.user && devcontainer.user !== user && devcontainer.user !== 'root') {
      log(`The devcontainer.json asks for ${devcontainer.user}; the pod runs as ${user} (uid ${POD_UID}), the owner of Solera's files.`)
    }
    const env = await bare.exec({ command: pod.loginShell, args: ['-lc', 'env'], cwd: '/', timeoutMs: 30_000 }).catch(() => null)
    const probed = parseEnv(env?.stdout ?? '')
    if (home && !probed.HOME) probed.HOME = home
    pod.env = { ...probed, ...resolveContainerEnv(devcontainer.remoteEnv, probed) }
  }

  /**
   * La cible du conteneur, qu'il dit au début de sa sortie (`RUNNER_LAUNCHER`) : lue dans
   * le journal du pod, sans `exec`. Gardée sur le pod démarré.
   */
  private async target(pod: RunningPod): Promise<LinuxTarget> {
    if (pod.target) return pod.target
    const deadline = Date.now() + TARGET_TIMEOUT_MS
    let said: { machine: string; musl: boolean } | null = null
    for (;;) {
      try {
        said = targetOfLog(await this.api.text(`/api/v1/namespaces/${this.namespace}/pods/${pod.name}/log?container=${POD_CONTAINER}&limitBytes=4096`))
      } catch {
        said = null
      }
      if (said) break
      if (Date.now() >= deadline) throw new ContainerRefusal('devcontainer_failed', `The pod ${pod.name} did not say its architecture in its output.`)
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    const arch = targetArch(said.machine)
    if (!arch) {
      throw new ContainerRefusal('devcontainer_arch', `The pod runs on ${said.machine || 'an unknown architecture'}: the agent CLIs only exist for x86_64 and aarch64.`)
    }
    pod.target = { arch, musl: said.musl }
    // Noté sur son Secret : le journal tourne, et la ligne du démarrage s'y perd (10 Mio
    // de sortie de l'hôte). Un serveur redémarré la relira là.
    await this.api
      .request(
        'PATCH',
        `/api/v1/namespaces/${this.namespace}/secrets/${pod.name}`,
        { metadata: { annotations: { [TARGET_ANNOTATION]: targetLabel(pod.target) } } },
        { contentType: 'application/merge-patch+json' },
      )
      .catch(() => undefined)
    return pod.target
  }

  private workspaceMount(project: Project): VolumeMount {
    const subPath = subPathOf(this.settings.workspaceDir, project.workspacePath)
    if (!subPath) {
      throw new ContainerRefusal(
        'devcontainer_paths',
        `${project.workspacePath} is not under ${this.settings.workspaceDir}, the projects volume the pods mount: move the project there.`,
      )
    }
    return { subPath, mountPath: project.workspacePath, readOnly: false }
  }

  /**
   * Ce que le pod monte du volume de données, chaque dossier au même chemin que dans
   * Solera, et toujours le dossier final (ADR 0002, #307) : un parent où l'agent peut
   * écrire lui permettrait d'y poser un lien vers la racine du volume, que le kubelet
   * suivrait au pod suivant. Les dossiers sont créés ici : le kubelet créerait sinon un
   * sous-chemin absent au nom de root.
   */
  private async dataMounts(project: Project, homes: string[]): Promise<VolumeMount[]> {
    const data = this.paths.data
    const writable =
      project.id === THREADS_POD_PROJECT
        ? [this.paths.threads, join(this.paths.memory, 'threads')]
        : [join(this.paths.worktrees, project.id), join(this.paths.memory, 'projects', project.id)]
    const accounts = homes.map((userId) => join(this.paths.containerHomes, userId))
    const readOnly = [this.paths.attachments, this.paths.skillLibrary]
    for (const dir of [...writable, ...readOnly, this.agents.root]) await mkdir(dir, { recursive: true })
    for (const dir of accounts) await privateDir(dir)
    writable.push(...accounts)
    const mount = (dir: string, mountPath: string, ro: boolean): VolumeMount => {
      const subPath = subPathOf(data, dir)
      if (!subPath) throw new ContainerRefusal('devcontainer_paths', `${dir} is not in Solera's data folder ${data}.`)
      return { subPath, mountPath, readOnly: ro }
    }
    return [
      ...writable.map((dir) => mount(dir, dir, false)),
      ...readOnly.map((dir) => mount(dir, dir, true)),
      mount(this.agents.root, AGENTS_MOUNT, true),
    ]
  }

  /**
   * Refuse de créer un pod tant que le namespace n'applique pas Pod Security `restricted`
   * (#418) : c'est lui qui interdit à un pod d'agent root, capacités et dossiers de l'hôte.
   * Relu à chaque création, pour qu'un label retiré se voie au pod suivant. Le chart donne
   * le droit de lire ce namespace, et lui seul.
   */
  private async assertRestricted(): Promise<void> {
    let namespace: { metadata?: { labels?: Record<string, string> } } | null
    try {
      namespace = await this.api.request('GET', `/api/v1/namespaces/${this.namespace}`, undefined, { missingOk: true })
    } catch (err) {
      throw new ContainerRefusal(
        'devcontainer_failed',
        `Solera cannot read the namespace ${this.namespace} to check its Pod Security level (${kubeMessage(err)}): it starts no pod there until it can.`,
      )
    }
    if (!namespace) throw new ContainerRefusal('devcontainer_failed', `The namespace ${this.namespace} does not exist.`)
    const level = namespace.metadata?.labels?.[POD_SECURITY_ENFORCE]
    if (level !== 'restricted') {
      throw new ContainerRefusal(
        'devcontainer_failed',
        `The namespace ${this.namespace} enforces Pod Security ${level ? `"${level}"` : 'no level'}, not "restricted": Solera starts no pod there. Label it ${POD_SECURITY_ENFORCE}=restricted.`,
      )
    }
  }

  private get(name: string): Promise<PodObject | null> {
    return this.api.request<PodObject>('GET', `/api/v1/namespaces/${this.namespace}/pods/${name}`, undefined, { missingOk: true })
  }

  /**
   * Supprime un pod et attend qu'il ait disparu : son nom se réutilise tout de suite.
   * Rend false si, à l'échéance, il est encore là.
   */
  private async delete(name: string, timeoutMs = 60_000): Promise<boolean> {
    this.runners?.hosts.retire(podRunnerKey(name))
    await this.api.request('DELETE', `/api/v1/namespaces/${this.namespace}/pods/${name}`, undefined, { missingOk: true })
    await this.deleteRunnerSecret(name)
    const deadline = Date.now() + timeoutMs
    for (;;) {
      if (!(await this.get(name))) return true
      if (Date.now() >= deadline) return false
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
  }

  /**
   * Supprime le pod d'un projet puis efface les volumes de ses services. Refusé tant
   * que le pod existe : ses services écriraient encore dans les dossiers effacés.
   */
  private async eraseServiceData(projectId: string): Promise<void> {
    if (!(await this.delete(this.podName(projectId), this.deleteTimeoutMs))) {
      throw new ContainerRefusal('devcontainer_failed', 'The pod of this project is still being removed: its services\' data was not erased. Try again in a moment.')
    }
    await rm(this.serviceDataDir(projectId), { recursive: true, force: true })
  }
}

/** Le résolveur refuse déjà ces CLI (`podAgentRefusal`) ; ceci garde un appel direct. */
function refuseOtherAgents(need: ContainerNeed): void {
  const refusal = podAgentRefusal(need.agent?.kind ?? null)
  if (refusal) throw new ContainerRefusal('pod_agent_unsupported', refusal.message, refusal.params)
}

/** Le pod tourne et son conteneur est prêt. */
export function podReady(pod: PodObject | null): boolean {
  return !!pod && !pod.metadata.deletionTimestamp && pod.status?.phase === 'Running' && devStatus(pod)?.ready === true
}

/** L'état du dev container dans un pod, ses services compose à part. */
export function devStatus(pod: PodObject): ContainerStatus | undefined {
  const statuses = pod.status?.containerStatuses
  return statuses?.find((status) => status.name === POD_CONTAINER) ?? (statuses?.length === 1 ? statuses[0] : undefined)
}

/**
 * Un service compose ou la préparation des volumes, coincé pour de bon : ce qu'il en
 * dit ; null sinon. Un service qui redémarre en boucle n'empêche pas le dev container
 * de servir, comme sous Docker : il ne compte que pour la préparation, qui le bloque.
 */
export function stuckService(pod: PodObject): string | null {
  const statuses = [
    ...(pod.status?.initContainerStatuses ?? []).map((status) => ({ status, blocking: true })),
    ...(pod.status?.containerStatuses ?? []).map((status) => ({ status, blocking: false })),
  ]
  for (const { status, blocking } of statuses) {
    if (status.name === POD_CONTAINER) continue
    const waiting = status.state?.waiting
    if (waiting?.reason && STUCK.has(waiting.reason) && (blocking || waiting.reason !== 'CrashLoopBackOff')) {
      return `${serviceOfContainer(pod, status.name ?? '')}: ${waiting.reason}${waiting.message ? `: ${waiting.message}` : ''}`
    }
  }
  return null
}

/** Les raisons d'attente d'un conteneur en panne, pour Services. */
export const FAILING = /BackOff|Err|Invalid/

/**
 * Ce qui ne va pas dans les services compose d'un pod prêt : un service qui redémarre en
 * boucle, par exemple, ou qui est sorti, ce qui dans un pod confiné (#380) est pour de
 * bon. Un service ponctuel sorti sans erreur n'est pas en panne : il a fait son travail,
 * ou ne fait que le relancer.
 */
export function servicesTrouble(pod: PodObject): string | null {
  const info = servicesInfoOf(pod)
  const troubles = (pod.status?.containerStatuses ?? []).flatMap((status) => {
    if (status.name === POD_CONTAINER) return []
    const oneShot = info[status.name ?? '']?.oneShot ?? false
    const reason = status.state?.waiting?.reason
    const ended = status.state?.terminated
    let trouble: string | null = null
    if (reason && FAILING.test(reason)) {
      trouble = oneShot && reason === 'CrashLoopBackOff' && status.lastState?.terminated?.exitCode === 0 ? null : reason
    } else if (ended && !(oneShot && ended.exitCode === 0)) {
      trouble = `exited with code ${ended.exitCode ?? '?'}${ended.reason ? ` (${ended.reason})` : ''}`
    }
    return trouble ? [`${serviceOfContainer(pod, status.name ?? '')}: ${trouble}`] : []
  })
  return troubles.length === 0 ? null : troubles.join('; ')
}

/** Le nom d'un conteneur, dit comme le service qu'il porte. */
function serviceOfContainer(pod: PodObject, name: string): string {
  return name === PREPARE_CONTAINER ? 'the preparation of the docker-compose volumes' : `the docker-compose service ${serviceName(pod, name)}`
}

/** Le nom compose d'un conteneur de service, d'après l'annotation du pod, sinon son nom sans préfixe. */
function serviceName(pod: PodObject, container: string): string {
  return servicesInfoOf(pod)[container]?.service ?? container.replace(new RegExp(`^${SERVICE_CONTAINER_PREFIX}`), '')
}

function servicesInfoOf(pod: PodObject): Record<string, ServiceContainerInfo> {
  try {
    const parsed = JSON.parse(pod.metadata.annotations?.[SERVICES_ANNOTATION] ?? '{}') as unknown
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, ServiceContainerInfo>) : {}
  } catch {
    return {}
  }
}

/** Les services compose d'un `devcontainer.json`, lus sans Docker ; null s'il n'en a pas. */
function composeOf(configuration: unknown, configPath: string): DevcontainerCompose | null {
  if ((configuration as { dockerComposeFile?: unknown } | null)?.dockerComposeFile === undefined) return null
  return devcontainerComposeOf(configuration, configPath)
}

/** Les services compose d'un pod, d'après ses conteneurs : pour Services. */
export function servicesOfPod(pod: PodObject): string[] {
  return (pod.spec?.containers ?? []).flatMap((container) =>
    container.name && container.name !== POD_CONTAINER ? [serviceName(pod, container.name)] : [],
  )
}

/** Les utilisateurs dont un pod monte le home de CLI, lus dans ses montages. */
export function mountedHomes(pod: PodObject): Set<string> {
  const homes = new Set<string>()
  const dev = pod.spec?.containers?.find((container) => container.name === POD_CONTAINER) ?? pod.spec?.containers?.[0]
  for (const mount of dev?.volumeMounts ?? []) {
    const match = /^container-homes\/([^/]+)$/.exec(mount.subPath ?? '')
    if (match) homes.add(match[1]!)
  }
  return homes
}

/** Le pod d'une session confinée (#312), pas celui d'un projet. */
export function isConfinedPod(pod: PodObject): boolean {
  return pod.metadata.labels?.[CONFINED_LABEL] !== undefined
}

/** Le projet d'un pod, d'après son label. */
export function projectOfPod(pod: PodObject): string | null {
  return pod.metadata.labels?.[PROJECT_LABEL] ?? null
}

/** Une erreur de l'API, dite pour une personne : un refus des règles du namespace se reconnaît. */
function kubeMessage(err: unknown): string {
  if (err instanceof KubeError) {
    if (err.status === 403) return `The cluster refused: ${err.message}`
    return `Kubernetes answered ${err.status}${err.reason ? ` ${err.reason}` : ''}: ${err.message}`
  }
  return (err as Error).message
}

/** Le dépôt GitHub du remote `origin`, pour nommer l'image préconstruite ; null sans lui. */
async function githubRepositoryOfWorkspace(workspacePath: string): Promise<string | null> {
  try {
    const { stdout } = await run('git', ['-C', workspacePath, 'remote', 'get-url', 'origin'], { timeout: 5_000 })
    return githubRepositoryOf(stdout)
  } catch {
    return null
  }
}
