import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { constants } from 'node:os'
import { PassThrough, Writable, type Readable } from 'node:stream'
import type { IPty } from 'node-pty'

/**
 * La fin d'un processus, telle que Solera la lit, d'où qu'il ait tourné.
 *
 * `code` est null quand il n'est pas sorti de lui-même : tué (`signal` dit par quoi), ou
 * jamais lancé (`error` dit pourquoi : CLI introuvable, `exec` du pod refusé).
 */
export interface ProcessExit {
  code: number | null
  signal: NodeJS.Signals | null
  error?: Error
}

/**
 * Un processus aux trois flux branchés, lancé par un fournisseur d'environnement : le
 * CLI d'un agent, une commande de connexion (D4).
 *
 * Le contrat de Solera, et non `ChildProcess` : un processus qui tourne dans un pod, ou
 * demain chez un hôte de runner distant, n'a ni pid local ni `EventEmitter` de Node à
 * imiter. Ce qu'on écrit sur `stdin` avant que le processus soit lancé attend qu'il le
 * soit.
 */
export interface Process {
  readonly stdin: Writable
  readonly stdout: Readable
  readonly stderr: Readable
  /** Son pid sur la machine de Solera ; absent quand il tourne ailleurs. */
  readonly pid?: number
  /** Se résout une fois, à sa fin ou à l'échec de son lancement ; ne rejette jamais. */
  readonly exit: Promise<ProcessExit>
  /**
   * Lui envoie `signal` (SIGTERM par défaut) : SIGKILL pour celui qui ignore SIGTERM,
   * SIGINT pour un Ctrl-C. Sans effet une fois fini. Un processus qui tourne hors de la
   * machine (le pod) n'a pas de signal à recevoir : son fournisseur l'arrête à sa façon,
   * SIGTERM puis SIGKILL, quel que soit `signal`.
   */
  kill(signal?: NodeJS.Signals): void
}

/**
 * Un processus dans un pseudo-terminal : un shell, une action de projet, une connexion
 * interactive. Sa sortie est du texte, déjà décodé.
 */
export interface PtyProcess {
  /** Son pid sur la machine de Solera ; absent quand il tourne ailleurs. */
  readonly pid?: number
  /** Rend de quoi se désabonner. */
  onData(listener: (data: string) => void): () => void
  write(data: string): void
  resize(cols: number, rows: number): void
  /** Se résout une fois, à sa fin ou à l'échec de son lancement ; ne rejette jamais. */
  readonly exit: Promise<ProcessExit>
  /** Comme `Process.kill`. */
  kill(signal?: NodeJS.Signals): void
}

/** Un processus de la machine de Solera, vu par le contrat. */
export function childProcess(child: ChildProcessWithoutNullStreams): Process {
  const exit = new Promise<ProcessExit>((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }))
    // Un processus qui n'a pas démarré n'a pas d'`exit` ; une erreur d'un processus lancé
    // (un abandon par `signal`) est suivie du sien.
    child.on('error', (error) => {
      if (child.pid === undefined) resolve({ code: null, signal: null, error })
    })
  })
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    pid: child.pid,
    exit,
    kill: (signal = 'SIGTERM') => {
      if (child.exitCode === null && child.signalCode === null) child.kill(signal)
    },
  }
}

/**
 * Un processus de la machine de Solera dont le lancement se prépare d'abord (un bac à
 * sable dont srt compose la commande) : ce qu'on écrit avant attend qu'il démarre, un
 * `kill` d'avant le tue dès qu'il démarre. Une préparation qui échoue est un processus
 * qui n'a pas démarré.
 */
export function deferredProcess(
  starting: Promise<ChildProcessWithoutNullStreams>,
  /** Comment le tuer : le groupe entier pour un processus détaché. */
  killChild: (child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals) => void = (child, signal) => child.kill(signal),
): Process {
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  let child: ChildProcessWithoutNullStreams | null = null
  let pending: Array<{ data?: Buffer; end?: true }> = []
  let killedWith: NodeJS.Signals | null = null
  let resolveExit!: (exit: ProcessExit) => void
  const exit = new Promise<ProcessExit>((resolve) => (resolveExit = resolve))
  const stdin = new Writable({
    write: (chunk: Buffer, _encoding, callback) => {
      if (child) child.stdin.write(chunk, callback)
      else (pending.push({ data: chunk }), callback())
    },
    final: (callback) => {
      if (child) child.stdin.end(callback)
      else (pending.push({ end: true }), callback())
    },
  })
  const fail = (error: Error) => {
    stdout.end()
    stderr.end()
    resolveExit({ code: null, signal: null, error })
  }
  starting.then(
    (started) => {
      child = started
      started.stdout.pipe(stdout)
      started.stderr.pipe(stderr)
      // Un CLI qui sort sans lire son entrée : l'écriture en attente échoue en EPIPE.
      started.stdin.on('error', () => {})
      void childProcess(started).exit.then(resolveExit)
      for (const entry of pending) {
        if (entry.data) started.stdin.write(entry.data)
        if (entry.end) started.stdin.end()
      }
      pending = []
      if (killedWith) killChild(started, killedWith)
    },
    (error: unknown) => fail(error instanceof Error ? error : new Error(String(error))),
  )
  return {
    stdin,
    stdout,
    stderr,
    get pid() {
      return child?.pid
    },
    exit,
    kill: (signal = 'SIGTERM') => {
      if (!child) {
        killedWith = signal
        return
      }
      if (child.exitCode === null && child.signalCode === null) killChild(child, signal)
    },
  }
}

/**
 * Un pseudo-terminal de node-pty, vu par le contrat ; `abort` le tue quand il s'abaisse
 * (le `signal` de sa demande).
 */
export function ptyProcess(pty: IPty, abort?: AbortSignal): PtyProcess {
  let done = false
  const kill = (signal?: NodeJS.Signals) => {
    if (done) return
    try {
      pty.kill(signal)
    } catch {
      // Mort entre-temps : c'est ce qu'on voulait.
    }
  }
  const onAbort = () => kill()
  if (abort?.aborted) queueMicrotask(onAbort)
  else abort?.addEventListener('abort', onAbort, { once: true })
  const exit = new Promise<ProcessExit>((resolve) => {
    pty.onExit(({ exitCode, signal }) => {
      done = true
      abort?.removeEventListener('abort', onAbort)
      // node-pty rend « 0 » pour un processus tué par un signal.
      resolve(signal ? { code: null, signal: signalName(signal) } : { code: exitCode, signal: null })
    })
  })
  return {
    pid: pty.pid,
    onData: (listener) => {
      const subscription = pty.onData(listener)
      return () => subscription.dispose()
    },
    write: (data) => pty.write(data),
    resize: (cols, rows) => pty.resize(cols, rows),
    exit,
    kill,
  }
}

/** Le nom d'un signal à partir de son numéro ; SIGTERM pour un numéro inconnu. */
export function signalName(signal: number): NodeJS.Signals {
  const entry = Object.entries(constants.signals).find(([, number]) => number === signal)
  return (entry?.[0] as NodeJS.Signals | undefined) ?? 'SIGTERM'
}

/** Le numéro d'un signal, pour le code de sortie qu'un shell afficherait (128 + n). */
export function signalNumber(signal: NodeJS.Signals): number {
  return constants.signals[signal] ?? constants.signals.SIGTERM
}

/**
 * Le code qu'un shell afficherait pour cette fin : 130 pour Ctrl-C, sans quoi une
 * commande arrêtée passerait pour réussie ; 1 pour un processus qui n'a pas démarré.
 */
export function shellExitCode(exit: ProcessExit): number {
  if (exit.code !== null) return exit.code
  return exit.signal ? 128 + signalNumber(exit.signal) : 1
}
