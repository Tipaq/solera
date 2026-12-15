import { spawn as spawnLocal } from 'node:child_process'
import { rename, stat } from 'node:fs/promises'
import { basename, dirname, join, posix } from 'node:path'
import { PassThrough, Writable, type Readable } from 'node:stream'
import type { ExecutionEnvironment } from '@solera/protocol'
import type { HostProcessHandle, HostProcessRelay, HostProcessSpec } from '../runner-hosts/registry.js'
import { errorMessage } from '../text.js'
import { binaryName, passedEnv } from './devcontainer/environment.js'
import type { Process, ProcessExit, PtyProcess } from './process.js'
import type { EnvironmentProvider, ExecRequest, ExecResult, PtyRequest, SpawnRequest } from './provider.js'

/**
 * Un environnement dont un hôte de runner possède les processus (#637, ADR 0006) : le
 * pod d'un projet (#652), un conteneur Docker (#653). Chaque processus est lancé, nourri
 * et tué par l'hôte qui tourne **dans** l'environnement, par sa connexion au serveur.
 * Plus d'`exec` par processus, plus de fichier pid ni de script pour les tuer.
 *
 * Une sous-classe dit ce qui est propre à son environnement : les chemins vus de
 * l'intérieur, l'adresse du serveur, les CLI, et au besoin la commande telle qu'elle y
 * tourne (`launchSpec`). Le lancement de l'hôte lui-même est l'affaire du registre des
 * hôtes, sous la clé de l'environnement.
 *
 * `exec`, `copyIn` et `copyOut` passent par `spawn` : une sonde est un processus dont on
 * attend la fin, une copie un `tar` de chaque côté. L'image doit avoir `tar` et `/bin/sh`.
 */
export abstract class RelayedEnvironment implements EnvironmentProvider {
  constructor(
    readonly environment: ExecutionEnvironment,
    protected readonly relay: HostProcessRelay,
    /** La clé de l'hôte de `relay` : les runners des sessions de l'environnement y tournent. */
    readonly runnerHost: string,
    /** L'environnement du serveur, dont rien ne traverse : seulement ce que Solera y ajoute. */
    protected readonly serverEnv: NodeJS.ProcessEnv = process.env,
  ) {}

  abstract resolveBinary(binary: string, managedDir: string): string | null
  abstract pathInside(hostPath: string): string
  abstract pathOutside(insidePath: string): string
  abstract urlOfHost(url: string): string

  /**
   * La commande telle qu'elle part à l'hôte. Par défaut : le dossier vu de l'intérieur,
   * et de l'environnement seulement ce que Solera ajoute à celui du serveur, que l'hôte
   * complète avec le sien. Un pod y ajoutera son environnement de connexion, et y
   * changera un shell de l'hôte pour le sien.
   */
  protected launchSpec(request: SpawnRequest, _tty: boolean): HostProcessSpec {
    return {
      command: request.command,
      args: request.args,
      ...(request.cwd ? { cwd: this.pathInside(request.cwd) } : {}),
      env: passedEnv(request.env, this.serverEnv),
    }
  }

  spawn(request: SpawnRequest): Process {
    const child = new RelayedProcess()
    this.start(child, this.launchSpec(request, false), request.signal)
    return child
  }

  spawnPty(request: PtyRequest): PtyProcess {
    const pty = new RelayedPty()
    this.start(pty, { ...this.launchSpec(request, true), pty: { name: request.name, cols: request.cols, rows: request.rows } }, request.signal)
    return pty
  }

  private start(child: RelayedProcess | RelayedPty, spec: HostProcessSpec, signal: AbortSignal | undefined): void {
    const sink = {
      output: (stream: 'stdout' | 'stderr', data: Buffer, forwarded: () => void) => child.output(stream, data, forwarded),
      data: (text: string) => child.data(text),
      exit: (exit: ProcessExit) => child.finishWith(exit),
    }
    this.relay.spawn(spec, sink).then(
      (handle) => child.attach(handle),
      (err: unknown) => child.finishWith({ code: null, signal: null, error: err instanceof Error ? err : new Error(errorMessage(err)) }),
    )
    if (!signal) return
    const kill = () => child.kill()
    if (signal.aborted) child.kill()
    else signal.addEventListener('abort', kill, { once: true })
    void child.exit.then(() => signal.removeEventListener('abort', kill))
  }

  async exec(request: ExecRequest): Promise<ExecResult> {
    if (request.signal?.aborted) throw abortReason(request.signal)
    const child = this.spawn({ ...request, signal: undefined })
    child.stdin.end()
    let failure: Error | null = null
    const timer = setTimeout(() => {
      failure = new Error(`${binaryName(request.command)} did not finish within ${request.timeoutMs} ms.`)
      child.kill('SIGKILL')
    }, request.timeoutMs)
    const abort = () => {
      failure = abortReason(request.signal)
      child.kill('SIGKILL')
    }
    request.signal?.addEventListener('abort', abort, { once: true })
    try {
      const [exit, stdout, stderr] = await Promise.all([child.exit, text(child.stdout), text(child.stderr)])
      if (failure) throw failure
      if (exit.error) throw exit.error
      if (exit.code === null) throw new Error(`${binaryName(request.command)} was killed by ${exit.signal ?? 'a signal'}.`)
      return { stdout, stderr, code: exit.code }
    } finally {
      clearTimeout(timer)
      request.signal?.removeEventListener('abort', abort)
    }
  }

  /** Un `tar` de chaque côté, comme `kubectl cp`. */
  async copyIn(hostPath: string, insidePath: string): Promise<void> {
    const directory = (await stat(hostPath)).isDirectory()
    const local = spawnLocal('tar', ['-C', directory ? hostPath : dirname(hostPath), '-cf', '-', directory ? '.' : basename(hostPath)], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const target = directory ? insidePath : posix.dirname(insidePath)
    const script = directory
      ? 'mkdir -p "$0" && tar -C "$0" -xf -'
      : 'mkdir -p "$0" && tar -C "$0" -xf - && { [ "$0/$1" = "$2" ] || mv -f "$0/$1" "$2"; }'
    const remote = this.spawn({ command: '/bin/sh', args: ['-c', script, target, basename(hostPath), insidePath] })
    local.stdout.pipe(remote.stdin)
    const packed = localExit(local, `tar while copying ${hostPath} into the environment`)
    // Un tar local en échec : le tar distant ne reste pas à attendre.
    packed.catch(() => remote.kill('SIGKILL'))
    await Promise.all([packed, remoteSuccess(remote, `copy ${hostPath} into the environment`)])
  }

  async copyOut(insidePath: string, hostPath: string): Promise<void> {
    const directory = (await this.exec({ command: '/bin/sh', args: ['-c', '[ -d "$0" ]', insidePath], timeoutMs: 30_000 })).code === 0
    const remote = this.spawn({
      command: '/bin/sh',
      args: ['-c', directory ? 'tar -C "$0" -cf - .' : 'tar -C "$(dirname "$0")" -cf - "$(basename "$0")"', insidePath],
    })
    remote.stdin.end()
    const target = directory ? hostPath : dirname(hostPath)
    const local = spawnLocal('/bin/sh', ['-c', 'mkdir -p "$0" && tar -C "$0" -xf -', target], { stdio: ['pipe', 'ignore', 'pipe'] })
    // Un tar local mort ferme son entrée : sans écouteur, l'EPIPE ferait tomber le serveur.
    local.stdin.on('error', () => remote.kill('SIGKILL'))
    remote.stdout.pipe(local.stdin)
    const unpacked = localExit(local, `tar while copying ${insidePath} out of the environment`)
    unpacked.catch(() => remote.kill('SIGKILL'))
    await Promise.all([unpacked, remoteSuccess(remote, `copy ${insidePath} out of the environment`)])
    if (!directory && posix.basename(insidePath) !== basename(hostPath)) {
      await rename(join(dirname(hostPath), posix.basename(insidePath)), hostPath)
    }
  }

  /** Partagé par les sessions de l'environnement : rien à fermer ici. */
  async close(): Promise<void> {}
}

/** Le côté commun d'un processus relayé : sa fin, et ce qui attend que l'hôte l'ait lancé. */
abstract class Relayed {
  readonly exit: Promise<ProcessExit>
  private resolveExit!: (exit: ProcessExit) => void
  protected handle: HostProcessHandle | null = null
  protected done = false
  private killedWith: NodeJS.Signals | null = null

  constructor() {
    this.exit = new Promise((resolve) => (this.resolveExit = resolve))
  }

  attach(handle: HostProcessHandle): void {
    this.handle = handle
    if (this.killedWith) handle.kill(this.killedWith)
    else this.flush(handle)
  }

  protected abstract flush(handle: HostProcessHandle): void

  kill(signal: NodeJS.Signals = 'SIGTERM'): void {
    if (this.done) return
    if (this.handle) {
      this.handle.kill(signal)
      return
    }
    // Pas encore lancé : il le sera pour être tué aussitôt. Pour l'appelant, c'est fini.
    this.killedWith = signal
    this.finishWith({ code: null, signal })
  }

  /** Sa fin, rendue par l'hôte ; ou un lancement en échec. Une fois. */
  finishWith(exit: ProcessExit): void {
    if (this.done) return
    this.done = true
    this.finish()
    this.resolveExit(exit)
  }

  protected abstract finish(): void
}

/**
 * Un processus aux trois flux, dans l'environnement d'un hôte. Avec la contre-pression
 * de l'hôte (#749), son entrée attend qu'il ait reçu ce qui précède, et sa sortie ne
 * l'acquitte qu'une fois lue : un lecteur lent fait attendre le processus, comme un
 * tube local.
 */
class RelayedProcess extends Relayed implements Process {
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly stdin: Writable
  private pending: Array<{ data?: Buffer; written?: () => void; end?: true }> = []
  /** Les acquittements de sortie qui attendent qu'on lise le flux. */
  private readonly unread = { stdout: [] as Array<() => void>, stderr: [] as Array<() => void> }

  constructor() {
    super()
    this.stdin = new Writable({
      write: (chunk: Buffer, _encoding, callback) => {
        const written = () => callback()
        if (this.handle) this.handle.write(chunk, written)
        else if (!this.done) this.pending.push({ data: chunk, written })
        else callback()
      },
      final: (callback) => {
        if (this.handle) this.handle.end()
        else if (!this.done) this.pending.push({ end: true })
        callback()
      },
    })
  }

  protected flush(handle: HostProcessHandle): void {
    for (const entry of this.pending.splice(0)) {
      if (entry.data) handle.write(entry.data, entry.written)
      if (entry.end) handle.end()
    }
  }

  output(stream: 'stdout' | 'stderr', data: Buffer, forwarded: () => void): void {
    if (this.done || this[stream].write(data)) return forwarded()
    // Un seul écouteur par flux, quel que soit le nombre de morceaux en attente.
    const waiting = this.unread[stream]
    waiting.push(forwarded)
    if (waiting.length > 1) return
    this[stream].once('drain', () => {
      for (const done of waiting.splice(0)) done()
    })
  }

  data(text: string): void {
    if (!this.done) this.stdout.write(text)
  }

  protected finish(): void {
    // Qui attendait d'écrire n'écrira plus : l'écriture se perd, comme sur un tube fermé.
    for (const entry of this.pending.splice(0)) entry.written?.()
    this.stdout.end()
    this.stderr.end()
  }
}

/** Un terminal dans l'environnement d'un hôte. */
class RelayedPty extends Relayed implements PtyProcess {
  private readonly listeners = new Set<(data: string) => void>()
  private pending: Array<string | { cols: number; rows: number }> = []

  onData(listener: (data: string) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  write(data: string): void {
    if (this.handle) this.handle.write(Buffer.from(data, 'utf8'))
    else if (!this.done) this.pending.push(data)
  }

  resize(cols: number, rows: number): void {
    if (this.handle) this.handle.resize(cols, rows)
    else if (!this.done) this.pending.push({ cols, rows })
  }

  protected flush(handle: HostProcessHandle): void {
    for (const entry of this.pending.splice(0)) {
      if (typeof entry === 'string') handle.write(Buffer.from(entry, 'utf8'))
      else handle.resize(entry.cols, entry.rows)
    }
  }

  output(_stream: 'stdout' | 'stderr', data: Buffer, forwarded: () => void): void {
    this.data(data.toString('utf8'))
    forwarded()
  }

  data(text: string): void {
    if (this.done) return
    for (const listener of this.listeners) listener(text)
  }

  protected finish(): void {
    this.pending = []
  }
}

function abortReason(signal: AbortSignal | undefined): Error {
  return signal?.reason instanceof Error ? signal.reason : new Error('Aborted.')
}

function text(stream: Readable): Promise<string> {
  const chunks: Buffer[] = []
  return new Promise((resolve) => {
    stream.on('data', (chunk: Buffer | string) => chunks.push(Buffer.from(chunk)))
    stream.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
  })
}

/** Un processus local qui doit réussir. */
function localExit(child: ReturnType<typeof spawnLocal>, what: string): Promise<void> {
  const stderr: Buffer[] = []
  child.stderr?.on('data', (data: Buffer) => stderr.push(data))
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code) => {
      if (code === 0) return resolve()
      const detail = Buffer.concat(stderr).toString('utf8').trim()
      reject(new Error(`${what} exited with ${code}${detail ? `: ${detail}` : ''}.`))
    })
  })
}

/** Un processus de l'environnement qui doit réussir. */
async function remoteSuccess(child: Process, what: string): Promise<void> {
  const [exit, stderr] = await Promise.all([child.exit, text(child.stderr)])
  // Une sortie perdue pendant une coupure porte une erreur, même si le `tar` a fini en 0.
  if (exit.error) throw exit.error
  if (exit.code === 0) return
  const detail = stderr.trim()
  throw new Error(`Could not ${what} (exit ${exit.code ?? exit.signal})${detail ? `: ${detail}` : ''}.`)
}
