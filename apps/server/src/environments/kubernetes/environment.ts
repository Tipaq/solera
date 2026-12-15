import { DEVCONTAINER_ENVIRONMENT, type ExecutionEnvironment } from '@solera/protocol'
import { POD_HOST_PREFIX } from '../../runner-hosts/launcher.js'
import type { HostProcessRelay, HostProcessSpec } from '../../runner-hosts/registry.js'
import { withoutHostBindings } from '../confined/plan.js'
import type { LinuxTarget } from '../devcontainer/agents.js'
import { binaryName, containerCommandLine, LOOPBACK_HOSTS, passedEnv } from '../devcontainer/environment.js'
import type { SpawnRequest } from '../provider.js'
import { RelayedEnvironment } from '../relayed.js'

/** Le pod d'un projet, une fois démarré : ce qu'il faut pour y lancer un processus. */
export interface RunningPod {
  name: string
  namespace: string
  /** Le dossier du projet : le même chemin dans le pod que dans Solera. */
  workspace: string
  /** Le shell de connexion de l'utilisateur du pod. */
  loginShell: string
  /** L'environnement de connexion de l'utilisateur, `remoteEnv` résolu compris. */
  env: Record<string, string>
  /** Le CLI de chaque agent dans le pod, par nom de binaire. */
  agents: Map<string, string>
  /** Solera vu du pod : son Service dans le cluster. */
  soleraUrl: string
  /** La cible du conteneur, qu'il dit au début de sa sortie : pour son Node et ses CLI. */
  target?: LinuxTarget
}

/** La clé de l'hôte de runner d'un pod dans le registre des hôtes. */
export function podRunnerKey(podName: string): string {
  return `${POD_HOST_PREFIX}${podName}`
}

/**
 * Le pod Kubernetes d'un projet, ou celui d'une session confinée (ADR 0002, #308, #312) :
 * tout y tourne par l'hôte de runner du pod (#652, ADR 0006), qui en est la commande et
 * se connecte au serveur. Le CLI des agents, les terminaux, les serveurs de dev, les
 * actions et les sondes : plus d'`exec` par processus, plus de fichier pid ni de script
 * pour les tuer.
 *
 * Les dossiers de Solera y sont montés **aux mêmes chemins** : les chemins sont
 * l'identité, les liens git des worktrees restent valides, et rien n'est à traduire dans
 * ce que Solera passe au CLI.
 *
 * L'environnement d'un processus traverse la connexion de l'hôte, jamais l'API ni une
 * ligne de commande : les jetons d'un compte n'y passent pas.
 *
 * Partagé par toutes les sessions non confinées du projet : `close` ne fait rien.
 */
export class PodEnvironment extends RelayedEnvironment {
  constructor(
    private readonly pod: RunningPod,
    relay: HostProcessRelay,
    /**
     * Le pod d'une session confinée (#312) : son environnement, et pas une variable qui
     * mène à l'hôte (agent SSH, `XDG_*`, `CLAUDE_CONFIG_DIR`), même posée par Solera.
     */
    private readonly confined: ExecutionEnvironment | null = null,
    serverEnv: NodeJS.ProcessEnv = process.env,
  ) {
    super(confined ?? DEVCONTAINER_ENVIRONMENT, relay, podRunnerKey(pod.name), serverEnv)
  }

  get podName(): string {
    return this.pod.name
  }

  /** L'environnement d'une session ou d'un terminal tourne-t-il dans ce pod ? */
  static runsIn(environment: unknown, podName: string): boolean {
    return environment instanceof PodEnvironment && environment.podName === podName
  }

  /** Des variables posées par-dessus celles de chaque lancement : le proxy d'un pod `sealed` (#412). */
  private forced: Record<string, string> = {}

  /** Pose `env` par-dessus l'environnement de chaque lancement suivant, et des CLI de ses runners. */
  force(env: Record<string, string>): void {
    this.forced = { ...this.forced, ...env }
  }

  /**
   * L'environnement de connexion du pod, puis ce que Solera ajoute à celui du serveur ;
   * le dossier du projet par défaut ; un shell de l'hôte devient celui du pod.
   */
  protected override launchSpec(request: SpawnRequest, tty: boolean): HostProcessSpec {
    const passed = passedEnv(request.env, this.serverEnv)
    const [command, ...args] = containerCommandLine(request, tty, this.pod)
    return {
      command: command!,
      args,
      cwd: request.cwd ?? this.pod.workspace,
      env: { ...this.pod.env, ...(this.confined ? withoutHostBindings(passed) : passed), ...this.forced },
    }
  }

  /** L'environnement de connexion du pod, que l'hôte donne aussi aux CLI de ses runners. */
  runnerEnv(): Record<string, string> {
    return { ...this.pod.env, ...this.forced }
  }

  /** Le CLI d'un agent, tel que Solera l'a apporté dans le pod ; rien d'autre. */
  resolveBinary(binary: string): string | null {
    return this.pod.agents.get(binaryName(binary)) ?? null
  }

  pathInside(hostPath: string): string {
    return hostPath
  }

  pathOutside(insidePath: string): string {
    return insidePath
  }

  /** La boucle locale de Solera devient son Service, seule adresse que le pod joint. */
  urlOfHost(url: string): string {
    return podUrlOfHost(url, this.pod.soleraUrl)
  }
}

/** Une adresse de la boucle locale de Solera, vue du pod : son Service. */
function podUrlOfHost(url: string, soleraUrl: string): string {
  const parsed = new URL(url)
  if (!LOOPBACK_HOSTS.includes(parsed.hostname)) return url
  const solera = new URL(soleraUrl)
  parsed.protocol = solera.protocol
  parsed.hostname = solera.hostname
  parsed.port = solera.port
  return parsed.toString().replace(/\/$/, '')
}
