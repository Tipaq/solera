import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import { ContainerRefusal } from '../devcontainer/refusal.js'

/** Les labels qui désignent un pod d'environnement, son instance de Solera et son projet. */
export const MANAGED_BY_LABEL = 'app.kubernetes.io/managed-by'
export const INSTANCE_LABEL = 'solera.dev/instance'
export const PROJECT_LABEL = 'solera.dev/project'

/** Le conteneur du pod, celui où tout se lance. */
export const POD_CONTAINER = 'dev'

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
 * image toute faite. Ce qui construit (`build`, `dockerFile`, `features`) ou compose
 * (`dockerComposeFile`) se préconstruit en CI ; le cluster ne fait que tirer l'image.
 *
 * `workspaceFolder` n'est pas lu : le projet se monte au même chemin que dans Solera,
 * pour que les liens git de ses worktrees restent valides (ADR 0002). Un
 * `devcontainer.json` qui écrit `/workspaces/<nom>` en dur ne le trouvera pas là.
 */
export function podDevcontainerOf(configuration: unknown, workspacePath: string): PodDevcontainer {
  const config = (configuration ?? {}) as Record<string, unknown>
  const prebuild = 'Build its image in CI (devcontainers/ci) and name it in "image": the cluster only pulls images, it does not build them.'
  if (config.build !== undefined || config.dockerFile !== undefined) {
    throw new ContainerRefusal('devcontainer_prebuild', `This devcontainer.json builds its image from a Dockerfile. ${prebuild}`)
  }
  if (isNonEmpty(config.features)) {
    throw new ContainerRefusal('devcontainer_prebuild', `This devcontainer.json adds features to its image. ${prebuild}`)
  }
  if (config.dockerComposeFile !== undefined) {
    throw new ContainerRefusal(
      'devcontainer_prebuild',
      'This devcontainer.json starts docker-compose services, which the cluster does not run yet: give it an "image" without "dockerComposeFile".',
    )
  }
  if (typeof config.image !== 'string' || config.image.trim() === '') {
    throw new ContainerRefusal('devcontainer_prebuild', 'This devcontainer.json names no "image" for the pod.')
  }
  const user = typeof config.remoteUser === 'string' ? config.remoteUser : typeof config.containerUser === 'string' ? config.containerUser : null
  return {
    image: config.image.trim(),
    user,
    containerEnv: substitutedEnv(config.containerEnv, workspacePath),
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
    metadata: { name: plan.name, namespace: plan.namespace, labels },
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
      ],
      volumes: [
        { name: 'workspace', persistentVolumeClaim: { claimName: plan.workspace.claim } },
        { name: 'data', persistentVolumeClaim: { claimName: plan.data.claim } },
      ],
    },
  }
}

const QUANTITY_UNITS: Record<string, number> = {
  '': 1,
  k: 1e3,
  M: 1e6,
  G: 1e9,
  T: 1e12,
  Ki: 1024,
  Mi: 1024 ** 2,
  Gi: 1024 ** 3,
  Ti: 1024 ** 4,
}

/** Une quantité de mémoire Kubernetes (`512Mi`, `4Gi`, `1G`, des octets), en octets ; null si illisible. */
export function bytesOfQuantity(quantity: string): number | null {
  const match = /^\s*(\d+(?:\.\d+)?)\s*(k|M|G|T|Ki|Mi|Gi|Ti)?\s*$/.exec(quantity)
  if (!match) return null
  return Math.round(Number(match[1]) * QUANTITY_UNITS[match[2] ?? '']!)
}

/** Des octets en quantité Kubernetes, en Mio entiers : ce que l'API relit tel quel. */
export function memoryQuantity(bytes: number): string {
  return `${Math.floor(bytes / 1024 ** 2)}Mi`
}

/** Ce que le conteneur `dev` garde au moins de la mémoire du pod : de quoi loger une session et son shell. */
export const DEV_MEMORY_FLOOR = 512 * 1024 ** 2

/**
 * La mémoire du conteneur `dev` d'un pod, tirée de celle du projet (#310) : le budget
 * réglé couvre tous les conteneurs du pod, et Kubernetes ne borne que conteneur par
 * conteneur. Le dev container reçoit donc ce que les services docker-compose (#311)
 * laissent, et réserve au plus ce que le chart réserve. Refusé quand il resterait moins
 * que le plancher : les services prendraient toute la place des sessions.
 */
export function devMemoryOf(budget: number, serviceLimits: readonly number[], request: number): { request: string; limit: string } {
  const services = serviceLimits.reduce((sum, limit) => sum + limit, 0)
  const limit = budget - services
  if (limit < DEV_MEMORY_FLOOR) {
    const mib = (bytes: number) => Math.floor(bytes / 1024 ** 2)
    throw new ContainerRefusal(
      'devcontainer_failed',
      `The pod's memory (${mib(budget)} MiB) leaves ${mib(Math.max(0, limit))} MiB to the dev container once its services take ${mib(services)} MiB: it needs at least ${mib(DEV_MEMORY_FLOOR)} MiB. Raise the limit in the project settings, or lower the services' mem_limit.`,
    )
  }
  return { request: memoryQuantity(Math.min(request, limit)), limit: memoryQuantity(limit) }
}
