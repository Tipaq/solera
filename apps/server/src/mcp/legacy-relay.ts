import { spawn, type ChildProcess } from 'node:child_process'
import { createInterface } from 'node:readline'
import type { FastifyBaseLogger } from 'fastify'
import { resolveEntry } from '../agents/mcp-builtin.js'
import type { ListedTool, McpToolResult } from './tools.js'

/**
 * Le relais vers l'ancien `solera-mcp.mjs`, le temps de porter ses outils (ADR 0004).
 *
 * Un process par jeton (quelques-uns pour un jeton d'API, voir `RelayTarget.poolSize`),
 * lancé au premier appel qui en a besoin : `initialize`, `ping`
 * ou un outil porté n'en lancent aucun. Sa portée est celle du jeton, en variables
 * d'environnement, comme le `.mjs` l'a toujours lue. Il est arrêté à la révocation du
 * jeton, ou après `IDLE_MS` sans appel : rien ne le rattache plus au client, qui ne
 * présente aucune session, et le suivant repart à la demande.
 *
 * Disparaît avec le dernier outil porté.
 */

const IDLE_MS = 30 * 60 * 1000
const REAP_EVERY_MS = 60 * 1000
/**
 * Plus que la plus longue attente côté `.mjs` : `read_conversation` avec
 * `wait_seconds` (100 s au plus), et `start_session` qui attend le daemon (90 s).
 */
export const REPLY_TIMEOUT_MS = 120 * 1000

interface JsonRpcReply {
  id?: number
  result?: unknown
  error?: { message?: string }
}

interface Pending {
  resolve: (reply: JsonRpcReply) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

class LegacyProcess {
  lastUsed = Date.now()
  private readonly pending = new Map<number, Pending>()
  private nextId = 1
  private closed = false
  private readonly ready: Promise<void>

  constructor(
    private readonly child: ChildProcess,
    onExit: () => void,
    log: FastifyBaseLogger,
  ) {
    createInterface({ input: child.stdout! }).on('line', (line) => {
      let reply: JsonRpcReply
      try {
        reply = JSON.parse(line) as JsonRpcReply
      } catch {
        return
      }
      const waiting = typeof reply.id === 'number' ? this.pending.get(reply.id) : undefined
      if (!waiting) return
      clearTimeout(waiting.timer)
      this.pending.delete(reply.id!)
      waiting.resolve(reply)
    })
    createInterface({ input: child.stderr! }).on('line', (line) => log.debug({ mcpRelay: child.pid }, line))
    child.on('exit', (code) => {
      this.closed = true
      for (const waiting of this.pending.values()) {
        clearTimeout(waiting.timer)
        waiting.reject(new Error(`The Solera MCP server stopped (code ${code ?? 'unknown'}).`))
      }
      this.pending.clear()
      onExit()
    })
    this.ready = this.send('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'solera-relay', version: '1' },
    }).then(() => {
      this.child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
    })
    // Un échec de l'initialisation se lit au premier appel, pas en rejet orphelin.
    this.ready.catch(() => {})
  }

  get alive(): boolean {
    return !this.closed
  }

  get busy(): boolean {
    return this.pending.size > 0
  }

  /** Les appels en attente de réponse. */
  get load(): number {
    return this.pending.size
  }

  async request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    await this.ready
    return this.send(method, params, signal)
  }

  private send(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    this.lastUsed = Date.now()
    if (this.closed) return Promise.reject(new Error('The Solera MCP server stopped.'))
    // Des identifiants à lui : deux clients du même jeton peuvent envoyer le même.
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const settle = () => {
        clearTimeout(timer)
        this.pending.delete(id)
        this.lastUsed = Date.now()
        signal?.removeEventListener('abort', onAbort)
      }
      const onAbort = () => {
        settle()
        reject(new Error('Cancelled.'))
      }
      const timer = setTimeout(() => {
        settle()
        reject(new Error('The Solera MCP server did not answer in time.'))
      }, REPLY_TIMEOUT_MS)
      this.pending.set(id, {
        timer,
        reject: (error) => {
          settle()
          reject(error)
        },
        resolve: (reply) => {
          settle()
          if (reply.error) reject(new Error(reply.error.message ?? 'The Solera MCP server failed.'))
          else resolve(reply.result)
        },
      })
      signal?.addEventListener('abort', onAbort, { once: true })
      this.child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.child.kill()
  }
}

/** À qui sert un process du relais, et combien il peut en tenir à la fois. */
export interface RelayTarget {
  owner: string
  env: () => Record<string, string>
  /**
   * Au plus ce nombre de process pour ce propriétaire. Un seul suffit à une session :
   * son `.mjs` traite ses appels en parallèle. Le mode global les traite un par un, le
   * projet étant un état du process : plusieurs clients d'un même jeton d'API auraient
   * chacun à attendre l'appel le plus long de l'autre.
   */
  poolSize: number
}

export class LegacyMcpRelay {
  private readonly processes = new Map<string, LegacyProcess[]>()
  private reaper: NodeJS.Timeout | null = null

  constructor(private readonly log: FastifyBaseLogger) {}

  start(): void {
    this.reaper = setInterval(() => this.reap(), REAP_EVERY_MS)
    this.reaper.unref()
  }

  stop(): void {
    if (this.reaper) clearInterval(this.reaper)
    for (const owner of [...this.processes.keys()]) this.closeOwner(owner)
  }

  /** Le catalogue du `.mjs` pour ce jeton, déjà filtré par ses familles. */
  async listTools(target: RelayTarget, signal?: AbortSignal): Promise<ListedTool[]> {
    const result = (await this.processFor(target).request('tools/list', {}, signal)) as { tools: ListedTool[] }
    return result.tools
  }

  async callTool(target: RelayTarget, name: string, args: unknown, signal?: AbortSignal): Promise<McpToolResult> {
    return (await this.processFor(target).request('tools/call', { name, arguments: args ?? {} }, signal)) as McpToolResult
  }

  /** Le nombre de process vivants pour ce propriétaire. */
  running(owner: string): number {
    return (this.processes.get(owner) ?? []).filter((relayed) => relayed.alive).length
  }

  closeOwner(owner: string): void {
    for (const relayed of this.processes.get(owner) ?? []) relayed.close()
    this.processes.delete(owner)
  }

  /** Arrête les process restés sans appel au-delà du délai, sauf ceux qui en servent un. */
  reap(now = Date.now()): void {
    for (const [owner, pool] of this.processes) {
      const kept = pool.filter((relayed) => {
        if (relayed.busy || relayed.lastUsed >= now - IDLE_MS) return true
        relayed.close()
        return false
      })
      if (kept.length > 0) this.processes.set(owner, kept)
      else this.processes.delete(owner)
    }
  }

  /** Un process libre du propriétaire, sinon un neuf tant que le pool le permet, sinon le moins chargé. */
  private processFor({ owner, env, poolSize }: RelayTarget): LegacyProcess {
    const pool = (this.processes.get(owner) ?? []).filter((relayed) => relayed.alive)
    const idle = pool.find((relayed) => !relayed.busy)
    if (idle) return idle
    if (pool.length >= poolSize) return pool.reduce((least, relayed) => (relayed.load < least.load ? relayed : least))

    const child = spawn(process.execPath, [resolveEntry()], {
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env() },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const started = new LegacyProcess(
      child,
      () => {
        const remaining = (this.processes.get(owner) ?? []).filter((relayed) => relayed !== started)
        if (remaining.length > 0) this.processes.set(owner, remaining)
        else this.processes.delete(owner)
      },
      this.log,
    )
    this.processes.set(owner, [...pool, started])
    return started
  }
}
