import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import type { PortsConfig } from '../devcontainer/ports.js'
import { ContainerRefusal } from '../devcontainer/refusal.js'
import type { ComposeService, DevcontainerCompose } from './compose.js'

/** Les labels qui désignent un pod d'environnement, son instance de Solera et son projet. */
export const MANAGED_BY_LABEL = 'app.kubernetes.io/managed-by'
export const INSTANCE_LABEL = 'solera.dev/instance'
export const PROJECT_LABEL = 'solera.dev/project'

/** Le conteneur du pod, celui où tout se lance. */
export const POD_CONTAINER = 'dev'

/** Le préfixe des conteneurs de services docker-compose, et celui qui prépare leurs volumes (#311). */
export const SERVICE_CONTAINER_PREFIX = 'svc-'
export const PREPARE_CONTAINER = 'prepare-volumes'

/**
 * L'annotation d'un pod qui dit, par conteneur, le service compose qu'il porte et s'il
 * est ponctuel : Services la relit, le nom du conteneur n'étant qu'une version assainie.
 */
export const SERVICES_ANNOTATION = 'solera.dev/services'

/** Ce que l'annotation dit d'un conteneur de service. */
export interface ServiceContainerInfo {
  service: string
  /** `restart: "no"` ou `on-failure` : sorti, il redémarre en boucle sans être en panne. */
  oneShot: boolean
}

/** L'utilisateur des pods : celui à qui appartiennent les fichiers des volumes de Solera. */
export const POD_UID = 1000

/** Ce qu'un pod d'environnement lit de son `devcontainer.json`. */
export interface PodDevcontainer {
  image: string
  /** `remoteUser`, sinon `containerUser` : seulement pour le dire, le pod tourne sous l'uid 1000. */
  user: string | null
  containerEnv: Record<string, string>
  /** Peut citer `${containerEnv:NOM}`, résolu au premier lancement contre l'environnement du conteneur. */
  remoteEnv: Record<string, string>
  forwardPorts: number[]
}

/**
 * Ce que le fournisseur « pod » sait démarrer d'un `devcontainer.json` (ADR 0002) : une
 * image toute faite. Ce qui construit (`build`, `dockerFile`, `features`) se
 * préconstruit en CI ; le cluster ne fait que tirer l'image. Sous docker-compose,
 * l'image et l'environnement sont ceux du service du dev container (`devService`, #311).
 *
 * `workspaceFolder` n'est pas lu : le projet se monte au même chemin que dans Solera,
 * pour que les liens git de ses worktrees restent valides (ADR 0002). Un
 * `devcontainer.json` qui écrit `/workspaces/<nom>` en dur ne le trouvera pas là.
 */
export function podDevcontainerOf(configuration: unknown, workspacePath: string, devService: ComposeService | null = null): PodDevcontainer {
  const config = (configuration ?? {}) as Record<string, unknown>
  const prebuild = 'Build its image in CI (devcontainers/ci) and name it in "image": the cluster only pulls images, it does not build them.'
  if (config.build !== undefined || config.dockerFile !== undefined) {
    throw new ContainerRefusal('devcontainer_prebuild', `This devcontainer.json builds its image from a Dockerfile. ${prebuild}`)
  }
  if (isNonEmpty(config.features)) {
    throw new ContainerRefusal('devcontainer_prebuild', `This devcontainer.json adds features to its image. ${prebuild}`)
  }
  if (config.dockerComposeFile !== undefined && !devService) {
    throw new ContainerRefusal('devcontainer_failed', 'The docker-compose services of this devcontainer.json have not been read.')
  }
  const image = devService ? devService.image : typeof config.image === 'string' ? config.image.trim() : ''
  if (!image) {
    throw new ContainerRefusal('devcontainer_prebuild', 'This devcontainer.json names no "image" for the pod.')
  }
  const user = typeof config.remoteUser === 'string' ? config.remoteUser : typeof config.containerUser === 'string' ? config.containerUser : null
  return {
    image,
    user,
    containerEnv: { ...devService?.environment, ...substitutedEnv(config.containerEnv, workspacePath) },
    remoteEnv: substitutedEnv(config.remoteEnv, workspacePath),
    forwardPorts: (Array.isArray(config.forwardPorts) ? config.forwardPorts : []).filter(
      (port): port is number => Number.isInteger(port) && (port as number) > 0 && (port as number) < 65536,
    ),
  }
}

function isNonEmpty(value: unknown): boolean {
  if (value === undefined || value === null) return false
  if (Array.isArray(value)) return value.length > 0
  return typeof value !== 'object' || Object.keys(value).length > 0
}

/**
 * Les variables d'un `devcontainer.json`, avec ce qui se résout sans conteneur : le
 * dossier du projet, monté au même chemin, et `${localEnv:…}`, qui ne prend que sa
 * valeur par défaut. L'environnement de Solera ne passe pas dans un pod.
 */
function substitutedEnv(value: unknown, workspacePath: string): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const env: Record<string, string> = {}
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
    env[key] = raw
      .replace(/\$\{(?:local|container)WorkspaceFolder\}/g, workspacePath)
      .replace(/\$\{(?:local|container)WorkspaceFolderBasename\}/g, posix.basename(workspacePath))
      .replace(/\$\{localEnv:[^}:]+(?::([^}]*))?\}/g, (_, fallback: string | undefined) => fallback ?? '')
  }
  return env
}

/** `${containerEnv:NOM}` d'une valeur de `remoteEnv`, pris dans l'environnement du conteneur. */
export function resolveContainerEnv(remoteEnv: Record<string, string>, containerEnv: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(remoteEnv).map(([key, value]) => [
      key,
      value.replace(/\$\{containerEnv:([^}:]+)(?::([^}]*))?\}/g, (_, name: string, fallback: string | undefined) => containerEnv[name] ?? fallback ?? ''),
    ]),
  )
}

/** Un dossier d'un volume, monté dans le pod. */
export interface VolumeMount {
  /** Relatif à la racine du volume, jamais vide : un volume ne se monte pas entier. */
  subPath: string
  mountPath: string
  readOnly: boolean
}

/** Ce qu'il faut pour écrire le pod d'un projet. */
export interface PodPlan {
  name: string
  namespace: string
  projectId: string
  instance: string
  devcontainer: PodDevcontainer
  workspace: { claim: string; mount: VolumeMount }
  data: { claim: string; mounts: VolumeMount[] }
  memory: { request: string; limit: string }
  /** Les services docker-compose qui tournent dans le pod, à côté du dev container (#311). */
  services?: PodServices | null
}

/**
 * Le nom du pod d'un projet : stable, pour qu'un serveur redémarré retrouve le sien, et
 * propre à l'instance, pour que deux Solera ne partagent pas un pod.
 */
export function podNameOf(instance: string, projectId: string): string {
  return `solera-env-${createHash('sha256').update(`${instance}/${projectId}`).digest('hex').slice(0, 12)}`
}

/**
 * Un dossier sous la racine d'un volume, en sous-chemin. Refusé hors du volume, ou pour
 * la racine elle-même : ni le volume de données ni celui des projets ne se montent
 * entiers dans un pod d'agent.
 */
export function subPathOf(root: string, dir: string): string | null {
  const relative = posix.relative(posix.normalize(root), posix.normalize(dir))
  if (relative === '' || relative.startsWith('..') || posix.isAbsolute(relative)) return null
  return relative
}

/**
 * Le pod d'un projet, conforme au profil Pod Security « restricted » du namespace
 * `solera-envs` : ni root, ni capacité, ni escalade, le profil seccomp du runtime, sans
 * jeton de compte de service. La réservation de mémoire est toujours posée : sans elle,
 * l'API reprend la limite comme réservation et le quota s'épuise en deux pods.
 *
 * Le conteneur ne fait qu'attendre : tout ce qui y tourne arrive par `exec`. Il sort
 * tout de suite sur SIGTERM, comme celui que crée `devcontainer up`.
 */
export function podManifest(plan: PodPlan): Record<string, unknown> {
  const services = plan.services ?? null
  const labels = {
    [MANAGED_BY_LABEL]: 'solera',
    [INSTANCE_LABEL]: plan.instance,
    [PROJECT_LABEL]: plan.projectId,
  }
  const mount = (volume: string, entry: VolumeMount) => ({
    name: volume,
    mountPath: entry.mountPath,
    subPath: entry.subPath,
    ...(entry.readOnly ? { readOnly: true } : {}),
  })
  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: {
      name: plan.name,
      namespace: plan.namespace,
      labels,
      ...(services && services.containers.length > 0 ? { annotations: { [SERVICES_ANNOTATION]: JSON.stringify(services.byContainer) } } : {}),
    },
    spec: {
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      restartPolicy: 'Always',
      terminationGracePeriodSeconds: 5,
      securityContext: {
        runAsNonRoot: true,
        runAsUser: POD_UID,
        runAsGroup: POD_UID,
        seccompProfile: { type: 'RuntimeDefault' },
      },
      containers: [
        {
          name: POD_CONTAINER,
          image: plan.devcontainer.image,
          imagePullPolicy: 'IfNotPresent',
          command: ['/bin/sh', '-c', 'echo Container started; trap "exit 0" TERM INT; while :; do sleep 86400 & wait $!; done'],
          workingDir: plan.workspace.mount.mountPath,
          env: Object.entries(plan.devcontainer.containerEnv).map(([name, value]) => ({ name, value })),
          ports: plan.devcontainer.forwardPorts.map((port) => ({ containerPort: port, protocol: 'TCP' })),
          resources: {
            requests: { memory: plan.memory.request },
            limits: { memory: plan.memory.limit },
          },
          securityContext: {
            allowPrivilegeEscalation: false,
            runAsNonRoot: true,
            capabilities: { drop: ['ALL'] },
          },
          volumeMounts: [mount('workspace', plan.workspace.mount), ...plan.data.mounts.map((entry) => mount('data', entry))],
        },
        ...(services?.containers ?? []),
      ],
      ...(services && services.initContainers.length > 0 ? { initContainers: services.initContainers } : {}),
      ...(services && services.hostAliases.length > 0 ? { hostAliases: [{ ip: '127.0.0.1', hostnames: services.hostAliases }] } : {}),
      volumes: [
        { name: 'workspace', persistentVolumeClaim: { claimName: plan.workspace.claim } },
        { name: 'data', persistentVolumeClaim: { claimName: plan.data.claim } },
        ...(services?.volumes ?? []),
      ],
    },
  }
}

/** Ce que tout conteneur d'un pod d'environnement porte : le profil restricted. */
const RESTRICTED_CONTAINER = {
  allowPrivilegeEscalation: false,
  runAsNonRoot: true,
  capabilities: { drop: ['ALL'] },
}

/** La mémoire d'un service compose sans `mem_limit`, et ce qu'il réserve au plus. */
const SERVICE_MEMORY_LIMIT = 1024 ** 3
const SERVICE_MEMORY_REQUEST = 128 * 1024 ** 2

/** Les services docker-compose d'un pod, traduits en conteneurs et volumes (#311). */
export interface PodServices {
  /** Les services, dans l'ordre : leurs noms pour le journal et pour Services. */
  names: string[]
  containers: Record<string, unknown>[]
  initContainers: Record<string, unknown>[]
  volumes: Record<string, unknown>[]
  /** Les noms des services, qui mènent tous au pod : ils partagent son réseau. */
  hostAliases: string[]
  /** Le service de chaque conteneur, pour l'annotation du pod. */
  byContainer: Record<string, ServiceContainerInfo>
  /** Ce que le pod ne reprend pas du fichier compose, à dire dans le journal. */
  notes: string[]
}

/** Où et comment traduire les services d'un dev container docker-compose. */
export interface ServicesPlan {
  /**
   * `shared` : les services du pod du projet, partagés par ses sessions, et ses dossiers
   * montés depuis le projet. `copy` : la copie d'une session, que des volumes vides,
   * comme la copie docker-compose de l'ADR 0001.
   */
  mode: 'shared' | 'copy'
  /** L'image du dev container : elle prépare les dossiers des volumes, sans rien tirer de plus. */
  devImage: string
  /** Le volume des projets : sa racine dans Solera, et le dossier du projet, seul montable. */
  workspace: { root: string; project: string }
  /** Le dossier de l'hôte existe-t-il ? Un dossier absent devient un volume vide. */
  exists: (path: string) => boolean
  /** Les ports du dev container (`forwardPorts`) : un service qui prend le même ne démarrera pas. */
  devPorts: number[]
}

/**
 * Les services docker-compose d'un dev container, en conteneurs du même pod que lui
 * (ADR 0002, #311). Ils partagent son réseau : chaque nom de service mène à la boucle
 * locale (`hostAliases`), et `db:5432` se joint comme sous compose. Pas de Service, pas
 * de pod voisin : la NetworkPolicy de `solera-envs` n'ouvre pas un pod à l'autre.
 *
 * Chaque conteneur suit le profil restricted, sous l'uid 1000 du pod : le `user` du
 * fichier compose n'est pas repris, une image qui exige root ne démarrera pas. Les
 * volumes, nommés ou anonymes, sont des `emptyDir` : ils vivent autant que le pod, et
 * un volume nommé se partage entre les services qui le citent. Un conteneur
 * d'initialisation y crée chaque dossier au nom de l'uid 1000, pour qu'un Postgres
 * puisse le passer en 0700. Un dossier de l'hôte n'est monté que s'il est dans le
 * projet, et seulement pour les services partagés.
 */
export function podServicesOf(compose: DevcontainerCompose, plan: ServicesPlan): PodServices {
  const notes: string[] = []
  const volumes: Record<string, unknown>[] = []
  const prepared: string[] = []
  const named = new Map<string, string>()
  const usedNames = new Set([POD_CONTAINER])
  const containers: Record<string, unknown>[] = []
  const byContainer: Record<string, ServiceContainerInfo> = {}
  if (compose.dev.volumes.length > 0) {
    notes.push(`The volumes of the docker-compose service "${compose.dev.name}" are not mounted: the pod mounts the project itself, at the same path as in Solera.`)
  }
  const emptyDir = (volume: ComposeService['volumes'][number]) => {
    if (volume.type === 'volume' && volume.source && named.has(volume.source)) return named.get(volume.source)!
    const name = `svc-vol-${volumes.length}`
    volumes.push({ name, emptyDir: volume.type === 'tmpfs' ? { medium: 'Memory' } : {} })
    if (volume.type !== 'tmpfs') prepared.push(name)
    if (volume.type === 'volume' && volume.source) named.set(volume.source, name)
    return name
  }
  for (const service of compose.services) {
    const mounts: Record<string, unknown>[] = []
    for (const volume of service.volumes) {
      if (volume.type === 'bind' && volume.source) {
        const inProject = !posix.relative(plan.workspace.project, volume.source).startsWith('..') && subPathOf(plan.workspace.root, volume.source)
        if (plan.mode === 'shared' && inProject && plan.exists(volume.source)) {
          mounts.push({ name: 'workspace', mountPath: volume.target, subPath: inProject, ...(volume.readOnly ? { readOnly: true } : {}) })
          continue
        }
        if (plan.mode === 'shared') {
          notes.push(
            inProject
              ? `${volume.source}, mounted by "${service.name}", does not exist: it starts empty.`
              : `${volume.source}, mounted by "${service.name}", is outside the project: it starts empty in the pod.`,
          )
        }
      }
      const name = emptyDir(volume)
      mounts.push({ name, mountPath: volume.target, ...(prepared.includes(name) ? { subPath: 'data' } : {}), ...(volume.readOnly ? { readOnly: true } : {}) })
    }
    if (service.user && !['1000', '1000:1000', 'node'].includes(service.user)) {
      notes.push(`"${service.name}" asks for the user ${service.user}; it runs as uid ${POD_UID}, like the rest of the pod.`)
    }
    if (service.oneShot) {
      notes.push(
        `"${service.name}" runs once (restart: no or on-failure); in the pod every container restarts when it exits, so it runs again and again, with a growing delay.`,
      )
    }
    const limit = service.memoryBytes ?? SERVICE_MEMORY_LIMIT
    const containerName = containerNameOf(service.name, usedNames)
    byContainer[containerName] = { service: service.name, oneShot: service.oneShot }
    containers.push({
      name: containerName,
      image: service.image,
      imagePullPolicy: 'IfNotPresent',
      ...(service.entrypoint ? { command: service.entrypoint } : {}),
      ...(service.command ? { args: service.command } : {}),
      ...(service.workingDir ? { workingDir: service.workingDir } : {}),
      env: Object.entries(service.environment).map(([name, value]) => ({ name, value })),
      resources: {
        requests: { memory: quantityOf(Math.min(limit, SERVICE_MEMORY_REQUEST)) },
        limits: { memory: quantityOf(limit) },
      },
      securityContext: RESTRICTED_CONTAINER,
      volumeMounts: mounts,
    })
  }
  const initContainers =
    prepared.length === 0
      ? []
      : [
          {
            name: PREPARE_CONTAINER,
            image: plan.devImage,
            imagePullPolicy: 'IfNotPresent',
            command: ['/bin/sh', '-c', 'for dir in "$@"; do mkdir -p "$dir/data"; done', 'prepare', ...prepared.map((name) => `/volumes/${name}`)],
            resources: { requests: { memory: '32Mi' }, limits: { memory: '64Mi' } },
            securityContext: RESTRICTED_CONTAINER,
            volumeMounts: prepared.map((name) => ({ name, mountPath: `/volumes/${name}` })),
          },
        ]
  const hostAliases: string[] = []
  for (const service of [compose.dev, ...compose.services]) {
    for (const host of [service.name, ...service.aliases]) {
      if (hostAliases.includes(host) || host === 'localhost') continue
      if (DNS_SUBDOMAIN.test(host) && host.length <= 253) hostAliases.push(host)
      else notes.push(`"${host}" is not a valid host name in Kubernetes: it does not lead to "${service.name}" in the pod.`)
    }
  }
  notes.push(...portClashes(compose.services, plan.devPorts))
  return { names: compose.services.map((service) => service.name), containers, initContainers, volumes, hostAliases, byContainer, notes }
}

/**
 * Les ports que deux conteneurs du pod se disputent : ils partagent son réseau, et le
 * second à écouter échoue. Seuls les ports que le fichier compose déclare se voient.
 */
function portClashes(services: ComposeService[], devPorts: number[]): string[] {
  const owners = new Map<number, string[]>()
  const claim = (port: number, owner: string) => owners.set(port, [...(owners.get(port) ?? []), owner])
  for (const port of new Set(devPorts)) claim(port, 'the dev container')
  for (const service of services) for (const port of new Set(service.ports)) claim(port, `"${service.name}"`)
  return [...owners]
    .filter(([, list]) => list.length > 1)
    .map(([port, list]) => `${list.join(' and ')} all use port ${port}, and share the pod's network: only one of them can listen on it.`)
}

const DNS_SUBDOMAIN = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/

/** Le nom d'un conteneur de service : une étiquette DNS, unique dans le pod. */
function containerNameOf(service: string, used: Set<string>): string {
  const base = `${SERVICE_CONTAINER_PREFIX}${service.toLowerCase().replace(/[^a-z0-9-]+/g, '-')}`.slice(0, 58).replace(/-+$/, '')
  let name = base
  for (let i = 2; used.has(name); i++) name = `${base}-${i}`
  used.add(name)
  return name
}

/** Des octets en quantité Kubernetes, en Mi quand ils tombent juste. */
function quantityOf(bytes: number): string {
  return bytes % 1024 ** 2 === 0 ? `${bytes / 1024 ** 2}Mi` : String(bytes)
}

/**
 * Les ports du dev container, ses services compris : un `forwardPorts` qui nomme un
 * service (`db:5432`) vise le pod, qui porte son réseau. Les ports que les services
 * ouvrent ne se publient pas d'eux-mêmes, comme sous Docker où ils restent dans leurs
 * conteneurs : seulement si `forwardPorts` les nomme.
 */
export function podPortsConfig(config: PortsConfig, compose: DevcontainerCompose | null): PortsConfig {
  if (!compose) return config
  const hosts = new Set([compose.dev, ...compose.services].flatMap((service) => [service.name, ...service.aliases]))
  const forward = config.forward.map((entry) => (hosts.has(entry.host) ? { ...entry, host: 'localhost' } : entry))
  const servicePorts = new Set(compose.services.flatMap((service) => service.ports))
  return {
    ...config,
    forward,
    attributes: [{ match: (port) => servicePorts.has(port), attributes: { onAutoForward: 'ignore' } }, ...config.attributes],
  }
}
