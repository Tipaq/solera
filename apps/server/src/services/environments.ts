import { execFile } from 'node:child_process'
import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import {
  environmentServiceId,
  type ForwardedPortDto,
  type ServiceEnvironmentEngine,
  type ServiceEnvironmentKind,
  type ServiceEnvironmentState,
  type ServiceEnvironmentTerminal,
} from '@solera/protocol'
import { resolveBinary } from '../agents/cli-binary.js'
import { ConfinedEnvironment } from '../environments/confined/confined.js'
import type { Devcontainers } from '../environments/devcontainer/containers.js'
import { DevcontainerEnvironment } from '../environments/devcontainer/environment.js'
import { EphemeralContainer } from '../environments/devcontainer/ephemeral.js'
import { vscodeIn } from '../environments/devcontainer/running.js'
import { EphemeralPod } from '../environments/kubernetes/confined.js'
import { PodEnvironment } from '../environments/kubernetes/environment.js'
import { devStatus, FAILING, isConfinedPod, podReady, projectOfPod, servicesOfPod, servicesTrouble, type PodEnvironments, type PodObject } from '../environments/kubernetes/pods.js'
import type { EnvironmentProvider } from '../environments/provider.js'
import { listeningSockets } from './processes.js'

const run = promisify(execFile)
const DOCKER_TIMEOUT_MS = 10_000
/** La taille d'un conteneur coûte un parcours de sa couche : relue au plus chaque minute. */
const DISK_EVERY_MS = 60_000
/** Un scan sert les requêtes qui arrivent dans ce délai : deux onglets ne doublent pas `docker stats`. */
const SCAN_EVERY_MS = 4_000
/** Ce que le journal montre de la sortie d'un conteneur. */
const LOG_LINES = 300

/**
 * Un environnement tel que le serveur le voit, avant qu'on décide qui peut le voir : les
 * sessions et les terminaux qui s'en servent, son état, sa consommation.
 */
export interface ScannedEnvironment {
  id: string
  kind: ServiceEnvironmentKind
  engine: ServiceEnvironmentEngine
  name: string | null
  state: ServiceEnvironmentState
  error: string | null
  projectId: string | null
  conversationIds: string[]
  terminals: ServiceEnvironmentTerminal[]
  vscodeAttached: boolean
  cpu: number | null
  memoryBytes: number | null
  /** La limite qui fait tomber l'environnement : celle du conteneur `dev` d'un pod (#310). */
  memoryLimitBytes: number | null
  diskBytes: number | null
  imageBytes: number | null
  ports: number[]
  forwardedPorts: ForwardedPortDto[]
  startedAt: number | null
  companions: string[]
  /** Le conteneur principal, puis ceux de son docker-compose. */
  containerIds: string[]
  /** Les processus d'un bac à sable sur l'hôte : sa consommation se lit dans le scan des processus. */
  pids: number[]
  /** La session dont un bac à sable est le seul : l'arrêter, c'est l'arrêter. */
  owner: { conversationId: string } | null
  /** Le pod d'un projet dont rien ne se sert : quand il s'arrêtera faute d'usage (#741). */
  idleStopsAt?: number | null
  /** Le pod d'un projet arrêté faute d'usage, et quand (#741). */
  idleStoppedAt?: number | null
}

/** Ce que l'inventaire lit du reste du serveur. */
export interface EnvironmentSources {
  sessions: { liveEnvironments(): { conversationId: string; environment: EnvironmentProvider }[] }
  terminals: { live(): { id: string; projectId: string; title: string; pid: number; environment: EnvironmentProvider }[] }
  devcontainers: Devcontainers | null
  /** Dans un cluster, les pods des projets, qui remplacent leurs dev containers Docker (ADR 0002). */
  pods?: PodEnvironments | null
  /** Les projets, pour reconnaître un dev container à son dossier. */
  projects(): { id: string; workspacePath: string }[]
  /** Le projet d'une session, pour un bac à sable. */
  projectOf(conversationId: string): string | null
}

/** Un conteneur tel que `docker ps` le décrit, réduit à ce qu'on lit. */
export interface DockerContainer {
  id: string
  name: string
  state: string
  status: string
  writableBytes: number | null
  imageBytes: number | null
  localFolder: string
  composeProject: string
  /** Le label du conteneur d'une session confinée (#145) ; vide pour un autre. */
  ephemeral: string
}

const PS_FORMAT = [
  '{{.ID}}',
  '{{.Names}}',
  '{{.State}}',
  '{{.Status}}',
  '{{.Size}}',
  '{{.Label "devcontainer.local_folder"}}',
  '{{.Label "com.docker.compose.project"}}',
  '{{.Label "solera.ephemeral"}}',
].join('\t')

/** `docker ps --format PS_FORMAT`, ligne par ligne. */
export function parseDockerPs(output: string): DockerContainer[] {
  return output.split('\n').flatMap((line) => {
    const [id, name = '', state = '', status = '', size = '', localFolder = '', composeProject = '', ephemeral = ''] =
      line.split('\t')
    if (!id?.trim()) return []
    const sizes = parseContainerSize(size)
    return [{ id: id.trim(), name, state, status, ...sizes, localFolder, composeProject, ephemeral: ephemeral.trim() }]
  })
}

/** `73.7kB (virtual 1.77GB)` : la couche du conteneur, puis son image. Unités décimales. */
export function parseContainerSize(size: string): { writableBytes: number | null; imageBytes: number | null } {
  const match = /^\s*([\d.]+\s*[kMGTP]?B)\s*(?:\(virtual\s+([\d.]+\s*[kMGTP]?B)\))?/i.exec(size)
  if (!match) return { writableBytes: null, imageBytes: null }
  const writable = parseBytes(match[1]!)
  const virtual = match[2] ? parseBytes(match[2]) : null
  return { writableBytes: writable, imageBytes: virtual === null || writable === null ? virtual : Math.max(0, virtual - writable) }
}

const UNITS: Record<string, number> = {
  b: 1,
  kb: 1e3,
  mb: 1e6,
  gb: 1e9,
  tb: 1e12,
  pb: 1e15,
  kib: 1024,
  mib: 1024 ** 2,
  gib: 1024 ** 3,
  tib: 1024 ** 4,
}

/** `1.188MiB`, `73.7kB` : Docker écrit la mémoire en binaire, le disque en décimal. */
export function parseBytes(text: string): number | null {
  const match = /^\s*([\d.]+)\s*([a-z]*)\s*$/i.exec(text)
  if (!match) return null
  const factor = UNITS[(match[2] || 'b').toLowerCase()]
  return factor === undefined ? null : Math.round(Number(match[1]) * factor)
}

/** `docker stats --no-stream --format '{{.ID}}\t{{.CPUPerc}}\t{{.MemUsage}}'`, par id court. */
export function parseDockerStats(output: string): Map<string, { cpu: number | null; memoryBytes: number | null }> {
  const stats = new Map<string, { cpu: number | null; memoryBytes: number | null }>()
  for (const line of output.split('\n')) {
    const [id, cpu = '', memory = ''] = line.split('\t')
    if (!id?.trim()) continue
    const percent = Number.parseFloat(cpu)
    stats.set(id.trim().slice(0, 12), {
      // Docker donne un pourcentage d'un cœur, qui dépasse 100 sur plusieurs.
      cpu: Number.isFinite(percent) ? percent / 100 : null,
      memoryBytes: parseBytes(memory.split('/')[0] ?? ''),
    })
  }
  return stats
}

/**
 * L'état d'un dev container, d'après Docker et ce que Solera sait de son démarrage. Un
 * conteneur sorti sur un signal d'arrêt (`docker stop`, 137 ou 143) est arrêté, pas en
 * échec.
 */
export function containerState(
  container: Pick<DockerContainer, 'state' | 'status'> | null,
  solera: { starting: boolean; failure: string | null },
): { state: ServiceEnvironmentState; error: string | null } {
  if (solera.starting) return { state: 'starting', error: null }
  if (!container) return solera.failure ? { state: 'failed', error: solera.failure } : { state: 'stopped', error: null }
  switch (container.state) {
    case 'running':
      return { state: 'running', error: null }
    case 'created':
    case 'restarting':
      return { state: 'starting', error: null }
    case 'dead':
      return { state: 'failed', error: container.status }
    case 'exited': {
      const code = Number(/Exited \((\d+)\)/.exec(container.status)?.[1] ?? 0)
      if ([0, 137, 143].includes(code)) return { state: solera.failure ? 'failed' : 'stopped', error: solera.failure }
      return { state: 'failed', error: solera.failure ?? container.status }
    }
    default:
      return { state: 'stopped', error: null }
  }
}

/** L'état du pod d'un projet, d'après l'API et ce que Solera sait de son démarrage. */
export function podState(
  pod: PodObject | null,
  solera: { starting: boolean; failure: string | null },
): { state: ServiceEnvironmentState; error: string | null } {
  if (solera.starting) return { state: 'starting', error: null }
  if (!pod || pod.metadata.deletionTimestamp) return solera.failure ? { state: 'failed', error: solera.failure } : { state: 'stopped', error: null }
  if (podReady(pod)) return { state: 'running', error: servicesTrouble(pod) }
  const waiting = devStatus(pod)?.state?.waiting
  if (pod.status?.phase === 'Failed' || (waiting?.reason && FAILING.test(waiting.reason))) {
    return { state: 'failed', error: solera.failure ?? waiting?.message ?? waiting?.reason ?? pod.status?.phase ?? null }
  }
  return { state: 'starting', error: null }
}

/** Les ports en écoute d'un espace réseau, d'après ses tables `/proc/net/tcp*` mises bout à bout. */
export function listeningPorts(tables: string): number[] {
  return [...new Set(listeningSockets(tables).values())].sort((a, b) => a - b)
}

/**
 * La consommation d'un bac à sable : ses processus sur l'hôte, et tout ce qui en descend,
 * tels que le scan des processus les a repliés.
 */
export function sandboxUsage(
  pids: readonly number[],
  processes: readonly { id: string; pid: number; launcherPid: number | null; memoryBytes: number; ports: number[]; startedAt: number }[],
  cpuOf: (id: string) => number | null,
): { cpu: number | null; memoryBytes: number | null; ports: number[]; startedAt: number | null } {
  const roots = new Set(pids)
  const members = processes.filter((entry) => roots.has(entry.pid) || (entry.launcherPid !== null && roots.has(entry.launcherPid)))
  if (members.length === 0) return { cpu: null, memoryBytes: null, ports: [], startedAt: null }
  const loads = members.map((entry) => cpuOf(entry.id))
  const starts = members.filter((entry) => roots.has(entry.pid)).map((entry) => entry.startedAt)
  return {
    cpu: loads.every((load) => load === null) ? null : loads.reduce<number>((sum, load) => sum + (load ?? 0), 0),
    memoryBytes: members.reduce((sum, entry) => sum + entry.memoryBytes, 0),
    ports: [...new Set(members.flatMap((entry) => entry.ports))].sort((a, b) => a - b),
    startedAt: starts.length ? Math.min(...starts) : null,
  }
}

/**
 * Les environnements d'exécution que Solera fait tourner : les dev containers des
 * projets, que Docker tient hors de l'arbre de processus de Solera, et les bacs à sable
 * des sessions confinées, qui y sont.
 */
export class EnvironmentInventory {
  private cached: { at: number; entries: ScannedEnvironment[] } | null = null
  private pending: Promise<ScannedEnvironment[]> | null = null
  private sizes: { at: number; byId: Map<string, Pick<DockerContainer, 'writableBytes' | 'imageBytes'>> } | null = null
  private readonly dirSizes = new Map<string, { at: number; bytes: number }>()

  constructor(private readonly sources: EnvironmentSources) {}

  scan(fresh = false): Promise<ScannedEnvironment[]> {
    if (!fresh && this.cached && Date.now() - this.cached.at < SCAN_EVERY_MS) return Promise.resolve(this.cached.entries)
    this.pending ??= this.scanNow()
      .then((entries) => {
        this.cached = { at: Date.now(), entries }
        return entries
      })
      .finally(() => {
        this.pending = null
      })
    return this.pending
  }

  invalidate(): void {
    this.cached = null
  }

  /** Docker est-il là pour agir ? Vérifié avant d'arrêter les sessions qui s'en servent. */
  dockerAvailable(): boolean {
    return resolveBinary('docker') !== null
  }

  /** Arrête ou redémarre les conteneurs d'un dev container, docker-compose compris. */
  async control(containerIds: string[], action: 'stop' | 'restart'): Promise<void> {
    const docker = resolveBinary('docker')
    if (!docker) throw new Error('Docker is not on the PATH of the Solera server.')
    try {
      await run(docker, [action, ...containerIds], { timeout: 120_000, windowsHide: true })
    } catch (err) {
      throw new Error((err as { stderr?: string }).stderr?.trim() || (err as Error).message)
    }
    this.invalidate()
  }

  /** La fin de la sortie du conteneur principal, flux d'erreur compris. */
  async output(containerId: string): Promise<string> {
    const docker = resolveBinary('docker')
    if (!docker) return ''
    try {
      const { stdout, stderr } = await run(docker, ['logs', '--tail', String(LOG_LINES), containerId], {
        timeout: DOCKER_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
      })
      return [stdout, stderr].filter((part) => part.trim()).join('\n')
    } catch (err) {
      return (err as { stderr?: string }).stderr?.trim() || (err as Error).message
    }
  }

  private async scanNow(): Promise<ScannedEnvironment[]> {
    const [containers, pods, sandboxes] = await Promise.all([this.devcontainers(), this.pods(), this.sandboxes()])
    return [...containers, ...pods, ...sandboxes]
  }

  /**
   * Le pod de chaque projet dans le cluster (#308), et ceux que Solera démarre ou n'a pas
   * su démarrer. La mémoire est celle du cgroup du conteneur, lue dans le pod : le
   * compte de Solera n'a pas l'API des métriques.
   */
  private async pods(): Promise<ScannedEnvironment[]> {
    const pods = this.sources.pods
    if (!pods) return []
    const listed = await pods.list().catch(() => [] as PodObject[])
    const sessions = this.sources.sessions.liveEnvironments()
    const terminals = this.sources.terminals.live()
    // Les pods confinés (#312) sont ceux de leur session, listés avec les bacs à sable.
    const byProject = new Map(listed.flatMap((pod) => {
      const projectId = projectOfPod(pod)
      return projectId && !isConfinedPod(pod) ? [[projectId, pod] as const] : []
    }))
    const entries: ScannedEnvironment[] = []
    // Le pod partagé des sessions hors projet (#408) se pilote comme celui d'un projet (#731).
    for (const project of [...this.sources.projects(), pods.threads]) {
      const solera = pods.status(project.id)
      const pod = byProject.get(project.id) ?? null
      const idle = pods.idleStatus(project.id)
      // Arrêté faute d'usage, il reste dans la liste pour le dire (#741).
      if (!pod && !solera.starting && !solera.failure && idle.stoppedAt === null) continue
      const name = pod?.metadata.name ?? pods.podName(project.id)
      const matches = (environment: EnvironmentProvider) => PodEnvironment.runsIn(environment, name)
      const { state, error } = podState(pod, solera)
      const entry: ScannedEnvironment = {
        id: environmentServiceId({ kind: 'devcontainer', projectId: project.id }),
        kind: 'devcontainer',
        engine: 'kubernetes',
        name,
        state,
        error,
        projectId: project.id,
        conversationIds: sessions.filter((session) => matches(session.environment)).map((session) => session.conversationId),
        terminals: terminals
          .filter((terminal) => terminal.projectId === project.id && matches(terminal.environment))
          .map((terminal) => ({ id: terminal.id, title: terminal.title, pid: terminal.pid })),
        vscodeAttached: false,
        cpu: null,
        memoryBytes: null,
        memoryLimitBytes: null,
        diskBytes: null,
        imageBytes: null,
        ports: [],
        forwardedPorts: pods.forwardedPorts(project.id),
        startedAt: pod?.status?.startTime ? Date.parse(pod.status.startTime) || null : null,
        companions: pod ? servicesOfPod(pod) : [],
        containerIds: pod ? [name] : [],
        pids: [],
        owner: null,
        idleStoppedAt: pod ? null : idle.stoppedAt,
      }
      // Le compte à rebours ne se montre que lorsque rien ne s'en sert.
      if (state === 'running' && entry.conversationIds.length === 0 && entry.terminals.length === 0) entry.idleStopsAt = idle.stopsAt
      if (podReady(pod)) {
        const usage = await pods.usage(name).catch(() => null)
        entry.memoryBytes = usage?.memoryBytes ?? null
        entry.memoryLimitBytes = usage?.memoryLimitBytes ?? null
        entry.ports = usage ? listeningPorts(usage.tcp) : []
      }
      entries.push(entry)
    }
    return entries
  }

  private async devcontainers(): Promise<ScannedEnvironment[]> {
    const devcontainers = this.sources.devcontainers
    if (!devcontainers) return []
    const projects = this.sources.projects()
    const docker = resolveBinary('docker')
    const listed = docker ? await this.dockerContainers(docker).catch(() => []) : []
    const sessions = this.sources.sessions.liveEnvironments()
    const terminals = this.sources.terminals.live()
    const entries: ScannedEnvironment[] = []
    const running: { entry: ScannedEnvironment; id: string }[] = []

    for (const project of projects) {
      const solera = devcontainers.status(project.id)
      // Le conteneur d'une session confinée sur le dossier du projet n'est pas celui du projet.
      const own = listed.filter((container) => container.localFolder === project.workspacePath && !container.ephemeral)
      // Celui que Solera a démarré, sinon celui qui tourne, sinon le plus récent.
      const main =
        own.find((container) => solera.containerId?.startsWith(container.id)) ??
        own.find((container) => container.state === 'running') ??
        own[0] ??
        null
      if (!main && !solera.starting && !solera.failure) continue
      const companions = main?.composeProject
        ? listed.filter((other) => other.composeProject === main.composeProject && other.id !== main.id)
        : []
      const matches = (environment: EnvironmentProvider) =>
        environment instanceof DevcontainerEnvironment &&
        (main ? environment.containerId.startsWith(main.id) : environment.containerId === solera.containerId)
      const { state, error } = containerState(main, solera)
      const entry: ScannedEnvironment = {
        id: environmentServiceId({ kind: 'devcontainer', projectId: project.id }),
        kind: 'devcontainer',
        engine: 'docker',
        name: main?.name ?? null,
        state,
        error,
        projectId: project.id,
        conversationIds: sessions.filter((session) => matches(session.environment)).map((session) => session.conversationId),
        terminals: terminals
          .filter((terminal) => terminal.projectId === project.id && matches(terminal.environment))
          .map((terminal) => ({ id: terminal.id, title: terminal.title, pid: terminal.pid })),
        vscodeAttached: false,
        cpu: null,
        memoryBytes: null,
        memoryLimitBytes: null,
        diskBytes: main ? sum([main, ...companions].map((container) => container.writableBytes)) : null,
        imageBytes: main?.imageBytes ?? null,
        ports: [],
        forwardedPorts: devcontainers.forwardedPorts(project.id),
        startedAt: null,
        companions: companions.map((container) => container.name),
        containerIds: main ? [main.id, ...companions.map((container) => container.id)] : [],
        pids: [],
        owner: null,
        // Arrêté faute d'usage, il le dit (#744).
        idleStoppedAt: state === 'stopped' ? devcontainers.idleStatus(project.id).stoppedAt : null,
      }
      entries.push(entry)
      if (main?.state === 'running' && docker) running.push({ entry, id: main.id })
    }
    const projectEntries = running.filter(({ entry }) => entry.kind === 'devcontainer').map(({ entry }) => entry)
    entries.push(...this.ephemeralContainers(listed, sessions, terminals, running))
    if (docker && running.length > 0) await this.measure(docker, running, listed)
    // Le compte à rebours ne se montre que lorsque rien ne s'en sert, VS Code compris.
    for (const entry of projectEntries) {
      if (entry.conversationIds.length === 0 && entry.terminals.length === 0 && !entry.vscodeAttached) {
        entry.idleStopsAt = devcontainers.idleStatus(entry.projectId!).stopsAt
      }
    }
    return entries
  }

  /**
   * Le conteneur à elle de chaque session confinée dans un dev container
   * (#145), avec la copie de ses services docker-compose : un bac à sable que Docker
   * fait tourner, mesuré comme un dev container.
   */
  private ephemeralContainers(
    listed: DockerContainer[],
    sessions: ReturnType<EnvironmentSources['sessions']['liveEnvironments']>,
    terminals: ReturnType<EnvironmentSources['terminals']['live']>,
    running: { entry: ScannedEnvironment; id: string }[],
  ): ScannedEnvironment[] {
    return sessionSandboxes(sessions, terminals).flatMap(({ environment, ...owner }) => {
      if (!(environment instanceof EphemeralContainer)) return []
      const main = listed.find((container) => environment.containerId?.startsWith(container.id)) ?? null
      const companions = environment.composeCopy
        ? listed.filter((other) => other.composeProject === environment.composeCopy)
        : []
      const entry: ScannedEnvironment = {
        ...owner,
        kind: 'sandbox',
        engine: 'docker',
        name: main?.name ?? null,
        state: !environment.containerId ? 'starting' : main?.state === 'running' ? 'running' : main ? 'stopped' : 'starting',
        error: null,
        projectId: environment.projectId,
        vscodeAttached: false,
        cpu: null,
        memoryBytes: null,
        memoryLimitBytes: null,
        diskBytes: main ? sum([main, ...companions].map((container) => container.writableBytes)) : null,
        imageBytes: main?.imageBytes ?? null,
        ports: [],
        forwardedPorts: environment.forwardedPorts(),
        startedAt: null,
        companions: companions.map((container) => container.name),
        containerIds: main ? [main.id, ...companions.map((container) => container.id)] : [],
        pids: [],
      }
      if (main?.state === 'running') running.push({ entry, id: main.id })
      return [entry]
    })
  }

  /** CPU et mémoire de tout le docker-compose, ports, VS Code, heure de démarrage. */
  private async measure(docker: string, running: { entry: ScannedEnvironment; id: string }[], listed: DockerContainer[]): Promise<void> {
    const ids = running.flatMap(({ entry }) =>
      entry.containerIds.filter((id) => listed.find((container) => container.id === id)?.state === 'running'),
    )
    const [stats, started] = await Promise.all([
      run(docker, ['stats', '--no-stream', '--format', '{{.ID}}\t{{.CPUPerc}}\t{{.MemUsage}}', ...ids], {
        timeout: DOCKER_TIMEOUT_MS,
        windowsHide: true,
      })
        .then(({ stdout }) => parseDockerStats(stdout))
        .catch(() => new Map<string, { cpu: number | null; memoryBytes: number | null }>()),
      run(docker, ['inspect', '--format', '{{.Id}}\t{{.State.StartedAt}}', ...running.map(({ id }) => id)], {
        timeout: DOCKER_TIMEOUT_MS,
        windowsHide: true,
      })
        .then(({ stdout }) => stdout)
        .catch(() => ''),
    ])
    await Promise.all(
      running.map(async ({ entry, id }) => {
        const measured = entry.containerIds.map((member) => stats.get(member.slice(0, 12))).filter((value) => value !== undefined)
        entry.cpu = measured.length ? sum(measured.map((value) => value.cpu)) : null
        entry.memoryBytes = measured.length ? sum(measured.map((value) => value.memoryBytes)) : null
        const at = started.split('\n').find((line) => line.startsWith(id))?.split('\t')[1]
        entry.startedAt = at ? Date.parse(at) || null : null
        const [tables, top] = await Promise.all([
          run(docker, ['exec', '-u', 'root', id, 'cat', '/proc/net/tcp', '/proc/net/tcp6'], {
            timeout: DOCKER_TIMEOUT_MS,
            windowsHide: true,
          })
            .then(({ stdout }) => stdout)
            .catch((err: { stdout?: string }) => err.stdout ?? ''),
          run(docker, ['top', id, '-eo', 'args'], { timeout: DOCKER_TIMEOUT_MS, windowsHide: true })
            .then(({ stdout }) => stdout)
            .catch(() => ''),
        ])
        entry.ports = listeningPorts(tables)
        entry.vscodeAttached = vscodeIn(top)
      }),
    )
  }

  /** Tous les conteneurs : ceux d'un dev container, et leurs voisins de docker-compose. */
  private async dockerContainers(docker: string): Promise<DockerContainer[]> {
    const withSizes = !this.sizes || Date.now() - this.sizes.at > DISK_EVERY_MS
    const { stdout } = await run(docker, ['ps', '-a', ...(withSizes ? ['-s'] : []), '--format', PS_FORMAT], {
      timeout: DOCKER_TIMEOUT_MS * 3,
      windowsHide: true,
    })
    const containers = parseDockerPs(stdout)
    if (withSizes) {
      this.sizes = { at: Date.now(), byId: new Map(containers.map((container) => [container.id, container])) }
      return containers
    }
    return containers.map((container) => ({
      ...container,
      writableBytes: this.sizes?.byId.get(container.id)?.writableBytes ?? null,
      imageBytes: this.sizes?.byId.get(container.id)?.imageBytes ?? null,
    }))
  }

  /** Un bac à sable par session confinée, avec les commandes que son agent y a lancées. */
  private async sandboxes(): Promise<ScannedEnvironment[]> {
    const owners = sessionSandboxes(this.sources.sessions.liveEnvironments(), this.sources.terminals.live()).map((owner) => ({
      ...owner,
      projectId: this.sources.projectOf(owner.conversationIds[0]!),
    }))
    const pods = this.sources.pods
    // Les pods confinés, lus une fois : leur copie des services docker-compose (#380).
    const listed = pods && owners.some((owner) => owner.environment instanceof EphemeralPod) ? pods.list().catch(() => []) : Promise.resolve([])
    return Promise.all(
      owners.flatMap(({ environment, ...owner }) =>
        environment instanceof EphemeralPod
          ? [
              (async (): Promise<ScannedEnvironment> => {
                const name = environment.podName
                const usage = name && pods ? await pods.usage(name).catch(() => null) : null
                const pod = name ? ((await listed).find((candidate) => candidate.metadata.name === name) ?? null) : null
                return {
                  ...owner,
                  projectId: environment.projectId ?? owner.projectId,
                  kind: 'sandbox',
                  engine: 'kubernetes',
                  name,
                  state: name ? 'running' : 'starting',
                  // Son pod ne redémarre rien : un service sorti l'est pour de bon.
                  error: pod ? servicesTrouble(pod) : null,
                  vscodeAttached: false,
                  cpu: null,
                  memoryBytes: usage?.memoryBytes ?? null,
                  memoryLimitBytes: usage?.memoryLimitBytes ?? null,
                  diskBytes: null,
                  imageBytes: null,
                  ports: usage ? listeningPorts(usage.tcp) : [],
                  forwardedPorts: [],
                  startedAt: null,
                  companions: pod ? servicesOfPod(pod) : [],
                  containerIds: name ? [name] : [],
                  pids: [],
                }
              })(),
            ]
          : environment instanceof ConfinedEnvironment
          ? [
              (async (): Promise<ScannedEnvironment> => ({
                ...owner,
                kind: 'sandbox',
                engine: environment.engine,
                name: null,
                state: 'running',
                error: null,
                vscodeAttached: false,
                cpu: null,
                memoryBytes: null,
                memoryLimitBytes: null,
                diskBytes: environment.privateRoot ? await this.directorySize(environment.privateRoot) : null,
                imageBytes: null,
                ports: [],
                forwardedPorts: [],
                startedAt: null,
                companions: [],
                containerIds: [],
                pids: environment.pids(),
              }))(),
            ]
          : [],
      ),
    )
  }

  /** Ce que pèse un dossier, relu au plus chaque minute. */
  private async directorySize(root: string): Promise<number | null> {
    const known = this.dirSizes.get(root)
    if (known && Date.now() - known.at < DISK_EVERY_MS) return known.bytes
    const bytes = await directoryBytes(root).catch(() => null)
    if (bytes === null) return known?.bytes ?? null
    this.dirSizes.set(root, { at: Date.now(), bytes })
    for (const [path, size] of this.dirSizes) if (Date.now() - size.at > DISK_EVERY_MS * 10) this.dirSizes.delete(path)
    return bytes
  }
}

/**
 * Le bac à sable de chaque session qui tourne, et les terminaux qui y tournent : les
 * commandes que son agent a lancées (D11). Un terminal n'a jamais le sien.
 */
function sessionSandboxes(
  sessions: ReturnType<EnvironmentSources['sessions']['liveEnvironments']>,
  terminals: ReturnType<EnvironmentSources['terminals']['live']>,
) {
  return sessions.map((session) => ({
    environment: session.environment,
    id: environmentServiceId({ kind: 'sandbox', conversationId: session.conversationId }),
    conversationIds: [session.conversationId],
    terminals: terminals
      .filter((terminal) => terminal.environment === session.environment)
      .map((terminal): ServiceEnvironmentTerminal => ({ id: terminal.id, title: terminal.title, pid: terminal.pid })),
    owner: { conversationId: session.conversationId } as ScannedEnvironment['owner'],
  }))
}

/** La taille d'un arbre de fichiers, sans suivre les liens. */
export async function directoryBytes(root: string): Promise<number> {
  let total = 0
  const pending = [root]
  while (pending.length > 0) {
    const dir = pending.pop()!
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) pending.push(path)
      else if (entry.isFile()) total += (await lstat(path).catch(() => null))?.size ?? 0
    }
  }
  return total
}

/** La somme de ce qui est connu ; null si rien ne l'est. */
function sum(values: (number | null | undefined)[]): number | null {
  const known = values.filter((value): value is number => typeof value === 'number')
  return known.length ? known.reduce((total, value) => total + value, 0) : null
}
