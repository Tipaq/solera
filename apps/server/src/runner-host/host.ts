import {
  RUNNER_CLOSE,
  RUNNER_FEATURES,
  RUNNER_PROTOCOL_VERSION,
  runnerServerMessageSchema,
  type AgentKind,
  type RunnerCall,
  type RunnerError,
  type RunnerEvent,
  type RunnerHostMessage,
} from '@solera/protocol'
import type { AgentRunner, RunnerContext } from '../agents/types.js'
import type { EnvironmentProvider } from '../environments/provider.js'
import { HttpError } from '../http/errors.js'
import { errorMessage } from '../text.js'
import { HostedContext } from './context.js'
import { LogRelay, parseStderr, type LogLevel, type LogRelayOptions } from './log-relay.js'
import { HostProcesses } from './processes.js'
import type { Spool } from './spool.js'

export type RunnerFactory = (kind: AgentKind, ctx: RunnerContext) => AgentRunner | Promise<AgentRunner>

/** Ce dont l'hôte a besoin pour se connecter, lu sur stdin par `main.ts`. */
export interface RunnerHostOptions {
  /** L'adresse du serveur vue de l'environnement, `ws://…/api/v1/runners/connect`. */
  url: string
  token: string
  version: string
  environment: EnvironmentProvider
  createRunner: RunnerFactory
  spool: Spool
  /**
   * Où dire ce qui se passe : la sortie de l'hôte va dans un fichier de log. Ce qui
   * passe par `log` part aussi au serveur (#668).
   */
  log?: (line: string, level: LogLevel) => void
  /** Les bornes du relais des logs au serveur ; un test les resserre. */
  logRelay?: Omit<LogRelayOptions, 'send'>
  /** Délais de reconnexion, croissants puis plafonnés. */
  retry?: { initialMs: number; maxMs: number }
  /** Appelé quand l'hôte n'a plus rien à faire : refus définitif du serveur. */
  onExit?: (reason: string) => void
  /** Le WebSocket de Node par défaut ; un test peut en passer un autre. */
  WebSocket?: typeof WebSocket
  /**
   * Sans serveur depuis ce délai et sans rien qui travaille, l'hôte s'arrête seul (#643).
   * Absent : jamais.
   */
  orphanMs?: number
  /** Toutes les combien l'hôte se demande s'il est orphelin. */
  orphanCheckMs?: number
  /**
   * Sans serveur depuis ce délai, l'hôte tue les processus qui ne sont pas des runners
   * (#637) : le serveur qui les avait lancés les tient pour perdus. 30 s par défaut, le
   * délai au bout duquel le serveur tient l'hôte pour perdu (`lostAfterMs`).
   */
  processGraceMs?: number
  /** Le délai entre SIGTERM et SIGKILL au groupe d'un processus. */
  killAfterMs?: number
  /** Le registre des groupes sur disque, dans un conteneur (`ledger.ts`) ; absent ailleurs. */
  ledger?: { record(pgid: number): void; forget(pgid: number): void }
  now?: () => number
}

interface Hosted {
  runner: AgentRunner
  context: HostedContext
  /** Le dernier `appliedConfig` envoyé, sérialisé, pour n'envoyer que les changements. */
  applied: string
  /** Ce que le runner a dit de lui : de quoi savoir s'il travaille encore (#643). */
  status: string
  background: number
  loops: number
}

/**
 * Un hôte de runner : il porte les runners d'un environnement, appelle le serveur et
 * survit à ses redémarrages (ADR 0006).
 *
 * Tout ce que les runners écrivent passe par le spool avant de partir, et ne s'en va
 * qu'acquitté. Une connexion perdue se retente sans fin, sauf refus définitif (jeton ou
 * version) ; pendant ce temps les agents continuent.
 */
export class RunnerHost {
  private readonly runners = new Map<string, Hosted>()
  private readonly starting = new Set<string>()
  private socket: WebSocket | null = null
  /** Vrai entre le `welcome` du serveur et la fin de la connexion. */
  private welcomed = false
  private retryMs: number
  private retryTimer: NodeJS.Timeout | null = null
  private closed = false

  /** Depuis quand l'hôte est sans serveur ; null tant qu'il en a un. */
  private orphanSince: number | null
  private orphanTimer: NodeJS.Timeout | null = null

  private readonly relay: LogRelay

  /** Les processus qui ne sont pas des runners : terminaux, services, sondes (#637). */
  readonly processes: HostProcesses
  private graceTimer: NodeJS.Timeout | null = null

  constructor(private readonly options: RunnerHostOptions) {
    this.relay = new LogRelay({ ...options.logRelay, send: (lines, dropped) => this.send({ t: 'log', lines, dropped }) })
    this.processes = new HostProcesses({
      send: (message) => this.send(message),
      killAfterMs: options.killAfterMs,
      ...(options.ledger ? { ledger: options.ledger } : {}),
      log: (line) => this.log(line, 'warn'),
    })
    this.retryMs = options.retry?.initialMs ?? 500
    this.orphanSince = this.now()
    if (options.orphanMs !== undefined) {
      this.orphanTimer = setInterval(() => this.checkOrphan(), options.orphanCheckMs ?? 60_000)
      this.orphanTimer.unref()
    }
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  /** Vrai si un runner travaille : un tour, une demande, un travail de fond, une boucle. */
  busy(): boolean {
    for (const hosted of this.runners.values()) {
      if (hosted.status === 'running' || hosted.status === 'awaiting_input') return true
      if (hosted.background > 0 || hosted.loops > 0) return true
    }
    return this.starting.size > 0
  }

  /**
   * Orphelin depuis longtemps et inactif : personne ne viendra plus lui parler, et rien
   * de ce qu'il porte n'a de travail à finir. Un tour en cours le garde, son spool attend
   * le serveur.
   */
  checkOrphan(): void {
    const limit = this.options.orphanMs
    if (limit === undefined || this.orphanSince === null || this.closed) return
    if (this.now() - this.orphanSince < limit || this.busy()) return
    const reason = `orphelin depuis ${Math.round((this.now() - this.orphanSince) / 60_000)} min et inactif`
    this.log(reason)
    void this.close('orphaned').then(() => this.options.onExit?.(reason))
  }

  /** Les conversations dont l'hôte porte un runner. */
  conversations(): string[] {
    return [...this.runners.keys()]
  }

  get connected(): boolean {
    return this.welcomed
  }

  connect(): void {
    if (this.closed) return
    const Socket = this.options.WebSocket ?? WebSocket
    const socket = new Socket(this.options.url, {
      headers: { authorization: `Bearer ${this.options.token}` },
    } as unknown as string[])
    this.socket = socket
    socket.addEventListener('open', () => {
      this.send({
        t: 'hello',
        protocol: RUNNER_PROTOCOL_VERSION,
        version: this.options.version,
        conversations: this.conversations(),
        processes: this.processes.ids(),
        features: [RUNNER_FEATURES.flow],
      })
    })
    socket.addEventListener('message', (message) => {
      void this.receive(String(message.data))
    })
    socket.addEventListener('close', (event) => this.onClose(socket, event.code, event.reason))
    // Toujours suivie d'un `close`, qui décide de la suite.
    socket.addEventListener('error', () => undefined)
  }

  /** Arrête tout : runners, connexion et reconnexion. */
  async close(reason = 'closed'): Promise<void> {
    this.closed = true
    if (this.retryTimer) clearTimeout(this.retryTimer)
    if (this.orphanTimer) clearInterval(this.orphanTimer)
    if (this.graceTimer) clearTimeout(this.graceTimer)
    this.processes.releaseAll()
    await Promise.all([...this.runners.keys()].map((id) => this.stopRunner(id)))
    // Les dernières lignes, dont celles de l'arrêt, avant de couper.
    this.relay.flush()
    this.relay.close()
    this.socket?.close(1000, reason)
  }

  private onClose(socket: WebSocket, code: number, reason: string): void {
    if (this.socket !== socket) return
    this.socket = null
    if (this.welcomed) {
      this.orphanSince = this.now()
      this.graceTimer ??= setTimeout(() => {
        this.graceTimer = null
        if (this.processes.size > 0) this.log(`sans serveur depuis ${this.options.processGraceMs ?? 30_000} ms, ses processus sont tués`)
        this.processes.releaseAll()
      }, this.options.processGraceMs ?? 30_000)
      this.graceTimer.unref()
    }
    this.welcomed = false
    this.processes.offline()
    this.relay.setOpen(false)
    if (this.closed) return
    if (code === RUNNER_CLOSE.unauthorized || code === RUNNER_CLOSE.unsupportedProtocol || code === RUNNER_CLOSE.replaced) {
      // Réessayer ne changerait rien : le serveur ne veut pas de cet hôte.
      this.log(`refusé par le serveur (${code}) : ${reason}`, 'warn')
      void this.close(reason).then(() => this.options.onExit?.(reason))
      return
    }
    this.log(`connexion perdue (${code}${reason ? ` : ${reason}` : ''}), nouvel essai dans ${this.retryMs} ms`)
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      this.connect()
    }, this.retryMs)
    this.retryMs = Math.min(this.retryMs * 2, this.options.retry?.maxMs ?? 30_000)
  }

  private async receive(raw: string): Promise<void> {
    let message
    try {
      message = runnerServerMessageSchema.parse(JSON.parse(raw))
    } catch (err) {
      // Le serveur est de confiance pour l'hôte ; un message illisible dit une version
      // qui ne se comprend pas, mieux vaut le voir dans le log que le deviner.
      this.log(`message du serveur illisible : ${errorMessage(err)}`, 'warn')
      return
    }
    switch (message.t) {
      case 'welcome': {
        this.welcomed = true
        this.orphanSince = null
        if (this.graceTimer) clearTimeout(this.graceTimer)
        this.graceTimer = null
        this.retryMs = this.options.retry?.initialMs ?? 500
        this.options.spool.ack(message.ackedSeq)
        for (const entry of this.options.spool.after(message.ackedSeq)) {
          this.send({ t: 'event', seq: entry.seq, conversationId: entry.conversationId, event: entry.event })
        }
        // Un serveur redémarré ne sait plus sous quelle configuration chaque runner tourne.
        for (const [conversationId, hosted] of this.runners) {
          hosted.applied = ''
          this.reportApplied(conversationId)
        }
        // Un serveur plus ancien couperait la connexion sur un message `log` (#668).
        this.relay.setOpen(message.features?.includes(RUNNER_FEATURES.log) ?? false)
        // La sortie des processus gardée pendant la coupure ; le serveur a déjà relâché,
        // avant son `welcome`, ceux qu'il ne connaît plus.
        // Un serveur plus ancien couperait la connexion sur un `process.ack` (#749).
        this.processes.online(message.features?.includes(RUNNER_FEATURES.flow) ?? false)
        return
      }
      case 'ack':
        this.options.spool.ack(message.seq)
        return
      case 'release':
        await Promise.all(message.conversations.map((id) => this.stopRunner(id)))
        return
      case 'process.spawn':
      case 'process.stdin':
      case 'process.end':
      case 'process.resize':
      case 'process.kill':
      case 'process.release':
      case 'process.ack':
        this.processes.receive(message)
        return
      case 'call': {
        try {
          const value = await this.call(message.conversationId, message.call)
          this.send({ t: 'result', id: message.id, value })
        } catch (err) {
          this.send({ t: 'result', id: message.id, error: describeError(err) })
        }
        return
      }
    }
  }

  private async call(conversationId: string, call: RunnerCall): Promise<unknown> {
    if (call.method === 'start') return this.start(conversationId, call)
    const hosted = this.runners.get(conversationId)
    if (!hosted) {
      // Le serveur croit à un runner que l'hôte n'a plus (arrêté seul, ou jamais lancé) :
      // un arrêt est déjà fait, le reste échoue franchement.
      if (call.method === 'stop') return null
      throw new HttpError(409, 'runner_not_hosted', 'This runner host does not hold this conversation.')
    }
    const { runner, context } = hosted
    try {
      switch (call.method) {
        case 'send':
          context.withReferences(call.text, call.references)
          return await runner.send(call.text, call.attachments, call.mentions, call.skills)
        case 'steer':
          context.withReferences(call.text, call.references)
          return await runner.steer(call.text, call.attachments, call.mentions, call.skills)
        case 'applyConfig':
          context.remember(call.snapshot)
          return await runner.applyConfig(call.snapshot.config)
        case 'reloadSkillLibrary':
          return await runner.reloadSkillLibrary()
        case 'suggestedTitle':
          return await runner.suggestedTitle()
        case 'interrupt':
          return await runner.interrupt()
        case 'compact':
          return await runner.compact()
        case 'resolvePermission':
          return await runner.resolvePermission(call.requestId, call.decision)
        case 'answerQuestion':
          return await runner.answerQuestion(call.requestId, call.answer)
        case 'resolveElicitation':
          return await runner.resolveElicitation(call.requestId, call.answer)
        case 'reviewPlan':
          return await runner.reviewPlan(call.requestId, call.review)
        case 'stopBackgroundTask':
          return await runner.stopBackgroundTask(call.taskId)
        case 'stop':
          await this.stopRunner(conversationId)
          return null
      }
    } finally {
      this.reportApplied(conversationId)
    }
  }

  private async start(conversationId: string, call: Extract<RunnerCall, { method: 'start' }>): Promise<null> {
    if (this.runners.has(conversationId) || this.starting.has(conversationId)) {
      throw new HttpError(409, 'runner_already_hosted', 'This runner host already holds this conversation.')
    }
    if (call.spec.conversationId !== conversationId) {
      throw new HttpError(400, 'runner_spec_mismatch', 'The runner spec names another conversation.')
    }
    const context = new HostedContext(call.spec, call.snapshot, this.options.environment, (event) =>
      this.record(conversationId, event),
    )
    // Réservée avant le chargement du runner : un second `start` pendant l'attente est refusé.
    this.starting.add(conversationId)
    let runner: AgentRunner
    try {
      runner = await this.options.createRunner(call.snapshot.config.agent, context.context())
    } finally {
      this.starting.delete(conversationId)
    }
    const hosted: Hosted = { runner, context, applied: '', status: 'idle', background: 0, loops: 0 }
    this.runners.set(conversationId, hosted)
    try {
      await runner.start()
    } catch (err) {
      this.runners.delete(conversationId)
      await runner.stop().catch(() => undefined)
      throw err
    }
    this.reportApplied(conversationId)
    return null
  }

  private async stopRunner(conversationId: string): Promise<void> {
    const hosted = this.runners.get(conversationId)
    if (!hosted) return
    this.runners.delete(conversationId)
    await hosted.runner.stop().catch((err: unknown) => this.log(`arrêt de ${conversationId} : ${errorMessage(err)}`, 'warn'))
  }

  /** Envoie `appliedConfig` quand il a changé : le serveur n'a pas d'autre moyen de le lire. */
  private reportApplied(conversationId: string): void {
    const hosted = this.runners.get(conversationId)
    if (!hosted) return
    const applied = JSON.stringify(hosted.runner.appliedConfig)
    if (applied === hosted.applied) return
    hosted.applied = applied
    this.record(conversationId, { kind: 'applied', config: hosted.runner.appliedConfig })
  }

  /** Une écriture d'un runner : au spool d'abord, puis au serveur s'il est là. */
  private record(conversationId: string, event: RunnerEvent): void {
    const hosted = this.runners.get(conversationId)
    if (hosted && event.kind === 'status') hosted.status = event.status
    if (hosted && event.kind === 'emit' && event.event.type === 'background.updated') hosted.background = event.event.tasks.length
    if (hosted && event.kind === 'emit' && event.event.type === 'loops.updated') hosted.loops = event.event.loops.length
    const seq = this.options.spool.append(conversationId, event)
    if (this.welcomed) this.send({ t: 'event', seq, conversationId, event })
    if (event.kind === 'config') queueMicrotask(() => this.reportApplied(conversationId))
  }

  /** Faux si la connexion n'est pas ouverte : le message n'est pas parti. */
  private send(message: RunnerHostMessage): boolean {
    const socket = this.socket
    if (!socket || socket.readyState !== socket.OPEN) return false
    socket.send(JSON.stringify(message))
    return true
  }

  /** Une ligne de l'hôte : dans son fichier de log, et au serveur. */
  log(line: string, level: LogLevel = 'info'): void {
    this.options.log?.(line, level)
    this.relay.push(level, 'host', line)
  }

  /**
   * Une écriture sur la stderr de l'hôte, où les runners relaient celle de leurs CLI :
   * déjà dans le fichier de log, elle part aussi au serveur.
   */
  relayStderr(text: string): void {
    const { source, conversationId, lines } = parseStderr(text)
    for (const line of lines) this.relay.push(stderrLevel(line), source, line, conversationId)
  }
}

/** Les CLI n'ont pas de niveau sur stderr : deviné aux mots, pour filtrer dans le journal. */
function stderrLevel(line: string): LogLevel {
  if (/\b(error|erreur|fatal|panic|exception)\b/i.test(line)) return 'error'
  if (/\bwarn(ing)?\b/i.test(line)) return 'warn'
  return 'info'
}

function describeError(err: unknown): RunnerError {
  if (err instanceof HttpError) {
    return { message: err.message, code: err.code, statusCode: err.statusCode, ...(err.params ? { params: err.params } : {}) }
  }
  return { message: errorMessage(err) }
}
