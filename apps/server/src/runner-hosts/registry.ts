import { createHash, randomBytes } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { WebSocket } from 'ws'
import {
  RUNNER_CLOSE,
  RUNNER_CONNECT_PATH,
  RUNNER_PROTOCOL_MIN,
  RUNNER_PROTOCOL_VERSION,
  RUNNER_TOKEN_PREFIX,
  runnerHostMessageSchema,
  type RunnerCall,
  type RunnerHostMessage,
  type RunnerServerMessage,
} from '@solera/protocol'
import type { RunnerContext } from '../agents/types.js'
import { HttpError } from '../http/errors.js'
import { errorMessage } from '../text.js'
import type { RunnerHostLauncher } from './launcher.js'
import { RemoteRunner, type RunnerHostChannel } from './remote-runner.js'

export interface RunnerHostsOptions {
  /** L'adresse de connexion telle que l'hôte la joint, `ws://…/api/v1/runners/connect`. */
  connectUrl: () => string
  launch: RunnerHostLauncher
  spoolDir: string
  orphanMs: number
  /** Le temps laissé à un hôte lancé pour se connecter. */
  connectTimeoutMs?: number
  /** Le temps laissé à un hôte coupé pour revenir, avant de tenir ses runners pour morts. */
  lostAfterMs?: number
  log?: (line: string) => void
}

/** Un appel en vol vers l'hôte. */
interface Pending {
  resolve(value: unknown): void
  reject(err: Error): void
}

/** La connexion d'un hôte, le temps qu'elle dure. */
class HostLink implements RunnerHostChannel {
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

/** Un hôte de runner connu du serveur : son jeton, sa connexion, ce qui est au journal. */
interface HostRecord {
  key: string
  tokenHash: string
  link: HostLink | null
  /** La dernière séquence de l'hôte écrite au journal. */
  ackedSeq: number
  /** Conversations confiées à l'hôte. */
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
}

/**
 * Les hôtes de runner du serveur (ADR 0006) : il les lance, les authentifie à leur
 * connexion, leur confie des conversations et rejoue ce qu'ils envoient.
 *
 * Pour l'instant un seul hôte, celui des sessions non confinées de la machine du
 * serveur (#414) ; les hôtes confinés (#415) et ceux des conteneurs et des pods (#416)
 * prendront chacun leur clé.
 */
export class RunnerHosts {
  private readonly hosts = new Map<string, HostRecord>()
  private readonly remotes = new Map<string, { runner: RemoteRunner; host: HostRecord }>()

  constructor(private readonly options: RunnerHostsOptions) {}

  /**
   * Un runner qui tournera dans l'hôte `key`, lancé s'il n'est pas déjà connecté. Le
   * runner n'est pas démarré : c'est `start` qui le fait, comme pour les autres.
   */
  async createRunner(key: string, ctx: RunnerContext, steersImagesByPath: boolean): Promise<RemoteRunner> {
    const host = await this.connectedHost(key)
    const channel: RunnerHostChannel = {
      // La connexion du moment, relue à chaque appel : un hôte reconnecté en a une neuve.
      call: (conversationId, call) => {
        if (!host.link) return Promise.reject(hostLost())
        return host.link.call(conversationId, call).finally(() => {
          if (call.method === 'stop') this.forget(conversationId)
        })
      },
    }
    const runner = new RemoteRunner(ctx, channel, steersImagesByPath)
    host.conversations.add(ctx.conversationId)
    this.remotes.set(ctx.conversationId, { runner, host })
    return runner
  }

  private forget(conversationId: string): void {
    const remote = this.remotes.get(conversationId)
    if (!remote) return
    this.remotes.delete(conversationId)
    remote.host.conversations.delete(conversationId)
    remote.host.released.add(conversationId)
  }

  private async connectedHost(key: string): Promise<HostRecord> {
    const known = this.hosts.get(key)
    if (known?.link) return known
    // Un hôte coupé qui porte des runners a le temps de revenir ; un hôte lancé qui ne
    // s'est jamais connecté, et que personne n'attend plus, est relancé.
    const host = known && (known.conversations.size > 0 || known.waiters.length > 0) ? known : this.launch(key)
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

  /** Lance un hôte neuf, avec un jeton à lui. */
  private launch(key: string): HostRecord {
    const token = `${RUNNER_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`
    const host: HostRecord = {
      key,
      tokenHash: hashToken(token),
      link: null,
      ackedSeq: 0,
      conversations: new Set(),
      released: new Set(),
      lostTimer: null,
      waiters: [],
    }
    this.hosts.set(key, host)
    this.options.launch(key, {
      url: this.options.connectUrl(),
      token,
      spoolDir: this.options.spoolDir,
      orphanMs: this.options.orphanMs,
    })
    return host
  }

  /** La route où les hôtes se connectent. */
  register(app: FastifyInstance): void {
    app.get(RUNNER_CONNECT_PATH, { websocket: true }, (socket: WebSocket, request) => {
      const host = this.authenticate(request.headers.authorization)
      if (!host) {
        socket.close(RUNNER_CLOSE.unauthorized, 'unknown runner token')
        return
      }
      this.attach(host, socket)
    })
  }

  private authenticate(header: string | undefined): HostRecord | null {
    const match = /^Bearer\s+(\S+)$/i.exec(header ?? '')
    const secret = match?.[1]
    if (!secret?.startsWith(RUNNER_TOKEN_PREFIX)) return null
    const hash = hashToken(secret)
    for (const host of this.hosts.values()) if (host.tokenHash === hash) return host
    return null
  }

  private attach(host: HostRecord, socket: WebSocket): void {
    const link = new HostLink(socket)
    let greeted = false
    const reject = (reason: string) => {
      this.options.log?.(`hôte de runner ${host.key} coupé : ${reason}`)
      socket.close(RUNNER_CLOSE.invalidMessage, reason.slice(0, 120))
    }

    socket.on('message', (raw: Buffer) => {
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
        // Un hôte qui revient remplace sa connexion précédente, peut-être morte sans
        // que TCP l'ait encore dit.
        if (host.link && host.link !== link) {
          host.link.fail()
          host.link.socket.close(RUNNER_CLOSE.replaced, 'replaced by a new connection')
        }
        host.link = link
        if (host.lostTimer) clearTimeout(host.lostTimer)
        host.lostTimer = null
        // Ce que l'hôte porte et que le serveur ne lui a pas confié (ou plus) : à
        // arrêter. La reprise au redémarrage les rattachera (#640).
        const orphans = message.conversations.filter((id) => !host.conversations.has(id))
        if (orphans.length > 0) link.send({ t: 'release', conversations: orphans })
        link.send({ t: 'welcome', protocol: RUNNER_PROTOCOL_VERSION, ackedSeq: host.ackedSeq })
        for (const waiter of host.waiters.splice(0)) waiter()
        return
      }
      switch (message.t) {
        case 'hello':
          return reject('hello twice')
        case 'result':
          link.settle(message)
          return
        case 'event': {
          if (message.seq <= host.ackedSeq) {
            // Déjà au journal : l'acquittement s'était perdu.
            link.send({ t: 'ack', seq: host.ackedSeq })
            return
          }
          const remote = this.remotes.get(message.conversationId)
          if (!remote && host.released.has(message.conversationId)) {
            host.ackedSeq = message.seq
            link.send({ t: 'ack', seq: message.seq })
            return
          }
          if (!remote || remote.host !== host) {
            return reject(`event for a conversation this host does not hold (${message.conversationId})`)
          }
          remote.runner.apply(message.event)
          host.ackedSeq = message.seq
          link.send({ t: 'ack', seq: message.seq })
          return
        }
      }
    })

    socket.on('close', () => {
      link.fail()
      if (host.link !== link) return
      host.link = null
      host.lostTimer = setTimeout(() => this.lose(host), this.options.lostAfterMs ?? 30_000)
      host.lostTimer.unref()
    })
  }

  /** L'hôte n'est pas revenu : ses runners sont morts, le prochain envoi en lancera un autre. */
  private lose(host: HostRecord): void {
    if (host.link) return
    if (this.hosts.get(host.key) === host) this.hosts.delete(host.key)
    this.options.log?.(`hôte de runner ${host.key} perdu avec ${host.conversations.size} session(s)`)
    for (const conversationId of [...host.conversations]) {
      const remote = this.remotes.get(conversationId)
      this.forget(conversationId)
      remote?.runner.lost('The runner host of this session stopped answering.')
    }
  }
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}
