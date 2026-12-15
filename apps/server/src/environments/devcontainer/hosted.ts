import { execFile, spawn } from 'node:child_process'
import { join, posix } from 'node:path'
import { DEVCONTAINER_ENVIRONMENT, type ExecutionEnvironment } from '@solera/protocol'
import type { RunnerHostBoot } from '../../runner-hosts/launcher.js'
import { runnerConnectUrl } from '../../runner-hosts/launcher.js'
import type { HostProcessRelay, HostProcessSpec } from '../../runner-hosts/registry.js'
import { errorMessage } from '../../text.js'
import type { EnvironmentProvider, SpawnRequest } from '../provider.js'
import { RelayedEnvironment } from '../relayed.js'
import { AGENTS_MOUNT, type LinuxTarget } from './agents.js'
import {
  binaryName,
  containerCommandLine,
  containerPathInside,
  containerPathOutside,
  containerUrlFromHost,
  containerUrlOfHost,
  type RunningContainer,
} from './environment.js'
import type { RunnerBundlePaths } from './runner-bundle.js'

/**
 * Le dossier de l'hôte de runner dans un conteneur : son pid, son spool, son log. Hors
 * des montages, propre au conteneur : un conteneur recréé repart sans rien.
 */
export const CONTAINER_HOST_DIR = '/tmp/solera-runner-host'

/**
 * Où Node et le bundle sont copiés dans un conteneur qui ne monte pas le cache des CLI
 * (démarré par VS Code) : la même arborescence que sous `/opt/solera/agents`.
 */
export const CONTAINER_BUNDLE_DIR = '/tmp/solera-runner-bundle'

/** Le préfixe des clés des hôtes de conteneur, suivi de l'id du conteneur. */
export const CONTAINER_HOST_PREFIX = 'container:'

/**
 * Le dev container d'un projet, ou celui d'une session confinée, quand un hôte de runner
 * y porte les processus (#653, ADR 0006) : terminaux, services, actions, sondes et CLI des
 * agents y sont lancés par l'hôte, qui en est le parent et les tue avec leur groupe. Plus
 * de `docker exec` par processus, ni de fichier pid à relire pour les tuer.
 *
 * Les chemins et l'adresse du serveur se traduisent par les fonctions de `environment.ts` ;
 * l'utilisateur, le dossier et l'environnement de connexion du `devcontainer.json` sont
 * ceux de l'hôte lui-même, qui les transmet à ce qu'il lance.
 */
export class HostedDevcontainer extends RelayedEnvironment {
  constructor(
    private readonly container: RunningContainer,
    private readonly docker: string,
    relay: HostProcessRelay,
    runnerHost: string,
    environment: ExecutionEnvironment = DEVCONTAINER_ENVIRONMENT,
  ) {
    super(environment, relay, runnerHost)
  }

  get containerId(): string {
    return this.container.id
  }

  /** L'environnement d'une session ou d'un terminal tourne-t-il dans ce conteneur ? `id` peut être court, comme `docker ps` l'écrit. */
  static runsIn(environment: unknown, id: string): boolean {
    return environment instanceof HostedDevcontainer && id !== '' && environment.containerId.startsWith(id)
  }

  /** Le CLI d'un agent, tel que Solera l'a apporté dans le conteneur ; rien d'autre. */
  resolveBinary(binary: string): string | null {
    return this.container.agents.get(binaryName(binary)) ?? null
  }

  pathInside(hostPath: string): string {
    return containerPathInside(this.container, hostPath)
  }

  pathOutside(insidePath: string): string {
    return containerPathOutside(this.container, insidePath)
  }

  urlOfHost(url: string): string {
    return containerUrlOfHost(this.container, url)
  }

  urlFromHost(url: string): Promise<{ url: string; close(): void }> {
    return containerUrlFromHost(this.docker, this.container, url, ([command = '', ...args]) => this.spawn({ command, args }))
  }

  /** Des variables posées par-dessus celles de chaque lancement : le proxy d'un conteneur `sealed` (#740). */
  private forced: Record<string, string> = {}

  /** Pose `env` par-dessus l'environnement de chaque lancement suivant. */
  force(env: Record<string, string>): void {
    this.forced = { ...this.forced, ...env }
  }

  /** Un shell de l'hôte devient celui du conteneur ; sans dossier, celui du projet. */
  protected override launchSpec(request: SpawnRequest, tty: boolean): HostProcessSpec {
    const spec = super.launchSpec(request, tty)
    const [command = request.command, ...args] = containerCommandLine(request, tty, this.container)
    return { ...spec, command, args, cwd: spec.cwd ?? this.container.remoteWorkspaceFolder, env: { ...spec.env, ...this.forced } }
  }

  /** `docker cp` : il ne lance rien dans le conteneur, et n'y demande pas `tar`. */
  override copyIn(hostPath: string, insidePath: string): Promise<void> {
    return dockerCp(this.docker, [hostPath, `${this.container.id}:${insidePath}`])
  }

  override copyOut(insidePath: string, hostPath: string): Promise<void> {
    return dockerCp(this.docker, [`${this.container.id}:${insidePath}`, hostPath])
  }
}

function dockerCp(docker: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(docker, ['cp', ...args], { timeout: 120_000, windowsHide: true }, (err, _stdout, stderr) =>
      err ? reject(new Error(String(stderr).trim() || err.message)) : resolve(),
    )
  })
}

/** Un conteneur dont l'hôte de runner peut être lancé. */
interface Registered {
  container: RunningContainer
  /** Node et le bundle, vus du conteneur : montés, ou copiés quand il ne monte pas le cache. */
  paths: RunnerBundlePaths
  environment: ExecutionEnvironment
}

export interface ContainerRunnerHostsOptions {
  /** Le binaire `docker`, résolu au premier usage. */
  docker: () => string
  /**
   * Le Node et le bundle d'une cible, vus du conteneur (`RunnerBundle`), et le cache de
   * la machine qui les porte, à copier dans un conteneur qui ne le monte pas.
   */
  bundle: { readonly root: string; ensure(target: LinuxTarget): Promise<RunnerBundlePaths> }
  /** L'adresse de Solera pour les agents, vue de la machine (`soleraUrlForAgents`). */
  agentUrl: () => string
  /** Un test passe le sien. */
  spawn?: typeof spawn
  execFile?: typeof execFile
  log?: (line: string) => void
}

/**
 * Les hôtes de runner des dev containers (#653) : ce que le registre des hôtes appelle
 * pour les clés `container:<id>`. Un hôte par conteneur, celui d'un projet ou celui d'une
 * session confinée.
 *
 * **Le lancement** : `docker exec -i`, sous l'utilisateur du `devcontainer.json` et avec
 * son environnement de connexion, du Node et du bundle montés en lecture seule
 * (`RunnerBundle`). Le boot, jeton compris, passe par stdin : jamais par l'argv ni par
 * l'environnement, que `docker inspect` et `ps` montrent. L'hôte écrit son pid et son log
 * dans `CONTAINER_HOST_DIR`. Le client `docker exec` reste attaché tant que l'hôte vit,
 * détaché du serveur : sa fin, ou celle du serveur, ne tue pas l'hôte, Docker ne tuant
 * pas ce qu'un `exec` sans terminal a lancé. C'est ce qui le fait survivre à un
 * redémarrage du serveur.
 *
 * Un conteneur sans les montages de Solera (démarré par VS Code) reçoit Node et le bundle
 * par `docker cp`, sous `CONTAINER_BUNDLE_DIR` : il a lui aussi son hôte, et plus rien n'y
 * est lancé par `docker exec` processus par processus (#654).
 *
 * Restent par `docker exec` avant le lancement, faute d'hôte pour les faire : la cible
 * (architecture, libc) qui choisit le Node, le shell et l'environnement de connexion
 * qu'il reçoit, la sonde du MCP, les liens du home d'une session confinée, et ici le
 * lancement et la sonde de vie de l'hôte.
 */
export class ContainerRunnerHosts {
  private readonly containers = new Map<string, Registered>()

  constructor(private readonly options: ContainerRunnerHostsOptions) {}

  static key(containerId: string): string {
    return `${CONTAINER_HOST_PREFIX}${containerId}`
  }

  static handles(key: string): boolean {
    return key.startsWith(CONTAINER_HOST_PREFIX)
  }

  /**
   * Rend un conteneur démarré prêt à recevoir son hôte : le Node de sa cible et le bundle
   * sont téléchargés ou copiés ici, avant tout lancement, pour que celui-ci tienne dans
   * le délai de connexion. Rejette si le bundle manque (un serveur lancé sous tsx).
   */
  async register(container: RunningContainer, target: LinuxTarget, environment: ExecutionEnvironment): Promise<string> {
    const mounted = await this.options.bundle.ensure(target)
    const paths = container.solerasMounts ? mounted : await this.copyBundle(container.id, mounted)
    const key = ContainerRunnerHosts.key(container.id)
    this.containers.set(key, { container, paths, environment })
    return key
  }

  /**
   * Copie Node et le bundle dans un conteneur qui ne monte pas le cache, une fois : un
   * conteneur qui les a déjà, d'un serveur précédent, les garde. `docker cp` les dépose à
   * root : ils sont rendus lisibles et exécutables par l'utilisateur du conteneur.
   */
  private async copyBundle(containerId: string, mounted: RunnerBundlePaths): Promise<RunnerBundlePaths> {
    const inside = (path: string) => posix.join(CONTAINER_BUNDLE_DIR, posix.relative(AGENTS_MOUNT, path))
    const paths = { node: inside(mounted.node), entry: inside(mounted.entry) }
    const asRoot = (script: string, ...args: string[]) => this.docker(['exec', '-u', 'root', containerId, '/bin/sh', '-c', script, ...args])
    const present = await asRoot('[ -x "$0" ] && [ -f "$1" ]', paths.node, paths.entry).then(
      () => true,
      () => false,
    )
    if (present) return paths
    // Le dossier de Node (`…/bin/node`) et celui du bundle (`…/main.js`), tels quels.
    const dirs = [posix.dirname(posix.dirname(mounted.node)), posix.dirname(mounted.entry)]
    await asRoot('for dir in "$@"; do mkdir -p "$dir"; done', 'mkdir', ...dirs.map(inside))
    for (const dir of dirs) {
      const source = join(this.options.bundle.root, ...posix.relative(AGENTS_MOUNT, dir).split('/'))
      await this.docker(['cp', `${source}/.`, `${containerId}:${inside(dir)}`])
    }
    await asRoot('chmod -R a+rX "$0"', CONTAINER_BUNDLE_DIR)
    return paths
  }

  private docker(args: string[]): Promise<void> {
    return new Promise((resolve, reject) => {
      ;(this.options.execFile ?? execFile)(this.options.docker(), args, { timeout: 300_000, windowsHide: true }, (err, _stdout, stderr) =>
        err ? reject(new Error(String(stderr ?? '').trim() || err.message)) : resolve(),
      )
    })
  }

  /** Vrai si ce conteneur, tel quel, est celui enregistré sous sa clé. */
  holds(container: RunningContainer): boolean {
    return this.containers.get(ContainerRunnerHosts.key(container.id))?.container === container
  }

  has(key: string): boolean {
    return this.containers.has(key)
  }

  unregister(key: string): void {
    this.containers.delete(key)
  }

  /** L'adresse de connexion telle que le conteneur la joint : celle de son MCP, sauf scellé. */
  connectUrl(key: string): string {
    const registered = this.containers.get(key)
    if (registered?.container.runnerUrl) return runnerConnectUrl(registered.container.runnerUrl)
    const url = this.options.agentUrl()
    return runnerConnectUrl(registered ? containerUrlOfHost(registered.container, url) : url)
  }

  /**
   * Lance l'hôte du conteneur `key`. Rend toujours `undefined` : son pid n'est pas sur
   * cette machine. Un échec se journalise ; le registre le dira par son délai de connexion.
   */
  launch(key: string, boot: RunnerHostBoot): undefined {
    const registered = this.containers.get(key)
    if (!registered) {
      this.options.log?.(`hôte de runner ${key} : conteneur inconnu, rien à lancer`)
      return undefined
    }
    this.start(key, registered, boot).catch((err: unknown) =>
      this.options.log?.(`hôte de runner ${key} : lancement impossible : ${errorMessage(err)}`),
    )
    return undefined
  }

  private async start(key: string, registered: Registered, boot: RunnerHostBoot): Promise<void> {
    const { container, paths, environment } = registered
    const { node, entry } = paths
    const args = [
      'exec',
      '-i',
      '-u',
      container.user,
      ...Object.entries(container.env).flatMap(([name, value]) => ['-e', `${name}=${value}`]),
      container.id,
      ...hostCommand(node, entry),
    ]
    const child = (this.options.spawn ?? spawn)(this.options.docker(), args, {
      detached: true,
      stdio: ['pipe', 'ignore', 'ignore'],
      windowsHide: true,
    })
    child.on('error', (err) => this.options.log?.(`hôte de runner ${key} : docker exec impossible : ${err.message}`))
    child.on('exit', (code, signal) => this.options.log?.(`hôte de runner ${key} terminé (${code ?? signal})`))
    child.stdin?.on('error', () => undefined)
    child.stdin?.end(JSON.stringify(containerBoot(boot, environment)))
    child.unref()
  }

  /**
   * Vrai si l'hôte lancé dans ce conteneur vit encore : le pid qu'il a laissé y est celui
   * d'un process de l'hôte de runner. Un serveur redémarré l'attend alors plutôt que d'en
   * lancer un autre, qui remplacerait son jeton et arrêterait les runners qu'il garde.
   */
  alive(key: string): Promise<boolean> {
    if (!ContainerRunnerHosts.handles(key)) return Promise.resolve(false)
    const containerId = key.slice(CONTAINER_HOST_PREFIX.length)
    return new Promise((resolve) => {
      ;(this.options.execFile ?? execFile)(
        this.options.docker(),
        ['exec', '-u', 'root', containerId, '/bin/sh', '-c', ALIVE_SCRIPT, CONTAINER_HOST_DIR],
        { timeout: 10_000, windowsHide: true },
        (err) => resolve(!err),
      )
    })
  }
}

/** Le pid de l'hôte, s'il lit encore une ligne de commande de l'hôte de runner. */
const ALIVE_SCRIPT = 'p=$(cat "$0/pid" 2>/dev/null) && [ -n "$p" ] && grep -q runner-host "/proc/$p/cmdline" 2>/dev/null'

/**
 * La commande de l'hôte dans le conteneur : son dossier à lui seul, son pid, puis Node à
 * la place du shell, stdin gardé pour le boot, la sortie dans le log.
 */
export function hostCommand(node: string, entry: string): string[] {
  return [
    '/bin/sh',
    '-c',
    'umask 077; mkdir -p "$0" && cd "$0" || exit 1; echo $$ >pid; exec "$1" "$2" >host.log 2>&1',
    CONTAINER_HOST_DIR,
    node,
    entry,
  ]
}

/**
 * Le boot du registre, avec ce qui vaut dans le conteneur : son spool, son pty, son
 * environnement, et le registre de ses groupes de processus. Le conteneur d'un projet est
 * partagé (VS Code y lance les siens) : un hôte qui meurt n'y laisse que ce qu'il a
 * lancé, que le suivant tue à son démarrage (`ledger.ts`, #416).
 */
export function containerBoot(boot: RunnerHostBoot, environment: ExecutionEnvironment): RunnerHostBoot {
  return { ...boot, spoolDir: `${CONTAINER_HOST_DIR}/spool`, ledgerDir: `${CONTAINER_HOST_DIR}/procs`, bundledPty: true, environment }
}

/** Le conteneur d'un fournisseur de dev container de projet ; null pour un autre. */
export function devcontainerIdOf(environment: EnvironmentProvider): string | null {
  return environment instanceof HostedDevcontainer ? environment.containerId : null
}
