import { spawn as spawnProcess, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { rename, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import type { IDisposable, IPty } from 'node-pty'
import { DEVCONTAINER_ENVIRONMENT, type ExecutionEnvironment } from '@solera/protocol'
import { withoutHostBindings } from '../confined/plan.js'
import { binaryName, containerCommandLine, LOOPBACK_HOSTS, passedEnv } from '../devcontainer/environment.js'
import type { EnvironmentProvider, ExecRequest, ExecResult, PtyRequest, SpawnRequest } from '../provider.js'
import type { ExecStream, KubeApi } from './api.js'
import { POD_CONTAINER } from './spec.js'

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
}

/** Le délai laissé à un processus du pod pour finir avant d'être tué. */
const KILL_AFTER_S = 3

/**
 * Le lanceur de chaque processus : il charge l'environnement que Solera a déposé (et
 * l'efface), écrit son pid pour qu'on puisse le tuer, entre dans son dossier, puis se
 * remplace par la commande. `$0` est le fichier d'environnement, `$1` celui du pid, `$2`
 * le dossier.
 */
const LAUNCHER = '. "$0" && rm -f "$0" && echo $$ >"$1" && cd "$2" || exit 127; shift 2; exec "$@"'

/**
 * Le pod Kubernetes d'un projet, non confiné (ADR 0002, #308) : le CLI des agents, les
 * terminaux et les serveurs de dev y tournent, par l'API `exec`.
 *
 * Les dossiers de Solera y sont montés **aux mêmes chemins** : les chemins sont
 * l'identité, les liens git des worktrees restent valides, et rien n'est à traduire dans
 * ce que Solera passe au CLI.
 *
 * L'API `exec` ne prend ni environnement ni dossier : chaque lancement dépose d'abord
 * son environnement dans un fichier du pod, lisible du seul utilisateur, que le lanceur
 * lit et efface. Les jetons d'un compte ne passent ainsi ni par l'URL de l'`exec`, que
 * l'API peut journaliser, ni par la ligne de commande.
 *
 * Partagé par toutes les sessions non confinées du projet : `close` ne fait rien.
 */
export class PodEnvironment implements EnvironmentProvider {
  readonly environment: ExecutionEnvironment

  constructor(
    private readonly pod: RunningPod,
    private readonly api: KubeApi,
    private readonly host: NodeJS.ProcessEnv = process.env,
    /**
     * Le pod d'une session confinée (#312) : son environnement, et pas une variable qui
     * mène à l'hôte (agent SSH, `XDG_*`, `CLAUDE_CONFIG_DIR`), même posée par Solera.
     */
    private readonly confined: ExecutionEnvironment | null = null,
  ) {
    this.environment = confined ?? DEVCONTAINER_ENVIRONMENT
  }

  get podName(): string {
    return this.pod.name
  }

  spawn(request: SpawnRequest): ChildProcessWithoutNullStreams {
    const launch = this.launch(request, false)
    const child = new PodProcess(launch.stop)
    launch.started.then(
      (stream) => child.attach(stream),
      (err: unknown) => child.fail(err instanceof Error ? err : new Error(String(err))),
    )
    const signal = request.signal
    if (signal) {
      if (signal.aborted) child.kill()
      else signal.addEventListener('abort', () => child.kill(), { once: true })
    }
    return child as unknown as ChildProcessWithoutNullStreams
  }

  spawnPty(request: PtyRequest): IPty {
    const launch = this.launch(request, true)
    const pty = new PodPty(request, launch.stop)
    launch.started.then(
      (stream) => pty.attach(stream),
      (err: unknown) => pty.fail(err instanceof Error ? err : new Error(String(err))),
    )
    const signal = request.signal
    if (signal) {
      const kill = () => pty.kill()
      signal.addEventListener('abort', kill, { once: true })
      pty.onExit(() => signal.removeEventListener('abort', kill))
    }
    return pty
  }

  exec(request: ExecRequest): Promise<ExecResult> {
    if (request.signal?.aborted) return Promise.reject(abortReason(request.signal))
    const launch = this.launch(request, false)
    return new Promise((resolve, reject) => {
      const stdout: Buffer[] = []
      const stderr: Buffer[] = []
      let stream: ExecStream | null = null
      const timer = setTimeout(() => {
        stream?.close()
        launch.stop()
        reject(new Error(`${binaryName(request.command)} did not finish within ${request.timeoutMs} ms in the pod.`))
      }, request.timeoutMs)
      const abort = () => {
        clearTimeout(timer)
        stream?.close()
        launch.stop()
        reject(abortReason(request.signal))
      }
      request.signal?.addEventListener('abort', abort, { once: true })
      launch.started.then(
        (started) => {
          stream = started
          started.onStdout((data) => stdout.push(data))
          started.onStderr((data) => stderr.push(data))
          started.end()
          started.onExit((code, error) => {
            clearTimeout(timer)
            request.signal?.removeEventListener('abort', abort)
            if (code === null) return reject(error ?? new Error('The command did not run in the pod.'))
            resolve({ stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8'), code })
          })
        },
        (err: unknown) => {
          clearTimeout(timer)
          reject(err)
        },
      )
    })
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
    const parsed = new URL(url)
    if (!LOOPBACK_HOSTS.includes(parsed.hostname)) return url
    const solera = new URL(this.pod.soleraUrl)
    parsed.protocol = solera.protocol
    parsed.hostname = solera.hostname
    parsed.port = solera.port
    return parsed.toString().replace(/\/$/, '')
  }

  /** Par `tar` dans les deux sens, comme `kubectl cp` : l'image doit l'avoir. */
  async copyIn(hostPath: string, insidePath: string): Promise<void> {
    const directory = (await stat(hostPath)).isDirectory()
    const local = spawnProcess('tar', ['-C', directory ? hostPath : dirname(hostPath), '-cf', '-', directory ? '.' : basename(hostPath)], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const target = directory ? insidePath : dirname(insidePath)
    const script = directory
      ? 'mkdir -p "$0" && tar -C "$0" -xf -'
      : 'mkdir -p "$0" && tar -C "$0" -xf - && { [ "$0/$1" = "$2" ] || mv -f "$0/$1" "$2"; }'
    const stream = this.api.exec({
      ...this.target(),
      command: ['/bin/sh', '-c', script, target, basename(hostPath), insidePath],
      tty: false,
    })
    local.stdout.on('data', (data: Buffer) => stream.write(data))
    local.stdout.on('end', () => stream.end())
    const packed = new Promise<void>((resolve, reject) => {
      local.once('error', reject)
      local.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`tar exited with ${code} while copying ${hostPath} into the pod.`))))
    })
    // Un tar local en échec ferme la connexion : le tar du pod ne reste pas à attendre.
    packed.catch(() => stream.close())
    await Promise.all([packed, finished(stream, `copy ${hostPath} into the pod`)])
  }

  async copyOut(insidePath: string, hostPath: string): Promise<void> {
    const directory = (await this.exec({ command: '/bin/sh', args: ['-c', '[ -d "$0" ]', insidePath], timeoutMs: 30_000 })).code === 0
    const stream = this.api.exec({
      ...this.target(),
      command: ['/bin/sh', '-c', directory ? 'tar -C "$0" -cf - .' : 'tar -C "$(dirname "$0")" -cf - "$(basename "$0")"', insidePath],
      tty: false,
    })
    stream.end()
    const target = directory ? hostPath : dirname(hostPath)
    await new Promise<void>((resolve, reject) => {
      const local = spawnProcess('/bin/sh', ['-c', 'mkdir -p "$0" && tar -C "$0" -xf -', target], { stdio: ['pipe', 'ignore', 'pipe'] })
      local.once('error', (err) => {
        stream.close()
        reject(err)
      })
      // Un tar local mort ferme son entrée : sans écouteur, l'EPIPE ferait tomber le serveur.
      local.stdin.on('error', () => stream.close())
      stream.onStdout((data) => local.stdin.write(data))
      stream.onExit((code, error) => {
        local.stdin.end()
        if (code !== 0) reject(error ?? new Error(`Copying ${insidePath} out of the pod failed (exit ${code}).`))
      })
      local.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`tar exited with ${code} while copying ${insidePath} out of the pod.`))))
    })
    if (!directory && basename(insidePath) !== basename(hostPath)) await rename(join(dirname(hostPath), basename(insidePath)), hostPath)
  }

  async close(): Promise<void> {}

  private target() {
    return { namespace: this.pod.namespace, pod: this.pod.name, container: POD_CONTAINER }
  }

  /**
   * Dépose l'environnement d'un lancement, puis lance la commande. `stop` l'arrête à
   * tout moment : avant le lancement, il n'a pas lieu et le fichier d'environnement
   * est effacé ; après, le processus est tué par son pid.
   */
  private launch(request: SpawnRequest, tty: boolean): { started: Promise<ExecStream>; stop: () => void } {
    const id = randomUUID()
    const envFile = `/tmp/solera-${id}.env`
    const pidFile = `/tmp/solera-${id}.pid`
    const passed = passedEnv(request.env, this.host)
    const env = { ...this.pod.env, ...(this.confined ? withoutHostBindings(passed) : passed) }
    const cwd = request.cwd ?? this.pod.workspace
    // La commande telle qu'elle tourne : un shell de l'hôte devient celui du pod.
    const command = containerCommandLine(request, tty, this.pod)
    let stopped = false
    let launched = false
    const started = (async () => {
      const writer = this.api.exec({ ...this.target(), command: ['/bin/sh', '-c', 'umask 077 && cat >"$0"', envFile], tty: false })
      writer.write(envScript(env))
      writer.end()
      await finished(writer, 'prepare the environment of the command')
      if (stopped) {
        this.run(['/bin/sh', '-c', 'rm -f "$0"', envFile])
        throw new Error(`${binaryName(request.command)} was stopped before it started in the pod.`)
      }
      launched = true
      return this.api.exec({
        ...this.target(),
        command: ['/bin/sh', '-c', LAUNCHER, envFile, pidFile, cwd, ...command],
        tty,
      })
    })()
    const stop = () => {
      if (stopped) return
      stopped = true
      if (launched) this.reapLater(pidFile, command[0]!)
    }
    return { started, stop }
  }

  /** Une commande du pod dont on n'attend rien. */
  private run(command: string[]): void {
    const stream = this.api.exec({ ...this.target(), command, tty: false })
    stream.end()
    stream.onExit(() => undefined)
  }

  /**
   * Tue le processus d'un lancement s'il vit encore, avec tout son groupe : couper le
   * WebSocket de l'`exec` ne le tue pas. HUP et TERM d'abord, KILL si le groupe vit encore
   * après `KILL_AFTER_S`. Le pid est vérifié contre la commande lancée : il a pu être repris.
   */
  private reapLater(pidFile: string, command: string): void {
    // Le lanceur vient peut-être de partir : son pid s'écrit dans l'instant.
    const script =
      'f="$0"; c="$1"; i=0; while [ ! -f "$f" ] && [ $i -lt 20 ]; do sleep 0.1; i=$((i+1)); done; ' +
      '[ -f "$f" ] || exit 0; p=$(cat "$f"); rm -f "$f"; ' +
      '[ -r "/proc/$p/cmdline" ] && tr "\\000" " " <"/proc/$p/cmdline" | grep -qF -- "$c" || exit 0; ' +
      'kill -HUP "-$p" 2>/dev/null; kill -TERM "-$p" 2>/dev/null || kill -TERM "$p" 2>/dev/null; ' +
      `i=0; while [ $i -lt ${KILL_AFTER_S * 10} ] && kill -0 "$p" 2>/dev/null; do sleep 0.1; i=$((i+1)); done; ` +
      'kill -KILL "-$p" 2>/dev/null || kill -KILL "$p" 2>/dev/null; exit 0'
    this.run(['/bin/sh', '-c', script, pidFile, binaryName(command)])
  }
}

function abortReason(signal: AbortSignal | undefined): Error {
  return signal?.reason instanceof Error ? signal.reason : new Error('Aborted.')
}

/** Attend la fin d'un `exec` qui doit réussir. */
function finished(stream: ExecStream, what: string): Promise<void> {
  const stderr: Buffer[] = []
  stream.onStderr((data) => stderr.push(data))
  return new Promise((resolve, reject) => {
    stream.onExit((code, error) => {
      if (code === 0) return resolve()
      const detail = Buffer.concat(stderr).toString('utf8').trim()
      reject(error ?? new Error(`Could not ${what} in the pod (exit ${code})${detail ? `: ${detail}` : ''}.`))
    })
  })
}

/** Un environnement, en `export` d'un shell POSIX : les valeurs entre apostrophes, sans aucune expansion. */
export function envScript(env: Record<string, string>): string {
  return Object.entries(env)
    .filter(([key]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
    .map(([key, value]) => `export ${key}='${value.replaceAll("'", `'\\''`)}'\n`)
    .join('')
}

/**
 * Un processus du pod, vu comme un processus enfant de Node : ce que les clients des
 * agents en lisent (les trois flux, `exit`, `error`, `kill`, `exitCode`). Ce qu'on
 * écrit avant que l'`exec` soit ouvert attend qu'il le soit.
 */
class PodProcess extends EventEmitter {
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly stdin: Writable
  readonly pid = undefined
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  killed = false
  private stream: ExecStream | null = null
  private pending: { data?: Buffer; end?: true }[] = []
  private done = false

  constructor(private readonly stop: () => void) {
    super()
    this.stdin = new Writable({
      write: (chunk: Buffer, _encoding, callback) => {
        if (this.stream) this.stream.write(chunk)
        else this.pending.push({ data: chunk })
        callback()
      },
      final: (callback) => {
        if (this.stream) this.stream.end()
        else this.pending.push({ end: true })
        callback()
      },
    })
  }

  attach(stream: ExecStream): void {
    if (this.done) {
      stream.close()
      return
    }
    this.stream = stream
    stream.onStdout((data) => this.stdout.write(data))
    stream.onStderr((data) => this.stderr.write(data))
    stream.onExit((code, error) => {
      if (code === null && error && !this.killed) this.stderr.write(`${error.message}\n`)
      this.exit(code, code === null ? 'SIGKILL' : null)
    })
    for (const entry of this.pending.splice(0)) {
      if (entry.data) stream.write(entry.data)
      if (entry.end) stream.end()
    }
  }

  /** Le lancement a échoué : comme Node pour un processus qui n'a pas démarré, `error` puis `close`, sans `exit`. */
  fail(error: Error): void {
    if (this.done) return
    this.done = true
    this.stdout.end()
    this.stderr.end()
    this.emit('error', error)
    this.emit('close', null, null)
  }

  kill(): boolean {
    if (this.done) return false
    this.killed = true
    this.stop()
    // Sans `exec` ouvert, il n'y a pas encore de processus à attendre.
    if (!this.stream) this.exit(null, 'SIGTERM')
    return true
  }

  private exit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.done) return
    this.done = true
    this.exitCode = code
    this.signalCode = code === null ? (signal ?? 'SIGTERM') : null
    this.stdout.end()
    this.stderr.end()
    this.emit('exit', this.exitCode, this.signalCode)
    this.emit('close', this.exitCode, this.signalCode)
  }
}

/** Un terminal du pod, vu comme un pseudo-terminal de node-pty. */
class PodPty implements IPty {
  readonly pid = 0
  readonly process: string
  handleFlowControl = false
  cols: number
  rows: number
  private readonly decoder = new TextDecoder('utf8')
  private readonly dataListeners = new Set<(data: string) => void>()
  private readonly exitListeners = new Set<(event: { exitCode: number; signal?: number }) => void>()
  private stream: ExecStream | null = null
  private pending: string[] = []
  private exited: { exitCode: number; signal?: number } | null = null

  constructor(
    request: PtyRequest,
    private readonly stop: () => void,
  ) {
    this.process = binaryName(request.command)
    this.cols = request.cols
    this.rows = request.rows
  }

  readonly onData = (listener: (data: string) => void): IDisposable => {
    this.dataListeners.add(listener)
    return { dispose: () => this.dataListeners.delete(listener) }
  }

  readonly onExit = (listener: (event: { exitCode: number; signal?: number }) => void): IDisposable => {
    if (this.exited) {
      const exited = this.exited
      queueMicrotask(() => listener(exited))
      return { dispose: () => undefined }
    }
    this.exitListeners.add(listener)
    return { dispose: () => this.exitListeners.delete(listener) }
  }

  attach(stream: ExecStream): void {
    if (this.exited) {
      stream.close()
      return
    }
    this.stream = stream
    stream.resize(this.cols, this.rows)
    stream.onStdout((data) => this.emitData(this.decoder.decode(data, { stream: true })))
    stream.onExit((code, error) => {
      if (code === null && error) this.emitData(`\r\n${error.message}\r\n`)
      this.exit(code ?? 1)
    })
    for (const data of this.pending.splice(0)) stream.write(data)
  }

  fail(error: Error): void {
    this.emitData(`${error.message}\r\n`)
    this.exit(1)
  }

  resize(columns: number, rows: number): void {
    this.cols = columns
    this.rows = rows
    this.stream?.resize(columns, rows)
  }

  clear(): void {}

  write(data: string | Buffer): void {
    const text = typeof data === 'string' ? data : data.toString('utf8')
    if (this.stream) this.stream.write(text)
    else if (!this.exited) this.pending.push(text)
  }

  kill(): void {
    if (this.exited) return
    this.stop()
    if (!this.stream) this.exit(1, 15)
  }

  pause(): void {}

  resume(): void {}

  private emitData(data: string): void {
    if (data) for (const listener of this.dataListeners) listener(data)
  }

  private exit(exitCode: number, signal?: number): void {
    if (this.exited) return
    this.exited = signal === undefined ? { exitCode } : { exitCode, signal }
    for (const listener of [...this.exitListeners]) listener(this.exited)
    this.exitListeners.clear()
  }
}
