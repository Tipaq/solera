import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import type { PortsConfig } from '../devcontainer/ports.js'
import { ContainerRefusal } from '../devcontainer/refusal.js'
import type { ComposeService, DevcontainerCompose } from './compose.js'

/** Les labels qui désignent un pod d'environnement, son instance de Solera et son projet. */
export const MANAGED_BY_LABEL = 'app.kubernetes.io/managed-by'
export const INSTANCE_LABEL = 'solera.dev/instance'
export const PROJECT_LABEL = 'solera.dev/project'
/** Le pod éphémère d'une session confinée (#312), et son identifiant. */
export const CONFINED_LABEL = 'solera.dev/confined'
/**
 * Le réseau d'un pod `sealed` (#412) : `preparing` pendant sa phase de préparation, où
 * la NetworkPolicy commune de `solera-envs` le laisse sortir ; puis `sealed`, que seule
 * la NetworkPolicy des pods scellés couvre : rien d'autre que le proxy de sa session.
 */
export const NETWORK_LABEL = 'solera.dev/network'

/**
 * La NetworkPolicy d'un pod scellé (#412) : ses seules sorties, le port du proxy de sa
 * session dans le pod de Solera, et celui des hôtes de runner (#416). Ce dernier ne sert
 * que la connexion de l'hôte du pod, qui porte tous ses processus : le MCP et les
 * passerelles de jetons restent sur le port des agents, fermé. Le jeton de l'hôte est
 * lisible dans le pod : l'agent peut s'y connecter comme lui, sans sortir du réseau. Elle porte le nom du pod, et les labels de l'instance
 * et du pod confiné, pour qu'un serveur redémarré retrouve celles qu'il a laissées.
 */
export function sealedEgressPolicy(plan: {
  name: string
  namespace: string
  instance: string
  confined: string
  solera: { namespace: string; labels: Record<string, string> }
  port: number
  /** Le port des hôtes de runner du pod de Solera ; absent, la seule sortie est le proxy. */
  runnerPort?: number
}): Record<string, unknown> {
  return {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: {
      name: plan.name,
      namespace: plan.namespace,
      labels: { [MANAGED_BY_LABEL]: 'solera', [INSTANCE_LABEL]: plan.instance, [CONFINED_LABEL]: plan.confined },
    },
    spec: {
      podSelector: { matchLabels: { [CONFINED_LABEL]: plan.confined, [NETWORK_LABEL]: 'sealed' } },
      policyTypes: ['Egress'],
      egress: [
        {
          to: [
            {
              namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': plan.solera.namespace } },
              podSelector: { matchLabels: plan.solera.labels },
            },
          ],
          ports: [{ port: plan.port, protocol: 'TCP' }, ...(plan.runnerPort ? [{ port: plan.runnerPort, protocol: 'TCP' }] : [])],
        },
      ],
    },
  }
}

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

/**
 * Ce serveur fait-il tourner ses sessions dans des pods ? Dès qu'il tourne dans un
 * cluster, sauf `SOLERA_ENVS=off` : toutes, confinées ou non (#312, #408).
 */
export function runsInPods(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SOLERA_ENVS !== 'off' && !!env.KUBERNETES_SERVICE_HOST
}

/** Ce qu'un pod d'environnement lit de son `devcontainer.json`. */
export interface PodDevcontainer {
  image: string
  /** `remoteUser`, sinon `containerUser` : seulement pour le dire, le pod tourne sous l'uid 1000. */
  user: string | null
  containerEnv: Record<string, string>
  /** Peut citer `${containerEnv:NOM}`, résolu au premier lancement contre l'environnement du conteneur. */
  remoteEnv: Record<string, string>
  forwardPorts: number[]
  /** L'image vient de `customizations.solera.image` : la CI la repousse sous le même nom. */
  prebuilt: boolean
}

/** D'où vient le `devcontainer.json`, pour dire quoi faire quand il construit. */
export interface DevcontainerSource {
  /** Celui que Solera garde hors du dépôt : aucune CI ne le voit. */
  managed: boolean
  /** Le dépôt sur GitHub, `owner/repo`, pour nommer l'image à préconstruire ; null sinon. */
  githubRepository: string | null
}

/** Le modèle de workflow qui préconstruit un dev container, et ce qu'il faut ajouter au dépôt. */
const PREBUILD_GUIDE_URL = 'https://github.com/Tipaq/solera/blob/main/docs/devcontainer-prebuild.md'

/**
 * Ce que le fournisseur « pod » sait démarrer d'un `devcontainer.json` (ADR 0002) : une
 * image toute faite. Ce qui construit (`build`, `dockerFile`, `features`) se préconstruit
 * en CI (#313), et l'image poussée se nomme dans `customizations.solera.image` : le même
 * fichier garde sa construction, que le CLI `devcontainer` fait toujours hors du cluster,
 * et le pod tire l'image. Sous docker-compose, l'image et l'environnement sont ceux du
 * service du dev container (`devService`, #311).
 *
 * `workspaceFolder` n'est pas lu : le projet se monte au même chemin que dans Solera,
 * pour que les liens git de ses worktrees restent valides (ADR 0002). Un
 * `devcontainer.json` qui écrit `/workspaces/<nom>` en dur ne le trouvera pas là.
 */
export function podDevcontainerOf(
  configuration: unknown,
  workspacePath: string,
  source: DevcontainerSource = { managed: false, githubRepository: null },
  devService: ComposeService | null = null,
): PodDevcontainer {
  const config = (configuration ?? {}) as Record<string, unknown>
  if (config.dockerComposeFile !== undefined && !devService) {
    throw new ContainerRefusal('devcontainer_failed', 'The docker-compose services of this devcontainer.json have not been read.')
  }
  const prebuilt = prebuiltImageOf(config)
  const builds = config.build !== undefined || config.dockerFile !== undefined ? 'dockerfile' : isNonEmpty(config.features) ? 'features' : null
  if (builds && !prebuilt) throw new ContainerRefusal('devcontainer_prebuild', prebuildAdvice(builds, source))
  const image = prebuilt ?? (devService ? (devService.image ?? '') : typeof config.image === 'string' ? config.image.trim() : '')
  if (image === '') {
    throw new ContainerRefusal('devcontainer_prebuild', 'This devcontainer.json names no "image" for the pod.')
  }
  const user = typeof config.remoteUser === 'string' ? config.remoteUser : typeof config.containerUser === 'string' ? config.containerUser : null
  return {
    image,
    prebuilt: prebuilt !== null,
    user,
    containerEnv: { ...devService?.environment, ...substitutedEnv(config.containerEnv, workspacePath) },
    remoteEnv: substitutedEnv(config.remoteEnv, workspacePath),
    forwardPorts: (Array.isArray(config.forwardPorts) ? config.forwardPorts : []).filter(
      (port): port is number => Number.isInteger(port) && (port as number) > 0 && (port as number) < 65536,
    ),
  }
}

/** L'image préconstruite, nommée dans `customizations.solera.image` ; null sans elle. */
function prebuiltImageOf(config: Record<string, unknown>): string | null {
  const customizations = config.customizations as { solera?: { image?: unknown } } | undefined
  const image = customizations?.solera?.image
  return typeof image === 'string' && image.trim() !== '' ? image.trim() : null
}

/** Le refus d'un `devcontainer.json` qui construit : ce qu'il faut ajouter, et où. */
function prebuildAdvice(builds: 'dockerfile' | 'features', source: DevcontainerSource): string {
  const what = builds === 'dockerfile' ? 'builds its image from a Dockerfile' : 'adds features to its image'
  if (source.managed) {
    return (
      `The devcontainer.json Solera keeps for this project ${what}, and the cluster only pulls images. ` +
      'Remove "build" and "features" and pick a ready-made image with the tools (mcr.microsoft.com/devcontainers/…), ' +
      `or add a .devcontainer to the repository and prebuild it in CI: ${PREBUILD_GUIDE_URL}`
    )
  }
  const image = source.githubRepository ? prebuiltImageNameOf(source.githubRepository) : 'ghcr.io/<owner>/<repo>-devcontainer'
  return (
    `This devcontainer.json ${what}, and the cluster only pulls images. Prebuild it in CI: ` +
    `add the workflow of ${PREBUILD_GUIDE_URL} as .github/workflows/devcontainer.yml, ` +
    `then name the image it pushes in the devcontainer.json: "customizations": { "solera": { "image": "${image}" } }. ` +
    'Outside the cluster, Docker keeps building it locally.'
  )
}

/** L'image que le workflow type pousse pour un dépôt GitHub : ghcr veut des minuscules. */
export function prebuiltImageNameOf(githubRepository: string): string {
  return `ghcr.io/${githubRepository.toLowerCase()}-devcontainer`
}

/** `owner/repo` d'une URL de dépôt GitHub (https ou ssh) ; null pour une autre forge. */
export function githubRepositoryOf(remoteUrl: string): string | null {
  const match = /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(remoteUrl.trim())
  return match ? `${match[1]}/${match[2]}` : null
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

/** Où le Secret de l'hôte de runner se monte dans le conteneur `dev`, en lecture seule. */
export const RUNNER_BOOT_DIR = '/run/solera/runner'
/** Le fichier du Secret que l'hôte lit sur son entrée : son boot, jeton compris. */
export const RUNNER_BOOT_FILE = 'boot.json'
/** Le volume du Secret de l'hôte, dans le manifeste du pod. */
export const RUNNER_VOLUME = 'solera-runner'
/** La ligne par laquelle le conteneur dit sa cible (`uname -m`, musl), au début de sa sortie. */
export const TARGET_LINE = 'solera-target'

/**
 * La commande du conteneur `dev` (#652) : un shell en PID 1 qui fait tourner l'hôte de
 * runner, et le relance s'il sort. Il dit d'abord sa cible dans sa sortie, que Solera lit
 * pour apporter le Node qui lui va ; il attend ensuite que ce Node soit là, sous le cache
 * monté en lecture seule. Le boot de l'hôte, jeton compris, lui arrive sur son entrée
 * depuis le Secret monté : ni l'argv ni l'environnement du pod ne le portent.
 *
 * SIGTERM (l'arrêt du pod) passe à l'hôte, qui arrête ses runners et ses processus, puis
 * le shell sort. Un hôte qui sort est relancé avec un délai croissant, plafonné à une
 * minute. Avant, le shell tue tout ce qui reste dans le conteneur (`RUNNER_SWEEP`) : un
 * hôte mort sans s'arrêter (une exception, la mémoire) laisse ses processus sous lui,
 * et le suivant, parti d'une table vide, ne les verrait pas (#416). Le conteneur `dev`
 * n'a que l'hôte et ce qu'il a lancé : les services du pod ont leurs conteneurs. `$0` est le dossier de Node sans sa cible (`…/node/v22.24.0`), `$1` le
 * point d'entrée du bundle.
 */
/**
 * Tue tout ce que le shell peut atteindre, sauf lui-même : HUP et TERM, puis KILL à ce
 * qui vit encore après trois secondes. `$1` la cible, `-1` dans le conteneur (le PID 1 ne
 * se tue pas lui-même) ; un test passe le groupe d'un faux hôte.
 */
export const RUNNER_SWEEP =
  'kill -HUP "$1" 2>/dev/null; kill -TERM "$1" 2>/dev/null || exit 0; ' +
  'i=0; while [ $i -lt 30 ] && kill -0 "$1" 2>/dev/null; do sleep 0.1; i=$((i+1)); done; ' +
  'kill -KILL "$1" 2>/dev/null; exit 0'

/** Le balayage, dans le lanceur : un sous-shell, pour que son `exit` ne termine pas la boucle. */
const RUNNER_SWEEP_LINE = `    ( set -- -1; ${RUNNER_SWEEP} )`

export const RUNNER_LAUNCHER = [
  'echo Container started',
  'm=$(uname -m); l=$(ls /lib/ld-musl-* 2>/dev/null | head -n 1)',
  `echo "${TARGET_LINE} $m\${l:+ musl}"`,
  'case $m in x86_64|amd64) a=x64;; aarch64|arm64) a=arm64;; *) a=$m;; esac',
  '[ -n "$l" ] && a="$a-musl"',
  `node="$0-linux-$a/bin/node"; entry="$1"; boot=${RUNNER_BOOT_DIR}/${RUNNER_BOOT_FILE}`,
  'stop=; child=; d=1',
  `trap 'stop=1; [ -z "$child" ] || kill -TERM "$child" 2>/dev/null' TERM INT`,
  'while [ -z "$stop" ]; do',
  '  if [ -x "$node" ] && [ -r "$entry" ]; then',
  '    s=$(date +%s); "$node" "$entry" <"$boot" & child=$!',
  '    wait "$child"; wait "$child" 2>/dev/null; child=',
  RUNNER_SWEEP_LINE,
  '    [ -n "$stop" ] && break',
  // Un hôte qui sort aussitôt (jeton refusé, protocole trop ancien) ne remplit pas le
  // journal : son délai double jusqu'à une minute, et repart d'une seconde après une
  // minute de marche.
  '    [ $(($(date +%s) - s)) -ge 60 ] && d=1',
  '    echo "The runner host exited; it restarts in $d s."',
  '    sleep $d & wait $!',
  '    d=$((d * 2)); [ $d -gt 60 ] && d=60',
  '  else',
  '    sleep 1 & wait $!',
  '  fi',
  'done',
  'exit 0',
].join('\n')

/** Ce que le pod sait de son hôte de runner : son Secret et le bundle à lancer, vus du conteneur. */
export interface PodRunnerPlan {
  /** Le Secret du boot, au nom du pod. */
  secret: string
  /** `/opt/solera/agents/node/v22.24.0` : la cible s'y ajoute dans le conteneur. */
  nodeDir: string
  /** `/opt/solera/agents/runner-host/<version>/main.js`. */
  entry: string
}

/** Ce qu'il faut pour écrire le pod d'un projet, ou celui d'une session confinée. */
export interface PodPlan {
  name: string
  namespace: string
  /** Null pour le pod confiné d'un fil hors projet. */
  projectId: string | null
  instance: string
  devcontainer: PodDevcontainer
  workspace: { claim: string; mounts: VolumeMount[] }
  data: { claim: string; mounts: VolumeMount[] }
  memory: { request: string; limit: string }
  /** Le dossier où le conteneur démarre ; le premier montage du volume des projets par défaut. */
  workingDir?: string
  /** L'identifiant du pod éphémère d'une session confinée (#312) ; absent pour le pod d'un projet. */
  confined?: string
  /** Un pod `sealed`, créé en phase de préparation (#412). */
  sealed?: boolean
  /** Les services docker-compose qui tournent dans le pod, à côté du dev container (#311). */
  services?: PodServices | null
  /** L'hôte de runner du pod (#652), qui y porte tous les processus. */
  runner: PodRunnerPlan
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
 * Le conteneur fait tourner l'hôte de runner (`RUNNER_LAUNCHER`, #652) : tout ce qui y
 * tourne passe par lui. Son boot vient du Secret du pod, monté en lecture seule. Sur
 * SIGTERM, l'hôte arrête ses runners, puis le conteneur sort.
 */
export function podManifest(plan: PodPlan): Record<string, unknown> {
  const services = plan.services ?? null
  const labels = {
    [MANAGED_BY_LABEL]: 'solera',
    [INSTANCE_LABEL]: plan.instance,
    ...(plan.projectId ? { [PROJECT_LABEL]: plan.projectId } : {}),
    ...(plan.confined ? { [CONFINED_LABEL]: plan.confined } : {}),
    ...(plan.sealed ? { [NETWORK_LABEL]: 'preparing' } : {}),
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
      // Le pod d'une session confinée ne redémarre pas : son home et son tmp privés
      // seraient perdus en silence, et Solera ne le retrouverait pas pour autant.
      restartPolicy: plan.confined ? 'Never' : 'Always',
      // L'hôte arrête ses runners et ses processus (SIGKILL au bout de 3 s) avant de sortir.
      terminationGracePeriodSeconds: 10,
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
          // Une image préconstruite prend la règle de Kubernetes : `latest`, ou pas de tag,
          // se retire à chaque pod, pour qu'une image repoussée par la CI arrive. Les
          // autres restent en cache, sans dépendre du registre à chaque démarrage.
          ...(plan.devcontainer.prebuilt ? {} : { imagePullPolicy: 'IfNotPresent' }),
          command: runnerCommand(plan.runner),
          workingDir: plan.workingDir ?? plan.workspace.mounts[0]?.mountPath ?? '/',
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
          volumeMounts: [
            ...plan.workspace.mounts.map((entry) => mount('workspace', entry)),
            ...plan.data.mounts.map((entry) => mount('data', entry)),
            { name: RUNNER_VOLUME, mountPath: RUNNER_BOOT_DIR, readOnly: true },
          ],
        },
        ...(services?.containers ?? []),
      ],
      ...(services && services.initContainers.length > 0 ? { initContainers: services.initContainers } : {}),
      ...(services && services.hostAliases.length > 0 ? { hostAliases: [{ ip: '127.0.0.1', hostnames: services.hostAliases }] } : {}),
      // Un volume sans montage reste hors du pod : le pod confiné d'un fil hors projet
      // n'a rien à voir des projets.
      volumes: [
        ...(plan.workspace.mounts.length > 0 ? [{ name: 'workspace', persistentVolumeClaim: { claimName: plan.workspace.claim } }] : []),
        ...(plan.data.mounts.length > 0 || (services?.persisted.length ?? 0) > 0 ? [{ name: 'data', persistentVolumeClaim: { claimName: plan.data.claim } }] : []),
        ...(services?.volumes ?? []),
        // Lisible de tout le conteneur : tout y tourne sous l'uid 1000, l'agent compris.
        // L'hôte n'est pas de confiance (ADR 0006) ; son jeton ne vaut que pour lui.
        { name: RUNNER_VOLUME, secret: { secretName: plan.runner.secret, defaultMode: 0o444 } },
      ],
    },
  }
}

/** Le Secret du boot de l'hôte d'un pod, aux labels du pod : créé avant lui, supprimé avec lui. */
export function runnerSecretManifest(plan: Pick<PodPlan, 'namespace' | 'instance' | 'projectId' | 'confined'> & { name: string }, boot: unknown): Record<string, unknown> {
  return {
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: {
      name: plan.name,
      namespace: plan.namespace,
      labels: {
        [MANAGED_BY_LABEL]: 'solera',
        [INSTANCE_LABEL]: plan.instance,
        ...(plan.projectId ? { [PROJECT_LABEL]: plan.projectId } : {}),
        ...(plan.confined ? { [CONFINED_LABEL]: plan.confined } : {}),
      },
    },
    type: 'Opaque',
    stringData: { [RUNNER_BOOT_FILE]: JSON.stringify(boot) },
  }
}

/** La commande du dev container d'un pod : le lanceur de l'hôte, son Node et son bundle. */
function runnerCommand(runner: Pick<PodRunnerPlan, 'nodeDir' | 'entry'>): string[] {
  return ['/bin/sh', '-c', RUNNER_LAUNCHER, runner.nodeDir, runner.entry]
}

/**
 * Le point d'entrée du bundle qu'un pod lance : le dernier argument de sa commande
 * (`runnerCommand`), lanceur d'un Solera d'avant compris ; null sans commande.
 */
export function runnerEntryOf(command: string[] | undefined): string | null {
  return command?.at(-1) ?? null
}

/** La cible que le conteneur a dite au début de sa sortie (`RUNNER_LAUNCHER`) ; null avant. */
export function targetOfLog(log: string): { machine: string; musl: boolean } | null {
  const match = new RegExp(`^${TARGET_LINE} (\\S+)( musl)?\\s*$`, 'm').exec(log)
  return match ? { machine: match[1]!, musl: match[2] !== undefined } : null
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
  /** La limite de mémoire de chaque service, en octets : le dev container reçoit le reste du budget du pod (#310). */
  memoryLimits: number[]
  /**
   * Les dossiers des volumes nommés gardés dans `solera-data` (#386), relatifs à sa
   * racine : Solera les crée avant le pod, au nom de l'uid 1000.
   */
  persisted: string[]
  /** Ce que le pod ne reprend pas du fichier compose, à dire dans le journal. */
  notes: string[]
}

/** Le premier dossier de `solera-data` où vivent les volumes des services partagés (#386). */
export const SERVICE_DATA_ROOT = 'service-data'

/** Un nom de volume compose qui fait un nom de dossier sûr : ni `/`, ni `..`. */
const VOLUME_DIR = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/

/** Où et comment traduire les services d'un dev container docker-compose. */
export interface ServicesPlan {
  /**
   * `shared` : les services du pod du projet, partagés par ses sessions, et ses dossiers
   * montés depuis le projet. `copy` : la copie d'une session, que des volumes vides,
   * comme la copie docker-compose de l'ADR 0001, dans son pod éphémère (#380), qui ne
   * redémarre aucun conteneur.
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
  /**
   * Seulement en `shared` : le dossier du projet dans `solera-data`, sous
   * `SERVICE_DATA_ROOT`, où ses volumes nommés survivent au pod (#386). Sans lui, ce
   * sont des `emptyDir`.
   */
  persist?: { subPath: string }
}

/**
 * Les services docker-compose d'un dev container, en conteneurs du même pod que lui
 * (ADR 0002, #311). Ils partagent son réseau : chaque nom de service mène à la boucle
 * locale (`hostAliases`), et `db:5432` se joint comme sous compose. Pas de Service, pas
 * de pod voisin : la NetworkPolicy de `solera-envs` n'ouvre pas un pod à l'autre.
 *
 * Chaque conteneur suit le profil restricted, sous l'uid 1000 du pod : le `user` du
 * fichier compose n'est pas repris, une image qui exige root ne démarrera pas. Un
 * volume nommé des services partagés se monte depuis `solera-data` (`persist`, #386) :
 * il survit au pod, comme un volume Docker, jusqu'à ce qu'on le réinitialise. Les
 * autres, anonymes ou d'une copie de session, sont des `emptyDir` : ils vivent autant
 * que le pod. Un volume nommé se partage entre les services qui le citent. Un conteneur
 * d'initialisation crée dans chaque `emptyDir` un dossier au nom de l'uid 1000, pour
 * qu'un Postgres puisse le passer en 0700. Un dossier de l'hôte n'est monté que s'il est
 * dans le projet, et seulement pour les services partagés.
 */
export function podServicesOf(compose: DevcontainerCompose, plan: ServicesPlan): PodServices {
  const notes: string[] = []
  const volumes: Record<string, unknown>[] = []
  const prepared: string[] = []
  const named = new Map<string, string>()
  const usedNames = new Set([POD_CONTAINER])
  const containers: Record<string, unknown>[] = []
  const byContainer: Record<string, ServiceContainerInfo> = {}
  const memoryLimits: number[] = []
  const persist = plan.mode === 'shared' ? (plan.persist ?? null) : null
  const persisted = new Map<string, string>()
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
        notes.push(
          plan.mode === 'copy'
            ? `${volume.source}, mounted by "${service.name}", starts empty in this session's copy of the services: nothing of the project goes into it.`
            : inProject
              ? `${volume.source}, mounted by "${service.name}", does not exist: it starts empty.`
              : `${volume.source}, mounted by "${service.name}", is outside the project: it starts empty in the pod.`,
        )
      }
      if (persist && volume.type === 'volume' && volume.source) {
        if (VOLUME_DIR.test(volume.source)) {
          // Le dossier final, jamais un parent : l'admission de solera-envs le veut (#307).
          const subPath = `${persist.subPath}/${volume.source}`
          persisted.set(volume.source, subPath)
          mounts.push({ name: 'data', mountPath: volume.target, subPath, ...(volume.readOnly ? { readOnly: true } : {}) })
          continue
        }
        notes.push(`The volume "${volume.source}" of "${service.name}" has a name Solera cannot keep as a folder: it starts empty with each pod.`)
      }
      const name = emptyDir(volume)
      mounts.push({ name, mountPath: volume.target, ...(prepared.includes(name) ? { subPath: 'data' } : {}), ...(volume.readOnly ? { readOnly: true } : {}) })
    }
    if (service.user && !['1000', '1000:1000', 'node'].includes(service.user)) {
      notes.push(`"${service.name}" asks for the user ${service.user}; it runs as uid ${POD_UID}, like the rest of the pod.`)
    }
    // Le pod éphémère d'une copie ne redémarre rien : un service ponctuel n'y tourne qu'une fois.
    if (service.oneShot && plan.mode === 'shared') {
      notes.push(
        `"${service.name}" runs once (restart: no or on-failure); in the pod every container restarts when it exits, so it runs again and again, with a growing delay.`,
      )
    }
    const limit = service.memoryBytes ?? SERVICE_MEMORY_LIMIT
    memoryLimits.push(limit)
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
        requests: { memory: memoryQuantity(Math.min(limit, SERVICE_MEMORY_REQUEST)) },
        limits: { memory: memoryQuantity(limit) },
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
  return {
    names: compose.services.map((service) => service.name),
    containers,
    initContainers,
    volumes,
    hostAliases,
    byContainer,
    memoryLimits,
    persisted: [...persisted.values()],
    notes,
  }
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
