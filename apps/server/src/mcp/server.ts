import { Server, createMcpHandler, type McpHttpHandler } from '@modelcontextprotocol/server'
import type { FastifyBaseLogger } from 'fastify'
import { sessionScopeEnv } from '../agents/mcp-builtin.js'
import type { AppContext } from '../http/context.js'
import { allowedProjectIds } from '../http/v1/access.js'
import { errorMessage } from '../text.js'
import { EventLoopWatch } from './event-loop-watch.js'
import { LegacyMcpRelay, type RelayTarget } from './legacy-relay.js'
import {
  McpToolCatalog,
  callerOwner,
  grantedFamilies,
  toolText,
  type ListedTool,
  type McpCaller,
  type McpServices,
  type McpTool,
  type McpToolResult,
} from './tools.js'

/** Autant que les sessions qu'un jeton d'API pouvait ouvrir avec le pont d'avant. */
const GLOBAL_POOL_SIZE = 4

/**
 * Le serveur MCP de Solera, servi par le serveur lui-même avec le SDK officiel v2
 * (ADR 0004) : une instance par requête HTTP, rien de gardé entre deux, la portée tirée
 * du jeton. Les clients 2026-07-28 (Claude Code) et ceux qui ouvrent encore par
 * `initialize` (Codex) passent par la même factory.
 *
 * Un outil porté est servi ici ; les autres partent à l'ancien `.mjs` par le relais,
 * sous le même nom et avec les mêmes textes, jusqu'à ce que le dernier soit porté.
 */
export class SoleraMcp {
  readonly relay: LegacyMcpRelay
  readonly handler: McpHttpHandler
  private readonly catalog: McpToolCatalog
  private readonly watch: EventLoopWatch

  constructor(
    private readonly ctx: AppContext,
    private readonly log: FastifyBaseLogger,
    tools: readonly McpTool[],
    private readonly services: McpServices = {},
  ) {
    this.catalog = new McpToolCatalog(tools)
    this.relay = new LegacyMcpRelay(log)
    this.watch = new EventLoopWatch(log)
    this.handler = createMcpHandler(
      ({ authInfo }) => {
        const caller = authInfo?.extra?.caller as McpCaller
        const server = new Server({ name: 'solera', version: '1' }, { capabilities: { tools: {} } })
        server.setRequestHandler('tools/list', async (_request, context) => ({
          tools: await this.list(caller, context.mcpReq.signal),
        }))
        server.setRequestHandler('tools/call', async (request, context) =>
          server.projectCallToolResult(
            await this.call(caller, request.params.name, request.params.arguments, context.mcpReq.signal),
            undefined,
          ),
        )
        return server
      },
      { onerror: (err) => log.debug({ err }, 'requete MCP refusee') },
    )
  }

  start(): void {
    this.relay.start()
    this.watch.start()
  }

  async stop(): Promise<void> {
    this.watch.stop()
    this.relay.stop()
    await this.handler.close()
  }

  /**
   * Le catalogue du jeton, dans l'ordre du `.mjs` : un outil porté prend la place de
   * son ancien, et n'y reste que si ses familles l'ouvrent.
   */
  async list(caller: McpCaller, signal?: AbortSignal): Promise<ListedTool[]> {
    const families = grantedFamilies(caller, this.ctx)
    const ported = new Map(this.catalog.offered(caller, families, this.ctx).map((tool) => [tool.name, tool]))
    const relayed = await this.relay.listTools(this.relayTarget(caller), signal)
    const tools = relayed.flatMap((tool) => {
      if (!this.catalog.has(tool.name, caller.kind)) return [tool]
      const own = ported.get(tool.name)
      ported.delete(tool.name)
      return own ? [own] : []
    })
    return [...tools, ...ported.values()]
  }

  async call(caller: McpCaller, name: string, args: unknown, signal: AbortSignal): Promise<McpToolResult> {
    const families = grantedFamilies(caller, this.ctx)
    const tool = this.catalog.get(name, caller, families, this.ctx)
    // Porté mais fermé à ce jeton : le relais l'ouvrirait peut-être, et le `.mjs` n'a
    // plus voix sur un outil porté.
    if (!tool && this.catalog.has(name, caller.kind)) return toolText(`Outil inconnu : ${name}`, true)
    try {
      return await this.watch.track(name, () =>
        tool
          ? this.catalog.call(tool, args, { caller, app: this.ctx, services: this.services, signal })
          : this.relay.callTool(this.relayTarget(caller), name, args, signal),
      )
    } catch (err) {
      // En résultat d'outil, comme le `.mjs` : le modèle peut corriger sa requête, là
      // où une erreur de protocole ne lui apprend rien.
      const message = errorMessage(err)
      this.log.warn({ err, tool: name }, 'outil MCP en echec')
      return toolText(`L'outil ${name} a échoué : ${message}`, true)
    }
  }

  private relayTarget(caller: McpCaller): RelayTarget {
    return {
      owner: callerOwner(caller),
      env: () => this.legacyEnv(caller),
      poolSize: caller.kind === 'global' ? GLOBAL_POOL_SIZE : 1,
    }
  }

  /** La portée du jeton telle que le `.mjs` la lit, en variables d'environnement. */
  private legacyEnv(caller: McpCaller): Record<string, string> {
    const { config } = this.ctx
    if (caller.kind === 'session') {
      return {
        ...sessionScopeEnv(caller.grant.scope, config.paths.database),
        // De quoi remettre des octets au serveur (`share_artifact`) : le process est sur
        // la même machine, donc la boucle locale, et c'est le jeton de la session qui parle.
        SOLERA_MCP_URL: `http://127.0.0.1:${config.server.port}`,
        SOLERA_MCP_TOKEN: caller.secret,
      }
    }
    // La mémoire suit l'interrupteur de l'instance (`mcp.agentMemory`) : un client
    // extérieur est un agent comme un autre, et une mémoire coupée l'est pour lui aussi.
    return {
      SOLERA_MCP_GLOBAL: '1',
      SOLERA_MCP_DB: config.paths.database,
      SOLERA_MCP_USER: caller.user.username,
      SOLERA_MCP_MEMORY: config.mcp.agentMemory ? config.paths.memory : '',
      SOLERA_MCP_PROJECTS: allowedProjectIds(caller.token).join(','),
    }
  }
}
