import { Server, createMcpHandler, type McpHttpHandler } from '@modelcontextprotocol/server'
import type { FastifyBaseLogger } from 'fastify'
import type { AppContext } from '../http/context.js'
import { errorMessage } from '../text.js'
import { EventLoopWatch } from './event-loop-watch.js'
import {
  McpToolCatalog,
  grantedFamilies,
  toolText,
  unknownToolText,
  type ListedTool,
  type McpCaller,
  type McpServices,
  type McpTool,
  type McpToolResult,
} from './tools.js'

/**
 * Le serveur MCP de Solera, servi par le serveur lui-même avec le SDK officiel v2
 * (ADR 0004) : une instance par requête HTTP, rien de gardé entre deux, la portée tirée
 * du jeton. Les clients 2026-07-28 (Claude Code) et ceux qui ouvrent encore par
 * `initialize` (Codex) passent par la même factory.
 */
export class SoleraMcp {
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
    this.watch = new EventLoopWatch(log)
    this.handler = createMcpHandler(
      ({ authInfo }) => {
        const caller = authInfo?.extra?.caller as McpCaller
        const server = new Server({ name: 'solera', version: '1' }, { capabilities: { tools: {} } })
        server.setRequestHandler('tools/list', async () => ({ tools: this.list(caller) }))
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
    this.watch.start()
  }

  async stop(): Promise<void> {
    this.watch.stop()
    await this.handler.close()
  }

  /** Le catalogue du jeton : les outils que ses familles ouvrent. */
  list(caller: McpCaller): ListedTool[] {
    return this.catalog.offered(caller, grantedFamilies(caller, this.ctx), this.ctx)
  }

  async call(caller: McpCaller, name: string, args: unknown, signal: AbortSignal): Promise<McpToolResult> {
    const tool = this.catalog.get(name, caller, grantedFamilies(caller, this.ctx), this.ctx)
    if (!tool) return toolText(unknownToolText(name), true)
    try {
      return await this.watch.track(name, () =>
        this.catalog.call(tool, args, { caller, app: this.ctx, services: this.services, signal }),
      )
    } catch (err) {
      // En résultat d'outil : le modèle peut corriger sa requête, là où une erreur de
      // protocole ne lui apprend rien.
      const message = errorMessage(err)
      this.log.warn({ err, tool: name }, 'outil MCP en echec')
      return toolText(`L'outil ${name} a échoué : ${message}`, true)
    }
  }
}
