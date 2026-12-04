import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface, type Interface } from 'node:readline'
import type { EnvironmentProvider } from '../environments/provider.js'
import { errorMessage } from '../text.js'
import { StderrTail } from './stderr-tail.js'

/**
 * Client JSON-RPC 2.0 sur stdio, délimité par des sauts de ligne : le transport de
 * `codex app-server` comme de l'Agent Client Protocol (`grok agent stdio`).
 *
 * Les deux clients étaient des copies l'un de l'autre, qui avaient dérivé : seul celui
 * d'ACP gardait la fin de stderr pour expliquer une mort, laissait l'agent finir
 * d'écrire sa session à la fermeture et acceptait une requête sans délai ; seul celui
 * de Codex savait qu'une requête du serveur peut être retirée avant sa réponse. Le
 * transport commun fait tout cela pour les deux, et chaque protocole n'ajoute que ses
 * types et sa poignée de main. Aucune logique métier ici : le runner décide de ce qui
 * se traduit.
 */

/** Délai par défaut d'une requête. Une requête qui dure le tour passe `null`. */
export const REQUEST_TIMEOUT_MS = 30_000

/** Délai laissé au process pour sortir de lui-même à la fermeture de son entrée. */
const CLOSE_GRACE_MS = 2_000

export type RpcId = string | number

/** Conserve le code RPC : un refus du CLI n'est pas une panne de transport. */
export class JsonRpcError extends Error {
  constructor(message: string, readonly code: number, readonly data?: unknown) {
    super(message)
    this.name = 'JsonRpcError'
  }
}

interface PendingCall {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout | null
}

export interface JsonRpcStdioOptions {
  /** Nom court du CLI, pour préfixer ce qu'il écrit sur stderr dans les logs. */
  label: string
  binary: string
  args: string[]
  /** Où lancer le process : l'environnement de la session, ou celui du CLI pour une sonde. */
  environment: EnvironmentProvider
  cwd?: string
  env?: NodeJS.ProcessEnv
  onNotification?: (method: string, params: unknown) => void
  /** Requêtes du process à répondre. Une exception devient une erreur RPC. */
  onRequest?: (method: string, params: unknown, id: RpcId) => Promise<unknown>
  /**
   * Mort du process hors d'un `close()` demandé, avec la fin de ce qu'il a écrit sur
   * stderr. Sans ce signal, une conversation sans requête en vol resterait `running`
   * pour toujours : rejeter les appels en attente ne prévient personne quand il n'y en
   * a aucun.
   */
  onExit?: (code: number | null, stderrTail: string) => void
}

export class JsonRpcStdioClient {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly reader: Interface
  private readonly pending = new Map<number, PendingCall>()
  /** Requêtes du process en attente de notre réponse ; voir `abandonRequest`. */
  private readonly incoming = new Set<RpcId>()
  private nextId = 1
  private closed = false
  private readonly stderrTail = new StderrTail()

  constructor(private readonly options: JsonRpcStdioOptions) {
    this.child = options.environment.spawn({
      command: options.binary,
      args: options.args,
      cwd: options.cwd,
      env: options.env,
    })

    // Ce que le CLI écrit sur stderr est un diagnostic, pas un événement de
    // conversation : il va aux logs, et sa fin explique une mort.
    this.child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString()
      this.stderrTail.push(text)
      process.stderr.write(`[${options.label}] ${text}`)
    })

    this.reader = createInterface({ input: this.child.stdout, crlfDelay: Infinity })
    this.reader.on('line', (line) => this.handleLine(line))

    this.child.on('exit', (code) => {
      this.fail(new Error(`${options.label} s'est arrêté (code ${code ?? 'inconnu'}).`), code)
    })
    this.child.on('error', (error) => this.fail(error))
    this.child.stdin.on('error', (error) => this.fail(error))
  }

  get pid(): number | undefined {
    return this.child.pid
  }

  private fail(error: Error, code: number | null = null): void {
    if (this.closed) return
    this.closed = true
    this.reader.close()
    this.child.kill()
    this.incoming.clear()
    this.rejectAll(error)
    this.options.onExit?.(code, this.stderrTail.toString())
  }

  private handleLine(line: string): void {
    if (!line.trim()) return

    let message: { id?: RpcId | null; method?: string; params?: unknown; result?: unknown; error?: unknown }
    try {
      const parsed: unknown = JSON.parse(line)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid RPC object')
      message = parsed as typeof message
      if ((message.method !== undefined && typeof message.method !== 'string') ||
          (message.id !== undefined && message.id !== null && typeof message.id !== 'string' && typeof message.id !== 'number')) {
        throw new Error('Invalid RPC envelope')
      }
    } catch {
      // Un CLI écrit parfois des lignes non JSON sur stdout au démarrage. Les ignorer
      // en silence masquerait un vrai problème de protocole, on les signale.
      process.stderr.write(`[${this.options.label}] ligne non JSON ignorée : ${line.slice(0, 200)}\n`)
      return
    }

    const hasId = message.id !== undefined && message.id !== null
    if (hasId && message.method === undefined) {
      if (typeof message.id !== 'number') return // Nos appels utilisent des ids numériques.
      const call = this.pending.get(message.id)
      if (!call) return
      this.pending.delete(message.id)
      if (call.timer) clearTimeout(call.timer)
      if (message.error !== undefined) {
        const error = message.error as { message?: string; code?: number; data?: unknown } | null
        call.reject(new JsonRpcError(
          error?.message ?? JSON.stringify(message.error), error?.code ?? -32000, error?.data,
        ))
      } else call.resolve(message.result ?? null)
      return
    }

    if (message.method !== undefined && hasId) {
      void this.answerRequest(message.id as RpcId, message.method, message.params)
      return
    }

    if (message.method !== undefined) this.options.onNotification?.(message.method, message.params)
  }

  private async answerRequest(id: RpcId, method: string, params: unknown): Promise<void> {
    const handler = this.options.onRequest
    if (!handler) {
      this.write({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
      return
    }

    this.incoming.add(id)
    try {
      const result = await handler(method, params, id)
      if (this.incoming.delete(id)) this.write({ jsonrpc: '2.0', id, result: result ?? null })
    } catch (err) {
      if (!this.incoming.delete(id)) return
      this.write({
        jsonrpc: '2.0',
        id,
        error: {
          code: err instanceof JsonRpcError ? err.code : -32603,
          message: errorMessage(err),
        },
      })
    }
  }

  /**
   * Le process a retiré sa requête : la réponse, quand elle viendra, ne partira pas.
   * Codex le fait par `serverRequest/resolved` quand une question est close pendant
   * que l'utilisateur la lit.
   */
  abandonRequest(id: RpcId): void {
    this.incoming.delete(id)
  }

  private write(payload: unknown): void {
    if (this.closed) return
    this.child.stdin.write(`${JSON.stringify(payload)}\n`)
  }

  /**
   * Appel d'une méthode du process. `timeoutMs: null` pour celles qui durent le temps
   * qu'il faut, `session/prompt` d'ACP d'abord : la réponse n'arrive qu'à la fin du tour.
   */
  request<T>(method: string, params: unknown, timeoutMs: number | null = REQUEST_TIMEOUT_MS): Promise<T> {
    if (this.closed) return Promise.reject(new Error(`Le client ${this.options.label} est fermé.`))

    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs === null
        ? null
        : setTimeout(() => {
            this.pending.delete(id)
            reject(new Error(`Délai dépassé sur ${method}.`))
          }, timeoutMs)
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer })
      this.write({ jsonrpc: '2.0', id, method, params })
    })
  }

  notify(method: string, params: unknown): void {
    this.write({ jsonrpc: '2.0', method, params })
  }

  private rejectAll(error: Error): void {
    for (const call of this.pending.values()) {
      if (call.timer) clearTimeout(call.timer)
      call.reject(error)
    }
    this.pending.clear()
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.incoming.clear()
    this.reader.close()
    // stdin fermé d'abord : le process s'arrête proprement à la fin de son entrée, ce
    // qui lui laisse écrire sa session sur disque. Le signal suit, pour celui qui
    // traînerait.
    this.child.stdin.end()
    const child = this.child
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill()
    }, CLOSE_GRACE_MS).unref()
    this.rejectAll(new Error(`Client ${this.options.label} fermé.`))
  }
}
