import { execFile, spawn as spawnProcess, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createServer, type AddressInfo } from 'node:net'
import { posix, win32 } from 'node:path'
import { spawn as spawnPty, type IPty } from 'node-pty'
import type { ExecutionEnvironment } from '@solera/protocol'
import type { EnvironmentProvider, ExecRequest, ExecResult, PtyRequest, SpawnRequest } from '../provider.js'
import { containerPathOf, hostPathOf } from './paths.js'
import { findRelay, relaySocket } from './ports.js'

/** Le dev container d'un projet, une fois démarré : ce qu'il faut pour y lancer un processus. */

/** Les noms de la boucle locale, tels qu'une adresse d'écoute ou une URL les écrivent. */
export const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '::1', '[::1]']

export interface RunningContainer {
  id: string
  /** L'utilisateur sous lequel le `devcontainer.json` fait travailler (`remoteUser`). */
  user: string
  /** Le shell de connexion de cet utilisateur dans le conteneur. */
  loginShell: string
  /** Le dossier du projet sur l'hôte, et là où le `devcontainer.json` le monte. */
  workspace: string
  remoteWorkspaceFolder: string
  /**
   * Le conteneur a les montages de Solera : il l'a créé lui-même. Faux pour un conteneur
   * que VS Code a démarré avant lui : on y ouvre des terminaux, pas de session d'agent.
   */
  solerasMounts: boolean
  /**
   * L'environnement de l'utilisateur dans le conteneur, tel que `devcontainer exec` le
   * compose (`remoteEnv`, `userEnvProbe`) : le PATH d'un nvm ou d'un sdkman y est.
   */
  env: Record<string, string>
  /** Le CLI de chaque agent dans le conteneur, par nom de binaire. */
  agents: Map<string, string>
  /** L'hôte vu du conteneur : `host.docker.internal`, la passerelle sous Linux, ou `127.0.0.1` sur le réseau de l'hôte. */
  hostAddress: string
}

/**
 * Les variables qui décrivent l'hôte et non ce que Solera ajoute : le conteneur garde
 * les siennes. Le reste de ce qui diffère de l'environnement du serveur (jetons, homes de
 * compte, origine des processus) traverse.
 */
const HOST_ONLY = new Set([
  'PATH',
  // Le PATH de Windows, que Solera complète pour un terminal : Linux distingue la casse.
  'Path',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'PWD',
  'OLDPWD',
  'SHLVL',
  'HOSTNAME',
  '_',
])

/** Le délai laissé à un processus du conteneur pour finir avant d'être tué. */
const KILL_AFTER_S = 3

/** Les shells de l'hôte qu'un terminal ou une action demande : remplacés par celui du conteneur. */
const SHELLS = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'pwsh', 'powershell'])

/**
 * Le dev container d'un projet, non confiné (ADR 0001, #140) : le CLI entier et les
 * terminaux y tournent, par `docker exec`, sous l'utilisateur du `devcontainer.json`.
 *
 * `docker exec` plutôt que `devcontainer exec` à chaque lancement : il prend un dossier
 * de travail, ne relance pas Node ni la lecture de la configuration, et laisse les
 * secrets dans l'environnement du client (`-e NOM` sans valeur) au lieu de la ligne de
 * commande. Ce que `devcontainer exec` ajoute (l'environnement de l'utilisateur) est lu
 * une fois au démarrage du conteneur et rejoué ici.
 *
 * Partagé par toutes les sessions non confinées du projet : `close` ne fait rien, Solera
 * n'arrête jamais le conteneur de lui-même.
 */
export class DevcontainerEnvironment implements EnvironmentProvider {
  readonly environment: ExecutionEnvironment = { where: 'devcontainer', confined: false }

  constructor(
    private readonly container: RunningContainer,
    private readonly docker: string,
    private readonly host: NodeJS.ProcessEnv = process.env,
    /** Le système de l'hôte : sous Windows, ses chemins se traduisent (#151). */
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  get containerId(): string {
    return this.container.id
  }

  spawn(request: SpawnRequest): ChildProcessWithoutNullStreams {
    const { args, env, pidFile } = this.dockerExec(request, false)
    const child = spawnProcess(this.docker, args, {
      env,
      signal: request.signal,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    // Tuer le client `docker exec` ne tue pas ce qu'il a lancé dans le conteneur.
    child.once('exit', () => this.reap(pidFile, this.command(request.command)))
    return child
  }

  spawnPty(request: PtyRequest): IPty {
    const { args, env, pidFile } = this.dockerExec(request, true)
    const pty = spawnPty(this.docker, args, {
      name: request.name,
      cols: request.cols,
      rows: request.rows,
      env: env as Record<string, string>,
    })
    pty.onExit(() => this.reap(pidFile, this.command(request.command)))
    const signal = request.signal
    if (signal) {
      const kill = () => pty.kill()
      signal.addEventListener('abort', kill, { once: true })
      pty.onExit(() => signal.removeEventListener('abort', kill))
    }
    return pty
  }

  exec(request: ExecRequest): Promise<ExecResult> {
    const { args, env, pidFile } = this.dockerExec(request, false)
    return new Promise((resolve, reject) => {
      execFile(
        this.docker,
        args,
        { env, signal: request.signal, timeout: request.timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
        (err, stdout, stderr) => {
          this.reap(pidFile, this.command(request.command))
          const code = err ? (err as { code?: unknown }).code : 0
          if (err && typeof code !== 'number') return reject(err)
          resolve({ stdout: String(stdout), stderr: String(stderr), code: typeof code === 'number' ? code : 0 })
        },
      )
    })
  }

  /** Le CLI d'un agent, tel que Solera l'a apporté dans le conteneur ; rien d'autre. */
  resolveBinary(binary: string): string | null {
    return this.container.agents.get(binaryName(binary)) ?? null
  }

  /**
   * Avec les montages de Solera, les dossiers de travail sont au chemin que
   * `containerPathOf` leur donne : le même que sur l'hôte, sauf sous Windows natif
   * (`/mnt/c/…`). Sans eux, seul le dossier du projet existe, là où le
   * `devcontainer.json` le monte.
   */
  pathInside(hostPath: string): string {
    if (this.container.solerasMounts) return containerPathOf(hostPath, this.platform) ?? hostPath
    const path = this.platform === 'win32' ? win32 : posix
    const relative = path.relative(this.container.workspace, hostPath)
    if (relative.startsWith('..') || path.isAbsolute(relative)) return hostPath
    return posix.join(this.container.remoteWorkspaceFolder, ...relative.split(path.sep))
  }

  pathOutside(insidePath: string): string {
    if (!posix.isAbsolute(insidePath)) return insidePath
    if (this.container.solerasMounts) return hostPathOf(insidePath, this.platform) ?? insidePath
    const relative = posix.relative(this.container.remoteWorkspaceFolder, insidePath)
    if (relative.startsWith('..') || posix.isAbsolute(relative)) return insidePath
    const path = this.platform === 'win32' ? win32 : posix
    return path.join(this.container.workspace, ...relative.split('/'))
  }

  /** La boucle locale de l'hôte devient l'hôte vu du conteneur. */
  urlOfHost(url: string): string {
    const parsed = new URL(url)
    const address = this.container.hostAddress
    // Sur le réseau de l'hôte, sa boucle locale est aussi celle du conteneur.
    if (!LOOPBACK_HOSTS.includes(parsed.hostname) || LOOPBACK_HOSTS.includes(address)) return url
    parsed.hostname = address.includes(':') ? `[${address}]` : address
    return parsed.toString().replace(/\/$/, '')
  }

  /**
   * Un serveur de la boucle locale du conteneur, relayé sur celle de l'hôte : sous
   * Docker Desktop, l'adresse du conteneur n'est pas joignable de l'hôte, et le CLI
   * n'écoute de toute façon que sur sa boucle locale (#152). Chaque connexion passe par
   * un `docker exec`, comme les ports du projet (`PortForwarder`).
   */
  async urlFromHost(url: string): Promise<{ url: string; close(): void }> {
    const parsed = new URL(url)
    const identity = { url, close: () => undefined }
    // Sur le réseau de l'hôte, sa boucle locale est aussi celle du conteneur.
    if (!LOOPBACK_HOSTS.includes(parsed.hostname) || LOOPBACK_HOSTS.includes(this.container.hostAddress)) return identity
    const relay = await findRelay(this.docker, this.container.id)
    if (!relay) {
      throw new Error(`The dev container has no tool to relay ${url} to the host: install one of socat, python3, node, bash or nc in its image.`)
    }
    const address = parsed.hostname.replace(/^\[|\]$/g, '')
    const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80))
    const server = createServer((socket) => {
      socket.pause()
      relaySocket(socket, this.docker, this.container.id, relay, address === 'localhost' ? '127.0.0.1' : address, port)
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject)
        resolve()
      })
    })
    parsed.hostname = '127.0.0.1'
    parsed.port = String((server.address() as AddressInfo).port)
    return { url: parsed.toString().replace(/\/$/, ''), close: () => server.close() }
  }

  async copyIn(hostPath: string, insidePath: string): Promise<void> {
    await this.dockerCommand(['cp', hostPath, `${this.container.id}:${insidePath}`])
  }

  async copyOut(insidePath: string, hostPath: string): Promise<void> {
    await this.dockerCommand(['cp', `${this.container.id}:${insidePath}`, hostPath])
  }

  async close(): Promise<void> {}

  /**
   * La ligne de `docker exec` d'un lancement. Le processus écrit son pid dans un fichier
   * du conteneur avant de se remplacer par la commande : c'est ce qui permet de le tuer
   * quand le client meurt.
   */
  private dockerExec(request: SpawnRequest, tty: boolean) {
    const pidFile = `/tmp/solera-${randomUUID()}.pid`
    const passed = this.passedEnv(request.env)
    const flags = [
      ...Object.entries(this.container.env).flatMap(([key, value]) => (key in passed ? [] : ['-e', `${key}=${value}`])),
      // Sans valeur : docker la prend dans l'environnement de son client, où on la pose.
      ...Object.keys(passed).flatMap((key) => ['-e', key]),
    ]
    const cwd = request.cwd ? this.pathInside(request.cwd) : this.container.remoteWorkspaceFolder
    const args = [
      'exec',
      '-i',
      ...(tty ? ['-t'] : []),
      '-u',
      this.container.user,
      '-w',
      cwd,
      ...flags,
      this.container.id,
      '/bin/sh',
      '-c',
      'echo $$ >"$0"; exec "$@"',
      pidFile,
      ...this.commandLine(request, tty),
    ]
    return { args, env: { ...this.host, ...passed }, pidFile }
  }

  /** Une commande de l'hôte, dite dans les termes du conteneur. */
  private commandLine(request: SpawnRequest, tty: boolean): string[] {
    return containerCommandLine(request, tty, this.container)
  }

  private command(command: string): string {
    return containerCommand(command, this.container)
  }

  /** Ce que Solera ajoute à l'environnement du serveur, sans ce qui ne vaut que pour l'hôte. */
  private passedEnv(env: NodeJS.ProcessEnv | undefined): Record<string, string> {
    return passedEnv(env, this.host)
  }

  /**
   * Tue le processus d'un lancement s'il vit encore, avec tout son groupe : un shell
   * interactif ignore SIGTERM, et une action `pnpm dev` a des enfants qui tiennent un
   * port. HUP et TERM d'abord, KILL si le groupe vit encore après `KILL_AFTER_S`.
   * Vérifie d'abord que ce pid porte toujours la commande lancée : un pid peut avoir
   * été repris. `docker exec` fait de son processus le chef de sa session et de son
   * groupe, avec ou sans terminal : le groupe porte donc son pid.
   */
  private reap(pidFile: string, command: string): void {
    const script =
      'f="$0"; c="$1"; [ -f "$f" ] || exit 0; p=$(cat "$f"); rm -f "$f"; ' +
      '[ -r "/proc/$p/cmdline" ] && tr "\\000" " " <"/proc/$p/cmdline" | grep -qF -- "$c" || exit 0; ' +
      'kill -HUP "-$p" 2>/dev/null; kill -TERM "-$p" 2>/dev/null || kill -TERM "$p" 2>/dev/null; ' +
      `i=0; while [ $i -lt ${KILL_AFTER_S * 10} ] && kill -0 "-$p" 2>/dev/null; do sleep 0.1; i=$((i+1)); done; ` +
      'kill -KILL "-$p" 2>/dev/null; exit 0'
    execFile(
      this.docker,
      ['exec', '-u', 'root', this.container.id, '/bin/sh', '-c', script, pidFile, command],
      { timeout: (KILL_AFTER_S + 15) * 1000, windowsHide: true },
      () => undefined,
    )
  }

  private dockerCommand(args: string[]): Promise<void> {
    return new Promise((resolve, reject) => {
      execFile(this.docker, args, { timeout: 120_000, windowsHide: true }, (err, _stdout, stderr) =>
        err ? reject(new Error(String(stderr).trim() || err.message)) : resolve(),
      )
    })
  }
}

/**
 * Ce que Solera ajoute à l'environnement du serveur pour un lancement, sans ce qui ne
 * vaut que pour l'hôte : ce qui traverse vers un conteneur. Partagé avec le fournisseur
 * « pod » (ADR 0002).
 */
export function passedEnv(env: NodeJS.ProcessEnv | undefined, host: NodeJS.ProcessEnv): Record<string, string> {
  if (!env) return {}
  const passed: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || HOST_ONLY.has(key) || key.startsWith('DOCKER_')) continue
    if (host[key] === value) continue
    passed[key] = value
  }
  return passed
}

/** Un shell de l'hôte devient le shell de connexion du conteneur ; un CLI apporté par Solera reste lui-même. */
export function containerCommand(command: string, container: Pick<RunningContainer, 'loginShell' | 'agents'>): string {
  return SHELLS.has(binaryName(command)) && !container.agents.has(binaryName(command)) ? container.loginShell : command
}

/** Une commande de l'hôte, dite dans les termes du conteneur. */
export function containerCommandLine(
  request: Pick<SpawnRequest, 'command' | 'args'>,
  tty: boolean,
  container: Pick<RunningContainer, 'loginShell' | 'agents'>,
): string[] {
  const command = containerCommand(request.command, container)
  const args = command === request.command ? request.args : shellArgs(request.command, request.args)
  // Un terminal vide : le shell de connexion, qui charge le profil du conteneur.
  if (command === container.loginShell && args.length === 0 && tty) return [command, '-l']
  return [command, ...args]
}

/**
 * Les arguments d'un shell de l'hôte, pour le shell POSIX du conteneur qui le remplace.
 * Seuls ceux de PowerShell, le shell d'un terminal sous Windows natif, sont à traduire :
 * `-NoLogo` n'a pas d'équivalent, `-Command` devient `-lc` (#151).
 */
export function shellArgs(hostShell: string, args: string[]): string[] {
  const name = binaryName(hostShell).toLowerCase()
  if (name !== 'pwsh' && name !== 'powershell') return args
  return args.filter((arg) => arg.toLowerCase() !== '-nologo').map((arg) => (arg.toLowerCase() === '-command' ? '-lc' : arg))
}

/** `claude`, `/usr/bin/zsh`, `C:\…\codex.cmd` → `claude`, `zsh`, `codex`. */
export function binaryName(command: string): string {
  const base = command.split(/[\\/]/).pop() ?? command
  return base.replace(/\.(cmd|bat|exe)$/i, '')
}
