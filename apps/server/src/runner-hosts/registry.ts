import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import type { FastifyInstance } from 'fastify'
import type { WebSocket } from 'ws'
import { eq } from 'drizzle-orm'
import { runnerHostConversations, runnerHosts, writeTransaction, type Db } from '@solera/db'
import {
  RUNNER_CLOSE,
  RUNNER_CONNECT_PATH,
  RUNNER_FEATURES,
  RUNNER_PROCESS_PROTOCOL,
  RUNNER_PROCESS_WINDOW,
  RUNNER_PROTOCOL_MIN,
  RUNNER_PROTOCOL_VERSION,
  RUNNER_TOKEN_PREFIX,
  runnerHostMessageSchema,
  type RunnerCall,
  type RunnerEvent,
  type RunnerHostMessage,
  type RunnerServerMessage,
} from '@solera/protocol'
import type { RunnerContext } from '../agents/types.js'
import type { ProcessExit } from '../environments/process.js'
import { HttpError } from '../http/errors.js'
import { errorMessage } from '../text.js'
import type { RunnerHostBoot, RunnerHostLauncher } from './launcher.js'
import { LogIntake, type RelayedLogSink } from './log-intake.js'
import { RemoteRunner, type RunnerHostChannel } from './remote-runner.js'

export interface RunnerHostsOptions {
  db: Db
  /** Le journal, vidé de ses fragments en tampon avant d'acquitter : voir `commit`. */
  journal: { flush(conversationId?: string): void }
  /**
   * L'adresse de connexion telle que l'hôte `key` la joint, `ws://…/api/v1/runners/connect` :
   * le port principal pour l'hôte de la machine, le port des hôtes pour un pod (#416),
   * celui où un conteneur joint le MCP pour un conteneur (#653).
   */
  connectUrl: (key: string) => string
  /** Lance l'hôte d'une clé, sauf celles que `external` désigne. */
  launch: RunnerHostLauncher
  /**
   * Les hôtes que le serveur ne lance pas : leur environnement les fait tourner, avec le
   * boot que `provision` a rendu (l'hôte d'un pod, sous la commande de son conteneur,
   * #652). Le registre ne fait que les attendre, et ne change jamais leur jeton.
   */
  external?: (key: string) => boolean
  /**
   * Vrai si l'hôte `key` lancé hors de cette machine (un conteneur, #653) vit encore : un
   * serveur redémarré l'attend plutôt que d'en lancer un autre. Absent : jamais.
   */
  alive?: (key: string) => Promise<boolean>
  spoolDir: string
  orphanMs: number
  /** Le temps laissé à un hôte lancé pour se connecter. */
  connectTimeoutMs?: number
  /** Le temps laissé à un hôte coupé pour revenir, avant de tenir ses runners pour morts. */
  lostAfterMs?: number
  /** Le délai pendant lequel les événements reçus s'accumulent avant d'être écrits ensemble. */
  commitDelayMs?: number
  log?: (line: string) => void
  /** Où réécrire les lignes de log que les hôtes relaient : le journal du serveur par défaut. */
  relayedLog?: RelayedLogSink
}

/** Un appel en vol vers l'hôte. */
interface Pending {
  resolve(value: unknown): void
  reject(err: Error): void
}

/** La connexion d'un hôte, le temps qu'elle dure. */
class HostLink {
  private readonly pending = new Map<number, Pending>()
  private nextId = 1

  constructor(readonly socket: WebSocket) {}

  send(message: RunnerServerMessage): void {
    if (this.socket.readyState === this.socket.OPEN) this.socket.send(JSON.stringify(message))
  }

  call(conversationId: string, call: RunnerCall): Promise<unknown> {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.send({ t: 'call', id, conversationId, call })
    })
  }

  settle(message: Extract<RunnerHostMessage, { t: 'result' }>): void {
    const pending = this.pending.get(message.id)
    if (!pending) return
    this.pending.delete(message.id)
    if (!message.error) {
      pending.resolve(message.value ?? null)
      return
    }
    const { error } = message
    pending.reject(
      error.code
        ? new HttpError(error.statusCode ?? 500, error.code, error.message, error.params)
        : new Error(error.message),
    )
  }

  /** La connexion est perdue : les appels en vol n'auront pas de réponse. */
  fail(): void {
    for (const pending of this.pending.values()) pending.reject(hostLost())
    this.pending.clear()
  }
}

function hostLost(): HttpError {
  return new HttpError(503, 'runner_host_lost', 'The runner host of this session disconnected.')
}

/** Un processus à lancer dans l'environnement d'un hôte (#637). */
export interface HostProcessSpec {
  command: string
  args: string[]
  /** Chemin vu de l'environnement. */
  cwd?: string
  /** Ajouté à l'environnement de l'hôte. */
  env?: Record<string, string>
  pty?: { name: string; cols: number; rows: number }
}

/** Ce qu'un processus d'un hôte rend, dans l'ordre : sa sortie, puis sa fin, une fois. */
export interface HostProcessSink {
  /**
   * `forwarded` : à appeler quand ces octets ont été lus plus loin ; c'est ce qui laisse
   * l'hôte lire la suite (`RUNNER_FEATURES.flow`).
   */
  output(stream: 'stdout' | 'stderr', data: Buffer, forwarded: () => void): void
  /** La sortie d'un pseudo-terminal, déjà décodée. */
  data(text: string): void
  exit(exit: ProcessExit): void
}

/** De quoi agir sur un processus lancé dans un hôte. */
export interface HostProcessHandle {
  /**
   * Perdu pendant une coupure : un terminal perd la frappe, pas sa session. `written` est
   * appelé quand l'écrivain peut envoyer la suite : tout de suite tant que l'hôte n'a pas
   * plus de `RUNNER_PROCESS_WINDOW` octets non acquittés de cette entrée, sinon quand il
   * en acquitte, ou à la fin du processus.
   */
  write(data: Buffer, written?: () => void): void
  end(): void
  resize(cols: number, rows: number): void
  /** Pendant une coupure, le processus est tenu pour fini : l'hôte le tuera à son retour. */
  kill(signal: NodeJS.Signals): void
}

/** Les processus d'un hôte, à la manière d'un fournisseur d'environnement. */
export interface HostProcessRelay {
  /** Lance l'hôte s'il n'est pas connecté ; rejette s'il ne l'est pas à temps ou s'il est trop ancien. */
  spawn(spec: HostProcessSpec, sink: HostProcessSink): Promise<HostProcessHandle>
}

/** Un événement reçu, en attente d'être écrit avec les suivants. */
interface Inbound {
  seq: number
  conversationId: string
  event: RunnerEvent
}

/** Un hôte de runner tel que les métriques le voient. */
export interface RunnerHostSnapshot {
  key: string
  connected: boolean
  /** Conversations qui lui sont confiées. */
  conversations: number
  /** Événements reçus de lui et pas encore écrits au journal : le retard de son journal. */
  inbox: number
}

/** Un hôte de runner connu du serveur : son jeton, sa connexion, ce qui est au journal. */
interface HostRecord {
  key: string
  tokenHash: string
  link: HostLink | null
  /** La dernière séquence de l'hôte écrite au journal, gardée aussi en base. */
  ackedSeq: number
  /** Les événements reçus et pas encore écrits. */
  inbox: Inbound[]
  commitTimer: NodeJS.Timeout | null
  /** Conversations confiées à l'hôte, gardées aussi en base. */
  conversations: Set<string>
  /**
   * Conversations arrêtées : un événement tardif de leur runner, écrit pendant son
   * arrêt, est acquitté et ignoré plutôt que pris pour une intrusion.
   */
  released: Set<string>
  /** Court entre la perte de la connexion et le retour de l'hôte. */
  lostTimer: NodeJS.Timeout | null
  /** Ceux qui attendent qu'il se connecte. */
  waiters: Array<() => void>
  /** Ses lignes de log relayées, créées à sa première connexion. */
  logs: LogIntake | null
  /** La version de protocole de son `hello` : l'API de processus demande la 2. */
  protocol: number
  /** Ses processus qui ne sont pas des runners, par identifiant (#637). */
  processes: Map<string, HostProcessSink>
  /** Il a annoncé `RUNNER_FEATURES.flow` dans son `hello` : il acquitte l'entrée de ses processus. */
  flow: boolean
  /** Ce que l'entrée de chacun de ses processus attend de lui, avec `flow`. */
  inputs: Map<string, InputWindow>
  /**
   * Ceux dont un `kill` qui termine (TERM, HUP, KILL) est parti sans réponse encore : sur
   * une connexion à moitié morte, il a pu se perdre. Au `hello` suivant, l'hôte qui les
   * annonce encore les relâche. Un autre signal (INT, USR1) n'y entre pas : le processus
   * peut lui survivre, et il serait tué à tort.
   */
  killing: Map<string, NodeJS.Signals>
}

/**
 * Les hôtes de runner du serveur (ADR 0006) : il les lance, les authentifie à leur
 * connexion, leur confie des conversations et rejoue ce qu'ils envoient.
 *
 * Un hôte par clé : `machine` pour les sessions non confinées de la machine du serveur
 * (#414), `pod:<nom>` pour celui d'un pod (#652), que le pod lance lui-même
 * (`external`), et ceux des conteneurs (#653).
 */
export class RunnerHosts {
  private readonly hosts = new Map<string, HostRecord>()
  private readonly remotes = new Map<string, { runner: RemoteRunner; host: HostRecord }>()

  private closed = false
  /** Le temps laissé à un hôte coupé pour revenir (`lostAfterMs`). */
  private readonly lostAfterMs: number

  constructor(private readonly options: RunnerHostsOptions) {
    this.lostAfterMs = options.lostAfterMs ?? 30_000
  }

  /**
   * Posé par le gestionnaire de sessions : reprend une conversation qu'un hôte revenu
   * porte encore, en construisant son runner avec `build` (#640). `hostKey` : la clé de
   * cet hôte, que l'environnement d'une session confinée reprend (#732). Faux : l'hôte
   * l'arrêtera.
   */
  reclaim:
    | ((conversationId: string, build: (ctx: RunnerContext, steersImagesByPath: boolean) => RemoteRunner, hostKey: string) => boolean)
    | null =
    null

  /** Les conversations confiées à un hôte, d'après la base : ce qu'un serveur redémarré attend. */
  assigned(): string[] {
    return this.options.db
      .select({ conversationId: runnerHostConversations.conversationId })
      .from(runnerHostConversations)
      .all()
      .map((row) => row.conversationId)
  }

  /** Ce que les métriques lisent de chaque hôte connu (#419). */
  snapshot(): RunnerHostSnapshot[] {
    return [...this.hosts.values()].map((host) => ({
      key: host.key,
      connected: host.link !== null,
      conversations: host.conversations.size,
      inbox: host.inbox.length,
    }))
  }

  /** Une conversation qu'aucun hôte n'a réclamée à temps. */
  forgetAssignment(conversationId: string): void {
    this.options.db.delete(runnerHostConversations).where(eq(runnerHostConversations.conversationId, conversationId)).run()
  }

  /**
   * À l'arrêt du serveur : écrit ce qui a été reçu, puis ne touche plus à rien. Les
   * hôtes, eux, continuent : ils reviendront vers le serveur suivant.
   */
  close(): void {
    for (const host of this.hosts.values()) {
      this.commit(host)
      if (host.lostTimer) clearTimeout(host.lostTimer)
      host.lostTimer = null
    }
    this.closed = true
  }

  /**
   * Arrête pour de bon les hôtes de cette machine, le geste explicite que l'ADR 0006
   * laisse à l'app de bureau (D14) : SIGTERM au groupe de chaque hôte, qui arrête ses
   * runners et leurs CLI, puis SIGKILL à ce qui reste après `graceMs`. Le registre se
   * ferme d'abord, pour qu'aucun hôte ne revienne entre-temps.
   *
   * Rend les pid dont le groupe vit encore : vide quand il ne reste rien.
   */
  async terminateAll(graceMs = 5_000): Promise<number[]> {
    this.close()
    const rows = this.options.db.select().from(runnerHosts).all()
    let pids = rows.flatMap((row) => (row.pid !== null && groupAlive(row.pid) && isRunnerHost(row.pid) ? [row.pid] : []))
    for (const pid of pids) signalGroup(pid, 'SIGTERM')
    pids = await waitForGroups(pids, graceMs)
    for (const pid of pids) signalGroup(pid, 'SIGKILL')
    pids = await waitForGroups(pids, 1_000)
    // Les hôtes partis n'ont plus rien à reprendre : le serveur suivant en lancera un neuf.
    writeTransaction(this.options.db, (tx) => {
      for (const row of rows) {
        if (row.pid !== null && pids.includes(row.pid)) continue
        tx.delete(runnerHostConversations).where(eq(runnerHostConversations.hostKey, row.key)).run()
        tx.delete(runnerHosts).where(eq(runnerHosts.key, row.key)).run()
      }
    })
    return pids
  }

  /**
   * Un runner qui tournera dans l'hôte `key`, lancé s'il n'est pas déjà connecté. Le
   * runner n'est pas démarré : c'est `start` qui le fait, comme pour les autres.
   */
  async createRunner(key: string, ctx: RunnerContext, steersImagesByPath: boolean): Promise<RemoteRunner> {
    const host = await this.connectedHost(key)
    const runner = new RemoteRunner(ctx, this.channel(host), steersImagesByPath)
    this.adopt(host, runner)
    return runner
  }

  /** Les processus de l'hôte `key`, pour un fournisseur d'environnement relayé (#637). */
  processRelay(key: string): HostProcessRelay {
    return { spawn: (spec, sink) => this.spawnProcess(key, spec, sink) }
  }

  /**
   * Lance un processus dans l'hôte `key`. Sa sortie et sa fin arrivent par `sink` ; une
   * coupure ne l'interrompt pas tant que l'hôte revient dans `lostAfterMs`.
   */
  async spawnProcess(key: string, spec: HostProcessSpec, sink: HostProcessSink): Promise<HostProcessHandle> {
    const host = await this.connectedHost(key)
    if (host.protocol < RUNNER_PROCESS_PROTOCOL) {
      throw new HttpError(409, 'runner_host_outdated', 'The runner host of this environment is too old to run processes.')
    }
    const id = randomUUID()
    const input: InputWindow = { unacked: 0, waiting: [] }
    host.inputs.set(id, input)
    const entry: HostProcessSink = {
      output: (stream, data, forwarded) => sink.output(stream, data, forwarded),
      data: (text) => sink.data(text),
      exit: (exit) => {
        // Fini : qui attendait d'écrire n'a plus rien à attendre.
        if (host.inputs.get(id) === input) host.inputs.delete(id)
        releaseInput(input)
        sink.exit(exit)
      },
    }
    host.processes.set(id, entry)
    const send = (message: RunnerServerMessage) => {
      if (host.processes.has(id)) host.link?.send(message)
    }
    host.link?.send({ t: 'process.spawn', id, ...spec })
    return {
      write: (data, written) => {
        for (let at = 0; at < data.length; at += PROCESS_CHUNK_BYTES) {
          send({ t: 'process.stdin', id, data: data.subarray(at, at + PROCESS_CHUNK_BYTES).toString('base64') })
        }
        if (!written) return
        // Perdu pendant une coupure, comme l'écriture : rien à attendre.
        if (!host.flow || !host.link || !host.processes.has(id)) return written()
        input.unacked += data.length
        if (input.unacked < RUNNER_PROCESS_WINDOW) written()
        else input.waiting.push(written)
      },
      end: () => send({ t: 'process.end', id }),
      resize: (cols, rows) => send({ t: 'process.resize', id, cols, rows }),
      kill: (signal) => {
        if (!host.processes.has(id)) return
        if (host.link) {
          if (TERMINATING.has(signal)) host.killing.set(id, signal)
          host.link.send({ t: 'process.kill', id, signal })
          return
        }
        // Coupé : l'hôte ne l'entendrait pas. Fini pour le serveur ; à son retour, l'hôte
        // l'annonce, et il est relâché.
        host.processes.delete(id)
        entry.exit({ code: null, signal })
      },
    }
  }

  /**
   * Prépare le boot d'un hôte que son environnement lance lui-même (`external`), un pod
   * par exemple : son jeton est créé ici, ou repris (`token`) d'un pod qui tourne déjà,
   * dont le Secret le garde. Un jeton neuf remplace l'hôte précédent de la clé, avec les
   * conversations qu'on lui avait confiées ; un jeton repris garde ce qui est au journal.
   *
   * Le boot rendu n'a ni `bundledPty` ni dossier de spool propre à l'environnement : à
   * l'appelant de les poser.
   */
  provision(key: string, token?: string): RunnerHostBoot {
    const secret = token ?? `${RUNNER_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`
    const tokenHash = hashToken(secret)
    const known = this.hosts.get(key)
    if (known?.tokenHash !== tokenHash) {
      if (known) this.retire(key)
      const db = this.options.db
      const row = db.select().from(runnerHosts).where(eq(runnerHosts.key, key)).get()
      const kept = row?.tokenHash === tokenHash
      if (!kept) {
        writeTransaction(db, (tx) => {
          tx.delete(runnerHosts).where(eq(runnerHosts.key, key)).run()
          tx.insert(runnerHosts).values({ key, tokenHash, ackedSeq: 0, createdAt: Date.now() }).run()
        })
      }
      this.hosts.set(key, this.record(key, tokenHash, kept ? row.ackedSeq : 0))
    }
    return {
      url: this.options.connectUrl(key),
      token: secret,
      spoolDir: this.options.spoolDir,
      orphanMs: this.options.orphanMs,
      processGraceMs: this.lostAfterMs,
    }
  }

  /**
   * L'environnement d'un hôte a disparu (un pod supprimé) : ses processus et ses runners
   * finissent tout de suite, sans attendre le délai de `lostAfterMs`, et son jeton ne vaut
   * plus rien.
   */
  retire(key: string): void {
    const host = this.hosts.get(key)
    if (host) {
      const link = host.link
      host.link = null
      if (link) {
        this.commit(host)
        link.fail()
        link.socket.close(RUNNER_CLOSE.replaced, 'environment removed')
      }
      if (host.lostTimer) clearTimeout(host.lostTimer)
      host.lostTimer = null
      this.lose(host)
    }
    this.options.db.delete(runnerHosts).where(eq(runnerHosts.key, key)).run()
  }

  /** Le pid de l'hôte `key` lancé sur cette machine, d'après la base. */
  pid(key: string): number | null {
    return this.options.db.select({ pid: runnerHosts.pid }).from(runnerHosts).where(eq(runnerHosts.key, key)).get()?.pid ?? null
  }

  /**
   * Arrête l'hôte `key` lancé sur cette machine : `retire` coupe sa connexion, ce qui le
   * fait sortir de lui-même ; s'il vit encore après `graceMs`, son groupe reçoit SIGTERM,
   * puis SIGKILL. L'hôte dédié d'une session confinée (#732), à la fin de la session.
   */
  async dismiss(key: string, graceMs = 3_000): Promise<void> {
    const pid = this.pid(key)
    this.retire(key)
    this.hosts.delete(key)
    if (pid === null || !groupAlive(pid) || !isRunnerHost(pid)) return
    let left = await waitForGroups([pid], graceMs)
    for (const living of left) signalGroup(living, 'SIGTERM')
    left = await waitForGroups(left, graceMs)
    for (const living of left) signalGroup(living, 'SIGKILL')
  }

  /** L'hôte externe d'une clé, d'après la base : un serveur redémarré ne l'a pas en mémoire. */
  private provisioned(key: string): HostRecord {
    const row = this.options.db.select().from(runnerHosts).where(eq(runnerHosts.key, key)).get()
    if (!row) {
      throw new HttpError(503, 'runner_host_unavailable', 'The runner host of this environment has not been set up: restart the environment.')
    }
    const host = this.record(row.key, row.tokenHash, row.ackedSeq)
    this.hosts.set(key, host)
    return host
  }

  /** Ce par quoi un runner joint son hôte : la connexion du moment, relue à chaque appel. */
  private channel(host: HostRecord): RunnerHostChannel {
    return {
      call: (conversationId, call) => {
        if (!host.link) return Promise.reject(hostLost())
        return host.link.call(conversationId, call).finally(() => {
          if (call.method === 'stop') this.forget(conversationId)
        })
      },
    }
  }

  private adopt(host: HostRecord, runner: RemoteRunner): void {
    const conversationId = runner.conversationId
    host.conversations.add(conversationId)
    host.released.delete(conversationId)
    this.remotes.set(conversationId, { runner, host })
    this.options.db
      .insert(runnerHostConversations)
      .values({ conversationId, hostKey: host.key })
      .onConflictDoUpdate({ target: runnerHostConversations.conversationId, set: { hostKey: host.key } })
      .run()
  }

  private forget(conversationId: string): void {
    const remote = this.remotes.get(conversationId)
    if (!remote) return
    this.remotes.delete(conversationId)
    remote.host.conversations.delete(conversationId)
    remote.host.released.add(conversationId)
    this.options.db.delete(runnerHostConversations).where(eq(runnerHostConversations.conversationId, conversationId)).run()
  }

  private async connectedHost(key: string): Promise<HostRecord> {
    const known = this.hosts.get(key)
    if (known?.link) return known
    if (this.options.external?.(key)) return this.waitFor(known ?? this.provisioned(key))
    // Un hôte coupé qui porte des runners a le temps de revenir ; un hôte lancé qui ne
    // s'est jamais connecté, et que personne n'attend plus, est relancé.
    if (known && (known.conversations.size > 0 || known.waiters.length > 0)) return this.waitFor(known)
    // Juste après un redémarrage, l'hôte du serveur précédent n'est peut-être pas encore
    // revenu. En lancer un autre remplacerait son jeton : refusé à son retour, il
    // arrêterait les runners qu'il a gardés. On l'attend d'abord, s'il vit encore.
    const row = known ? undefined : this.options.db.select().from(runnerHosts).where(eq(runnerHosts.key, key)).get()
    const living = row !== undefined && (row.pid !== null ? alive(row.pid) : ((await this.options.alive?.(key)) ?? false))
    // Pendant la sonde d'un hôte hors machine, un autre appel a pu le retrouver ou en lancer un.
    if (!known && this.hosts.has(key)) return this.connectedHost(key)
    if (row && living) {
      const previous = this.record(row.key, row.tokenHash, row.ackedSeq)
      this.hosts.set(key, previous)
      try {
        return await this.waitFor(previous)
      } catch {
        this.options.log?.(`hôte de runner ${key} (pid ${row.pid ?? 'hors machine'}) jamais revenu, un autre est lancé`)
      }
    }
    return this.waitFor(this.launch(key))
  }

  private async waitFor(host: HostRecord): Promise<HostRecord> {
    if (host.link) return host
    const timeoutMs = this.options.connectTimeoutMs ?? 15_000
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        host.waiters = host.waiters.filter((waiter) => waiter !== done)
        reject(
          new HttpError(503, 'runner_host_unavailable', 'The runner host did not connect within {seconds} s.', {
            seconds: Math.round(timeoutMs / 1000),
          }),
        )
      }, timeoutMs)
      const done = () => {
        clearTimeout(timer)
        resolve()
      }
      host.waiters.push(done)
    })
    return host
  }

  private record(key: string, tokenHash: string, ackedSeq: number): HostRecord {
    return {
      key,
      tokenHash,
      link: null,
      ackedSeq,
      inbox: [],
      commitTimer: null,
      conversations: new Set(),
      released: new Set(),
      lostTimer: null,
      waiters: [],
      logs: null,
      protocol: 0,
      processes: new Map(),
      flow: false,
      inputs: new Map(),
      killing: new Map(),
    }
  }

  /**
   * Lance un hôte neuf, avec un jeton à lui. Il remplace en base le précédent de la même
   * clé, et avec lui les conversations qu'on lui avait confiées : on n'en lance un que
   * quand l'ancien n'est plus là.
   */
  private launch(key: string): HostRecord {
    const token = `${RUNNER_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`
    const host = this.record(key, hashToken(token), 0)
    this.hosts.set(key, host)
    const db = this.options.db
    writeTransaction(db, (tx) => {
      tx.delete(runnerHosts).where(eq(runnerHosts.key, key)).run()
      tx.insert(runnerHosts).values({ key, tokenHash: host.tokenHash, ackedSeq: 0, createdAt: Date.now() }).run()
    })
    const launched = this.options.launch(key, {
      url: this.options.connectUrl(key),
      token,
      spoolDir: this.options.spoolDir,
      orphanMs: this.options.orphanMs,
      // Le serveur tient l'hôte pour perdu au bout de ce délai : ses processus avec lui.
      processGraceMs: this.lostAfterMs,
    })
    const remember = (pid: number | undefined) => {
      // Un hôte remplacé entre-temps garde son propre pid.
      if (pid !== undefined && this.hosts.get(key) === host) db.update(runnerHosts).set({ pid }).where(eq(runnerHosts.key, key)).run()
    }
    // Une commande à composer d'abord (un bac à sable, #732) : on ne l'attend pas, pour
    // qu'un second appel trouve l'hôte déjà là. Un échec se lit dans le délai de connexion.
    if (launched instanceof Promise) {
      launched.then(remember, (err: unknown) => this.options.log?.(`hôte de runner ${key} non lancé : ${errorMessage(err)}`))
    } else {
      remember(launched)
    }
    return host
  }

  /** La route où les hôtes se connectent. */
  register(app: FastifyInstance): void {
    // Sans le plugin websocket déjà chargé, `{ websocket: true }` serait ignoré sans bruit :
    // la route répondrait en HTTP et le handler recevrait `(request, reply)` (v0.30.0).
    if (!app.hasDecorator('websocketServer')) {
      throw new Error(`${RUNNER_CONNECT_PATH} : enregistrer @fastify/websocket avant la route des hôtes de runner`)
    }
    app.get(RUNNER_CONNECT_PATH, { websocket: true }, (socket: WebSocket, request) => {
      if (this.closed) {
        // Le serveur s'arrête : l'hôte réessaiera auprès du suivant.
        socket.close(1012, 'server restarting')
        return
      }
      const host = this.authenticate(request.headers.authorization)
      if (!host) {
        socket.close(RUNNER_CLOSE.unauthorized, 'unknown runner token')
        return
      }
      this.attach(host, socket)
    })
  }

  /** L'hôte de ce jeton, connu en mémoire ou en base (un serveur redémarré). */
  private authenticate(header: string | undefined): HostRecord | null {
    const match = /^Bearer\s+(\S+)$/i.exec(header ?? '')
    const secret = match?.[1]
    if (!secret?.startsWith(RUNNER_TOKEN_PREFIX)) return null
    const hash = hashToken(secret)
    for (const host of this.hosts.values()) if (host.tokenHash === hash) return host
    const row = this.options.db.select().from(runnerHosts).where(eq(runnerHosts.tokenHash, hash)).get()
    if (!row) return null
    const host = this.record(row.key, row.tokenHash, row.ackedSeq)
    this.hosts.set(row.key, host)
    return host
  }

  private attach(host: HostRecord, socket: WebSocket): void {
    const link = new HostLink(socket)
    let greeted = false
    const reject = (reason: string) => {
      this.options.log?.(`hôte de runner ${host.key} coupé : ${reason}`)
      socket.close(RUNNER_CLOSE.invalidMessage, reason.slice(0, 120))
    }

    socket.on('message', (raw: Buffer) => {
      if (this.closed) return
      let message: RunnerHostMessage
      try {
        message = runnerHostMessageSchema.parse(JSON.parse(raw.toString()))
      } catch (err) {
        reject(`invalid message: ${errorMessage(err)}`)
        return
      }
      if (!greeted) {
        if (message.t !== 'hello') return reject('expected hello')
        if (message.protocol < RUNNER_PROTOCOL_MIN || message.protocol > RUNNER_PROTOCOL_VERSION) {
          socket.close(
            RUNNER_CLOSE.unsupportedProtocol,
            `runner protocol ${message.protocol} not supported, expected ${RUNNER_PROTOCOL_MIN}-${RUNNER_PROTOCOL_VERSION}`,
          )
          return
        }
        greeted = true
        host.protocol = message.protocol
        host.flow = message.features?.includes(RUNNER_FEATURES.flow) ?? false
        // Les acquittements partis vers la connexion précédente sont perdus : les fenêtres repartent de zéro.
        for (const input of host.inputs.values()) releaseInput(input)
        host.logs ??= new LogIntake(host.key, { sink: this.options.relayedLog })
        host.logs.version = message.version
        // Un hôte qui revient remplace sa connexion précédente, peut-être morte sans
        // que TCP l'ait encore dit.
        if (host.link && host.link !== link) {
          const previous = host.link
          this.commit(host)
          previous.fail()
          previous.socket.close(RUNNER_CLOSE.replaced, 'replaced by a new connection')
        }
        host.link = link
        if (host.lostTimer) clearTimeout(host.lostTimer)
        host.lostTimer = null
        // Ce que l'hôte porte et que ce serveur ne connaît pas : un serveur redémarré le
        // reprend si la base dit qu'il le lui avait confié (#640) ; le reste est à arrêter.
        // Avant le `welcome` : les événements renvoyés ensuite doivent trouver leur runner.
        const persisted = new Set(
          this.options.db
            .select({ conversationId: runnerHostConversations.conversationId })
            .from(runnerHostConversations)
            .where(eq(runnerHostConversations.hostKey, host.key))
            .all()
            .map((row) => row.conversationId),
        )
        const orphans = message.conversations.filter(
          (id) =>
            !host.conversations.has(id) &&
            !(
              persisted.has(id) &&
              this.reclaim?.(
                id,
                (ctx, steersImagesByPath) => {
                  const runner = new RemoteRunner(ctx, this.channel(host), steersImagesByPath)
                  this.adopt(host, runner)
                  return runner
                },
                host.key,
              )
            ),
        )
        if (orphans.length > 0) {
          // Leurs événements encore au spool arrivent après le `welcome` : acquittés et
          // ignorés, comme ceux d'une session arrêtée, et non pris pour une intrusion.
          for (const id of orphans) host.released.add(id)
          link.send({ t: 'release', conversations: orphans })
        }
        this.reconcileProcesses(host, link, message.processes)
        link.send({ t: 'welcome', protocol: RUNNER_PROTOCOL_VERSION, ackedSeq: host.ackedSeq, features: [RUNNER_FEATURES.log, RUNNER_FEATURES.flow] })
        for (const waiter of host.waiters.splice(0)) waiter()
        return
      }
      switch (message.t) {
        case 'hello':
          return reject('hello twice')
        case 'result':
          // Ce que le runner a écrit avant de répondre est au journal avant que
          // l'appelant reprenne la main : la même promesse qu'un runner dans le serveur.
          this.commit(host)
          link.settle(message)
          return
        case 'event': {
          const last = host.inbox.at(-1)?.seq ?? host.ackedSeq
          if (message.seq <= last) {
            // Déjà reçu : l'acquittement s'était perdu.
            if (message.seq <= host.ackedSeq) link.send({ t: 'ack', seq: host.ackedSeq })
            return
          }
          const owned = this.remotes.get(message.conversationId)?.host === host
          if (!owned && !host.released.has(message.conversationId)) {
            return reject(`event for a conversation this host does not hold (${message.conversationId})`)
          }
          host.inbox.push({ seq: message.seq, conversationId: message.conversationId, event: message.event })
          this.scheduleCommit(host)
          return
        }
        case 'log':
          host.logs?.receive(message, (conversationId) => host.conversations.has(conversationId))
          return
        case 'process.output': {
          // Un processus inconnu est un processus déjà fini ou relâché : sa sortie est en retard.
          const sink = host.processes.get(message.id)
          if (!sink) return
          const data = Buffer.from(message.data, 'base64')
          sink.output(message.stream, data, () => this.ackOutput(host, link, message.id, data.length))
          return
        }
        case 'process.data':
          host.processes.get(message.id)?.data(message.data)
          // Un terminal lit sa sortie aussitôt.
          this.ackOutput(host, link, message.id, message.data.length)
          return
        case 'process.ack': {
          const input = host.inputs.get(message.id)
          if (!input) return
          input.unacked = Math.max(0, input.unacked - message.bytes)
          if (input.unacked < RUNNER_PROCESS_WINDOW) for (const written of input.waiting.splice(0)) written()
          return
        }
        case 'process.exit': {
          const sink = host.processes.get(message.id)
          if (!sink) return
          host.processes.delete(message.id)
          host.killing.delete(message.id)
          sink.exit({
            code: message.code,
            signal: message.signal as NodeJS.Signals | null,
            ...(message.error ? { error: new Error(message.error) } : {}),
          })
          return
        }
      }
    })

    socket.on('close', () => {
      if (host.link !== link || this.closed) return
      // Ce qui a été reçu est bon : écrit avant de rendre la main.
      this.commit(host)
      link.fail()
      host.link = null
      host.lostTimer = setTimeout(() => this.lose(host), this.lostAfterMs)
      host.lostTimer.unref()
    })
  }

  /**
   * À chaque `hello` : ce que l'hôte porte et que ce serveur ne connaît pas (il a
   * redémarré, ou l'a tué pendant la coupure) est relâché ; ce que le serveur attend et
   * que l'hôte n'a plus est fini. Avant le `welcome`, qui libère la sortie gardée.
   */
  private reconcileProcesses(host: HostRecord, link: HostLink, held: string[] | undefined): void {
    const holding = new Set(held ?? [])
    // Un `kill` parti avant la coupure a pu se perdre : relâché, il est tué de nouveau.
    const release = [...holding].filter((id) => !host.processes.has(id) || host.killing.has(id))
    if (release.length > 0) link.send({ t: 'process.release', ids: release })
    for (const [id, sink] of [...host.processes]) {
      const signal = host.killing.get(id)
      if (holding.has(id) && signal === undefined) continue
      host.processes.delete(id)
      host.killing.delete(id)
      sink.exit(
        signal === undefined ? { code: null, signal: null, error: new Error('The runner host lost this process.') } : { code: null, signal },
      )
    }
  }

  /** Rend à l'hôte la lecture de ces octets de sortie, s'il attend des acquittements. */
  private ackOutput(host: HostRecord, link: HostLink, id: string, bytes: number): void {
    if (!host.flow || bytes === 0 || host.link !== link || !host.processes.has(id)) return
    link.send({ t: 'process.ack', id, bytes })
  }

  private scheduleCommit(host: HostRecord): void {
    if (host.inbox.length >= 256) {
      this.commit(host)
      return
    }
    if (host.commitTimer) return
    host.commitTimer = setTimeout(() => this.commit(host), this.options.commitDelayMs ?? 20)
  }

  /**
   * Écrit les événements reçus et retient la dernière séquence **dans la même
   * transaction**, puis acquitte : un événement est au journal une seule fois, même si
   * le serveur tombe entre l'écriture et l'acquittement (l'hôte le renverra, et il sera
   * reconnu sous la séquence retenue).
   *
   * Les fragments de flux que le journal retient en tampon sont vidés dedans : un
   * acquittement ne doit jamais devancer l'écriture. Les écritures du journal sont
   * elles-mêmes des transactions, imbriquées ici en points de sauvegarde.
   *
   * Ce qui n'est pas en base (la diffusion aux onglets ouverts, les notifications) part
   * dans la transaction : une transaction qui échoue, et l'hôte coupé renverra tout, le
   * rejouerait. C'est le prix d'une écriture unique au journal.
   */
  private commit(host: HostRecord): void {
    if (host.commitTimer) clearTimeout(host.commitTimer)
    host.commitTimer = null
    if (this.closed) return
    const batch = host.inbox.splice(0)
    if (batch.length === 0) return
    const last = (batch.at(-1) as Inbound).seq
    try {
      writeTransaction(this.options.db, (tx) => {
        const touched = new Set<string>()
        for (const inbound of batch) {
          const remote = this.remotes.get(inbound.conversationId)
          if (remote?.host !== host) continue
          try {
            // Un point de sauvegarde par événement : un événement fautif (un identifiant
            // de demande déjà pris, par exemple) est écarté seul. Sans lui, le lot
            // échouerait à chaque renvoi, et l'hôte ne serait plus jamais acquitté.
            writeTransaction(this.options.db, () => remote.runner.apply(inbound.event))
            touched.add(inbound.conversationId)
          } catch (err) {
            this.options.log?.(`événement ${inbound.seq} de ${host.key} écarté : ${errorMessage(err)}`)
          }
        }
        for (const conversationId of touched) this.options.journal.flush(conversationId)
        tx.update(runnerHosts).set({ ackedSeq: last }).where(eq(runnerHosts.key, host.key)).run()
      })
    } catch (err) {
      // Rien n'est acquitté : coupé, l'hôte renverra le lot à sa reconnexion.
      this.options.log?.(`écriture des événements de ${host.key} impossible : ${errorMessage(err)}`)
      host.link?.socket.close(1011, 'journal write failed')
      return
    }
    host.ackedSeq = last
    host.link?.send({ t: 'ack', seq: last })
  }

  /** L'hôte n'est pas revenu : ses runners sont morts, le prochain envoi en lancera un autre. */
  private lose(host: HostRecord): void {
    if (host.link) return
    if (this.hosts.get(host.key) === host) this.hosts.delete(host.key)
    this.options.log?.(`hôte de runner ${host.key} perdu avec ${host.conversations.size} session(s)`)
    host.killing.clear()
    for (const [id, sink] of [...host.processes]) {
      host.processes.delete(id)
      sink.exit({ code: null, signal: null, error: new Error('The runner host of this environment stopped answering.') })
    }
    for (const conversationId of [...host.conversations]) {
      const remote = this.remotes.get(conversationId)
      this.forget(conversationId)
      remote?.runner.lost('The runner host of this session stopped answering.')
    }
  }
}

/** L'entrée d'un processus d'un hôte : ce qu'il n'a pas acquitté, et qui attend pour écrire la suite. */
interface InputWindow {
  unacked: number
  waiting: Array<() => void>
}

function releaseInput(input: InputWindow): void {
  input.unacked = 0
  for (const written of input.waiting.splice(0)) written()
}

/** Les signaux après lesquels un processus est tenu pour tué, s'il est encore annoncé. */
const TERMINATING = new Set<NodeJS.Signals>(['SIGTERM', 'SIGHUP', 'SIGKILL'])

/** Un morceau d'entrée brut qui tient, encodé en base64, sous la borne du protocole. */
const PROCESS_CHUNK_BYTES = 512 * 1024

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

/** Vrai si le process `pid` vit sur cette machine. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    // EPERM : il vit, sous un autre compte.
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Vrai si le groupe de process de `pid` a encore un membre. L'hôte est lancé détaché,
 * en tête de sa propre session : son pid est celui de son groupe, où vivent ses runners.
 */
function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0)
    return true
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EPERM') return true
    // Pas de groupe à ce numéro : l'hôte seul, s'il n'a pas pris le sien.
    return alive(pid)
  }
}

/**
 * Faux quand le pid gardé en base a été repris par un autre programme : sa ligne de
 * commande ne lance plus l'hôte. Sans `/proc` (macOS), on ne peut pas le lire, et on
 * fait confiance à la base.
 */
function isRunnerHost(pid: number): boolean {
  let cmdline: string
  try {
    cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8')
  } catch {
    return !existsSync('/proc/self')
  }
  return cmdline.includes('runner-host')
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

/** Attend que les groupes de `pids` se vident, au plus `ms` ; rend ceux qui vivent encore. */
async function waitForGroups(pids: number[], ms: number): Promise<number[]> {
  const deadline = Date.now() + ms
  let left = pids.filter(groupAlive)
  while (left.length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50))
    left = left.filter(groupAlive)
  }
  return left
}
