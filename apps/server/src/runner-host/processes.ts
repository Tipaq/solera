import { spawn as spawnChild, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { constants } from 'node:os'
import { StringDecoder } from 'node:string_decoder'
import { spawn as spawnPty, type IPty } from 'node-pty'
import { RUNNER_PROCESS_CHUNK_MAX, RUNNER_PROCESS_WINDOW, type RunnerHostMessage, type RunnerServerMessage } from '@solera/protocol'
import { signalName } from '../environments/process.js'
import { errorMessage } from '../text.js'

type ProcessMessage = Extract<RunnerServerMessage, { t: `process.${string}` }>
type ProcessReport = Extract<RunnerHostMessage, { t: 'process.output' | 'process.data' | 'process.exit' }>
type ProcessAck = Extract<RunnerHostMessage, { t: 'process.ack' }>

export interface HostProcessesOptions {
  /** Envoie au serveur ; faux si la connexion n'est pas ouverte. */
  send(message: ProcessReport | ProcessAck): boolean
  /** Le délai entre SIGTERM et SIGKILL au groupe  : 3 s. */
  killAfterMs?: number
  /** Ce qu'un processus garde de sa sortie pendant une coupure ; au-delà, elle est perdue. */
  bufferBytes?: number
  /** La fenêtre de la contre-pression : `RUNNER_PROCESS_WINDOW` par défaut. */
  windowBytes?: number
  /** Le registre des groupes sur disque, que l'hôte suivant balaie s'il meurt (`ledger.ts`). */
  ledger?: { record(pgid: number): void; forget(pgid: number): void }
  log?(line: string): void
}

interface HostedProcess {
  id: string
  pid: number | undefined
  child: ChildProcessWithoutNullStreams | null
  pty: IPty | null
  exited: boolean
  /** Ce qui attend une connexion : sa sortie, puis sa fin. */
  queue: ProcessReport[]
  queued: number
  /** Relâché par le serveur, ou tué faute de serveur : on n'en rend plus rien. */
  released: boolean
  /** Sa sortie a débordé la file pendant une coupure : la suite n'est plus gardée, sa fin le dit. */
  truncated: boolean
  /** L'entrée d'un pseudo-terminal arrive en morceaux d'octets, coupés n'importe où. */
  input: StringDecoder | null
  /** Sa sortie envoyée que le serveur n'a pas encore acquittée, avec la contre-pression. */
  unacked: number
  /** Sa sortie n'est plus lue tant que le serveur n'en a pas acquitté assez. */
  paused: boolean
  /** Sorti pendant la pause : ce qui reste dans ses flux attend la reprise, avant sa fin. */
  onResume: (() => void) | null
}

/** Le temps laissé aux flux d'un processus sorti pour se vider, quand un petit-enfant les tient. */
const DRAIN_MS = 250

/**
 * Les processus de l'environnement que l'hôte possède (protocole v2, #637) : terminaux,
 * services, actions, sondes, lancés à la demande du serveur. Chacun est en tête de son
 * groupe, et c'est le groupe que l'hôte tue : SIGHUP et SIGTERM, puis SIGKILL s'il vit
 * encore. Ce qu'un script faisait autrefois par un fichier pid (#654), l'hôte le fait parce qu'il est
 * leur parent.
 *
 * Pendant une coupure, leur sortie et leur fin attendent dans une file bornée, rendue au
 * retour du serveur.
 */
export class HostProcesses {
  private readonly processes = new Map<string, HostedProcess>()
  /**
   * Les groupes dont le chef est sorti et qui ont encore des membres : les démons qu'une
   * commande laisse derrière elle. Tués avec le reste quand l'hôte lâche tout.
   */
  private readonly lingering = new Set<number>()
  private connected = false
  /** Le serveur a annoncé `RUNNER_FEATURES.flow` : il acquitte la sortie, et attend les acquittements de l'entrée. */
  private flow = false

  constructor(private readonly options: HostProcessesOptions) {}

  /** Ceux que le serveur peut encore réclamer, pour le `hello`. */
  ids(): string[] {
    return [...this.processes.values()].filter((p) => !p.released).map((p) => p.id)
  }

  get size(): number {
    return this.processes.size
  }

  /**
   * Le serveur est là : ce qui attendait part, dans l'ordre. Les acquittements partis vers
   * la connexion précédente sont perdus : les fenêtres repartent de zéro.
   */
  online(flow = false): void {
    this.connected = true
    this.flow = flow
    for (const hosted of [...this.processes.values()]) {
      hosted.unacked = 0
      this.resume(hosted)
      const queue = hosted.queue.splice(0)
      hosted.queued = 0
      for (const report of queue) this.report(hosted, report)
    }
  }

  offline(): void {
    this.connected = false
  }

  /** Un message du serveur. Synchrone : l'ordre des messages est celui des gestes. */
  receive(message: ProcessMessage): void {
    switch (message.t) {
      case 'process.spawn':
        return this.spawn(message)
      case 'process.stdin': {
        const hosted = this.live(message.id)
        if (!hosted) return
        const data = Buffer.from(message.data, 'base64')
        if (hosted.pty) {
          const text = (hosted.input ??= new StringDecoder('utf8')).write(data)
          if (text) hosted.pty.write(text)
          this.ackInput(hosted, data.length)
        }
        // Acquittée quand le processus l'a prise : le serveur fait attendre qui écrit au-delà de la fenêtre.
        else hosted.child?.stdin.write(data, () => this.ackInput(hosted, data.length))
        return
      }
      case 'process.ack': {
        const hosted = this.processes.get(message.id)
        if (!hosted) return
        hosted.unacked = Math.max(0, hosted.unacked - message.bytes)
        if (hosted.unacked < this.window) this.resume(hosted)
        return
      }
      case 'process.end':
        this.live(message.id)?.child?.stdin.end()
        return
      case 'process.resize': {
        const pty = this.live(message.id)?.pty
        try {
          pty?.resize(message.cols, message.rows)
        } catch {
          // Sorti entre-temps.
        }
        return
      }
      case 'process.kill':
        return this.kill(message.id, message.signal as NodeJS.Signals)
      case 'process.release':
        for (const id of message.ids) this.release(id)
        return
    }
  }

  /** Tue tout ce que l'hôte porte, sans plus en rien rendre : serveur perdu, ou arrêt. */
  releaseAll(): void {
    for (const id of [...this.processes.keys()]) this.release(id)
    for (const pgid of [...this.lingering]) this.terminateGroup(pgid)
  }

  private release(id: string): void {
    const hosted = this.processes.get(id)
    if (!hosted) return
    hosted.released = true
    hosted.queue = []
    hosted.queued = 0
    this.kill(id, 'SIGTERM')
    if (hosted.exited) this.processes.delete(id)
  }

  private live(id: string): HostedProcess | null {
    const hosted = this.processes.get(id)
    return hosted && !hosted.exited ? hosted : null
  }

  private spawn(message: Extract<ProcessMessage, { t: 'process.spawn' }>): void {
    if (this.processes.has(message.id)) {
      this.options.log?.(`processus ${message.id} déjà lancé, demande ignorée`)
      return
    }
    const hosted: HostedProcess = {
      id: message.id,
      pid: undefined,
      child: null,
      pty: null,
      exited: false,
      queue: [],
      queued: 0,
      released: false,
      truncated: false,
      input: null,
      unacked: 0,
      paused: false,
      onResume: null,
    }
    this.processes.set(message.id, hosted)
    const env = { ...process.env, ...message.env }
    try {
      if (message.pty) {
        const pty = spawnPty(message.command, message.args, {
          name: message.pty.name,
          cols: message.pty.cols,
          rows: message.pty.rows,
          cwd: message.cwd,
          env: env as Record<string, string>,
        })
        hosted.pty = pty
        hosted.pid = pty.pid
        this.lingering.delete(pty.pid)
        this.options.ledger?.record(pty.pid)
        pty.onData((data) => {
          for (const chunk of chunks(data)) this.report(hosted, { t: 'process.data', id: hosted.id, data: chunk })
        })
        pty.onExit(({ exitCode, signal }) => {
          // node-pty rend « 0 » pour un processus tué par un signal.
          this.exit(hosted, signal ? { code: null, signal: signalName(signal) } : { code: exitCode, signal: null })
        })
        return
      }
      // En tête de son groupe : c'est lui qu'on tue, enfants compris.
      const child = spawnChild(message.command, message.args, { cwd: message.cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
      hosted.child = child
      hosted.pid = child.pid
      if (child.pid !== undefined) {
        this.lingering.delete(child.pid)
        this.options.ledger?.record(child.pid)
      }
      // Un processus qui sort sans lire son entrée : l'écriture en attente échoue en EPIPE.
      child.stdin.on('error', () => undefined)
      for (const stream of ['stdout', 'stderr'] as const) {
        child[stream].on('data', (data: Buffer) => {
          for (let at = 0; at < data.length; at += CHUNK_BYTES) {
            this.report(hosted, { t: 'process.output', id: hosted.id, stream, data: data.subarray(at, at + CHUNK_BYTES).toString('base64') })
          }
        })
      }
      child.on('error', (err) => {
        // Un processus qui n'a pas démarré n'a pas d'`exit`.
        if (child.pid === undefined) this.exit(hosted, { code: null, signal: null, error: errorMessage(err) })
      })
      child.once('exit', (code, signal) => {
        // Sa sortie d'abord : les flux se ferment juste après, sauf si un petit-enfant détaché
        // les tient encore.
        const drained = new Promise<void>((resolve) => {
          let timer: NodeJS.Timeout | undefined
          child.once('close', () => {
            clearTimeout(timer)
            resolve()
          })
          // En pause, ses flux ne se vident qu'à la reprise : le délai part de là.
          const wait = () => (timer = setTimeout(resolve, DRAIN_MS))
          if (hosted.paused) hosted.onResume = wait
          else wait()
        })
        void drained.then(() => this.exit(hosted, { code, signal }))
      })
    } catch (err) {
      this.exit(hosted, { code: null, signal: null, error: errorMessage(err) })
    }
  }

  /**
   * Un signal au groupe. SIGTERM et SIGHUP : les deux d'abord (un shell interactif ignore
   * SIGTERM), puis SIGKILL au groupe s'il vit encore après le délai, même si son chef est
   * déjà sorti : une action `pnpm dev` laisse des enfants qui tiennent un port.
   */
  private kill(id: string, signal: NodeJS.Signals): void {
    const hosted = this.processes.get(id)
    if (!hosted || hosted.pid === undefined) return
    const pid = hosted.pid
    if (!(signal in constants.signals)) {
      this.options.log?.(`signal inconnu ${signal}, SIGTERM à la place`)
      signal = 'SIGTERM'
    }
    // Chef sorti : seul son groupe, s'il en reste, et jamais son pid, qui a pu être repris.
    // Seulement s'il est encore en attente : sinon son numéro a pu être repris.
    if (hosted.exited) {
      if (!this.lingering.has(pid)) return
      if (signal === 'SIGTERM' || signal === 'SIGHUP') this.terminateGroup(pid)
      else signalGroupOnly(pid, signal)
      return
    }
    if (signal !== 'SIGTERM' && signal !== 'SIGHUP') {
      signalGroup(pid, signal)
      return
    }
    signalGroup(pid, 'SIGHUP')
    signalGroup(pid, 'SIGTERM')
    const timer = setTimeout(() => signalGroupOnly(pid, 'SIGKILL'), this.options.killAfterMs ?? 3_000)
    timer.unref()
  }

  /** HUP et TERM au groupe d'un chef sorti, KILL après le délai ; il n'est plus en attente. */
  private terminateGroup(pgid: number): void {
    this.lingering.delete(pgid)
    if (!signalGroupOnly(pgid, 'SIGHUP')) return
    signalGroupOnly(pgid, 'SIGTERM')
    const timer = setTimeout(() => signalGroupOnly(pgid, 'SIGKILL'), this.options.killAfterMs ?? 3_000)
    timer.unref()
  }

  /** Le chef d'un groupe est sorti : ce qui en reste attend d'être tué avec le reste. */
  private linger(hosted: HostedProcess): void {
    // Les groupes vidés depuis sortent de la liste : leur numéro peut resservir.
    for (const pgid of this.lingering) {
      if (signalGroupOnly(pgid, 0)) continue
      this.lingering.delete(pgid)
      this.options.ledger?.forget(pgid)
    }
    if (hosted.pid === undefined) return
    if (signalGroupOnly(hosted.pid, 0)) this.lingering.add(hosted.pid)
    else this.options.ledger?.forget(hosted.pid)
  }

  private exit(hosted: HostedProcess, exit: { code: number | null; signal: NodeJS.Signals | null; error?: string }): void {
    if (hosted.exited) return
    hosted.exited = true
    this.linger(hosted)
    if (hosted.released) {
      this.processes.delete(hosted.id)
      return
    }
    const error = exit.error ?? (hosted.truncated ? 'Output lost: the runner host was cut from the server and its buffer overflowed.' : undefined)
    this.report(hosted, {
      t: 'process.exit',
      id: hosted.id,
      code: exit.code,
      signal: exit.signal,
      ...(error ? { error: error.slice(0, 4096) } : {}),
    })
  }

  private get window(): number {
    return this.options.windowBytes ?? RUNNER_PROCESS_WINDOW
  }

  /** Dit au serveur que le processus a pris ces octets de son entrée. */
  private ackInput(hosted: HostedProcess, bytes: number): void {
    if (!this.flow || !this.connected || hosted.released || bytes === 0) return
    this.options.send({ t: 'process.ack', id: hosted.id, bytes })
  }

  /** Sa sortie part : au-delà de la fenêtre, elle n'est plus lue jusqu'aux acquittements. */
  private sent(hosted: HostedProcess, report: ProcessReport): void {
    if (!this.flow || hosted.exited) return
    if (report.t === 'process.output') hosted.unacked += Buffer.byteLength(report.data, 'base64')
    else if (report.t === 'process.data') hosted.unacked += report.data.length
    if (hosted.unacked < this.window) return
    // À chaque morceau, pas seulement au premier : Node relance la lecture des flux d'un
    // processus qui sort (`flushStdio`), et un petit-enfant peut les tenir encore.
    hosted.paused = true
    hosted.child?.stdout.pause()
    hosted.child?.stderr.pause()
    hosted.pty?.pause()
  }

  private resume(hosted: HostedProcess): void {
    if (!hosted.paused) return
    hosted.paused = false
    hosted.child?.stdout.resume()
    hosted.child?.stderr.resume()
    hosted.pty?.resume()
    const onResume = hosted.onResume
    hosted.onResume = null
    onResume?.()
  }

  /** Au serveur s'il est là, sinon dans la file du processus, bornée hors sa fin. */
  private report(hosted: HostedProcess, report: ProcessReport): void {
    if (hosted.released) return
    if (this.connected && hosted.queue.length === 0 && this.options.send(report)) {
      if (report.t === 'process.exit') this.processes.delete(hosted.id)
      else this.sent(hosted, report)
      return
    }
    if (report.t !== 'process.exit') {
      // Une sortie à trous serait pire qu'une sortie coupée : au premier débordement, plus
      // rien n'est gardé, et sa fin dira qu'elle est incomplète.
      if (hosted.truncated) return
      const size = report.data.length
      if (hosted.queued + size > (this.options.bufferBytes ?? 1_048_576)) {
        hosted.truncated = true
        return
      }
      hosted.queued += size
    }
    hosted.queue.push(report)
  }
}

/** Un morceau de flux brut qui tient, encodé en base64, sous la borne du protocole. */
const CHUNK_BYTES = Math.floor((RUNNER_PROCESS_CHUNK_MAX / 4) * 3) - 4

/** La sortie d'un pseudo-terminal, découpée sous la borne du protocole. */
function chunks(text: string): string[] {
  if (text.length <= RUNNER_PROCESS_CHUNK_MAX / 4) return [text]
  const parts: string[] = []
  const size = RUNNER_PROCESS_CHUNK_MAX / 4
  for (let at = 0; at < text.length; at += size) parts.push(text.slice(at, at + size))
  return parts
}

/** Un signal au seul groupe `pgid` ; faux s'il n'a plus de membre. Le signal 0 ne fait que tester. */
function signalGroupOnly(pgid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pgid, signal)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal)
  } catch {
    try {
      process.kill(pid, signal)
    } catch {
      // Déjà parti.
    }
  }
}
