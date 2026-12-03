import type { CallToolResult, Tool } from '@modelcontextprotocol/server'
import { z } from 'zod4'
import type { ApiTokenRow, UserRow } from '@solera/db'
import type { McpSessionGrant } from '../agents/mcp-session-tokens.js'
import type { AppContext } from '../http/context.js'

/**
 * Les outils MCP de Solera tels que le serveur les sert lui-même (ADR 0004).
 *
 * Un outil se déclare dans son domaine, avec `defineTool`, et rejoint `PORTED_TOOLS`
 * dans `catalog.ts`. Tant qu'un outil n'y est pas, l'appel part à l'ancien
 * `solera-mcp.mjs` par le relais (`legacy-relay.ts`), sous le même nom.
 *
 * Les schémas sont en zod 4, comme le SDK MCP v2 l'exige, importé sous le nom `zod4` :
 * le reste du serveur reste en zod 3, et les deux ne doivent pas se mélanger.
 */

/**
 * Qui appelle, tiré du jeton à chaque requête : jamais d'une session MCP, que la spec
 * 2026-07-28 ne connaît plus.
 */
export type McpCaller =
  | {
      kind: 'session'
      grant: McpSessionGrant
      /** Le secret du jeton, que l'ancien `.mjs` présente pour remettre un artefact. */
      secret: string
    }
  | { kind: 'global'; token: ApiTokenRow; user: UserRow }

/**
 * Les familles d'autorisation, nommées comme leurs réglages dans `AgentConfig`. Le
 * critère d'ouverture d'une famille est en tête de `packages/protocol/src/agent-config.ts`.
 * `soleraMcp` est le socle : une session qui joint le serveur l'a toujours.
 */
export type McpFamily = 'soleraMcp' | 'agentMemory' | 'projectFiling' | 'cardFiling' | 'decisions' | 'proposeCards'

/** Le propriétaire des process du relais : un jeton de session et un jeton d'API ne se croisent pas. */
export function callerOwner(caller: McpCaller): string {
  return caller.kind === 'session' ? sessionOwner(caller.grant.id) : caller.token.id
}

export function sessionOwner(grantId: string): string {
  return `session:${grantId}`
}

/** Les familles que le jeton ouvre, comme `offered` les lit dans le `.mjs`. */
export function grantedFamilies(caller: McpCaller, ctx: AppContext): Set<McpFamily> {
  const families = new Set<McpFamily>(['soleraMcp'])
  if (caller.kind === 'global') {
    if (ctx.config.mcp.agentMemory) families.add('agentMemory')
    return families
  }
  const { scope } = caller.grant
  // Le dossier vide est le signal qui coupe la mémoire, voir `McpSessionScope.memoryDir`.
  if (scope.memoryDir !== '') families.add('agentMemory')
  if (scope.projectFiling) families.add('projectFiling')
  if (scope.cardFiling) families.add('cardFiling')
  if (scope.decisions) families.add('decisions')
  if (scope.proposeCards) families.add('proposeCards')
  return families
}

export type McpToolResult = CallToolResult

export interface McpToolContext {
  caller: McpCaller
  app: AppContext
  /** Abandonné quand le client annule ou ferme sa connexion. */
  signal: AbortSignal
}

export interface McpTool<S extends z.ZodObject = z.ZodObject> {
  name: string
  description: string
  family: McpFamily
  schema: S
  handler: (args: z.output<S>, ctx: McpToolContext) => Promise<McpToolResult> | McpToolResult
}

/** Déclare un outil : l'identité, mais typée, pour que le handler lise ses arguments. */
export function defineTool<S extends z.ZodObject>(tool: McpTool<S>): McpTool<S> {
  return tool
}

export const toolText = (text: string, isError = false): McpToolResult =>
  isError ? { content: [{ type: 'text', text }], isError: true } : { content: [{ type: 'text', text }] }

/** Ce que `tools/list` annonce d'un outil. */
export type ListedTool = Tool

/** Les outils portés, filtrés par famille. */
export class McpToolCatalog {
  private readonly byName = new Map<string, McpTool>()

  constructor(tools: readonly McpTool[]) {
    for (const tool of tools) {
      if (this.byName.has(tool.name)) throw new Error(`Outil MCP déclaré deux fois : ${tool.name}`)
      this.byName.set(tool.name, tool)
    }
  }

  /** Porté, que la famille soit ouverte ou non : un outil porté ne part plus au relais. */
  has(name: string): boolean {
    return this.byName.has(name)
  }

  /** L'outil, si les familles du jeton l'ouvrent. */
  get(name: string, families: Set<McpFamily>): McpTool | null {
    const tool = this.byName.get(name)
    return tool && families.has(tool.family) ? tool : null
  }

  offered(families: Set<McpFamily>): ListedTool[] {
    return [...this.byName.values()].filter((tool) => families.has(tool.family)).map(listed)
  }

  async call(tool: McpTool, args: unknown, ctx: McpToolContext): Promise<McpToolResult> {
    const parsed = tool.schema.safeParse(args ?? {})
    if (!parsed.success) return toolText(`Arguments invalides pour ${tool.name} : ${z.prettifyError(parsed.error)}`, true)
    return tool.handler(parsed.data, ctx)
  }
}

function listed(tool: McpTool): ListedTool {
  const { $schema: _, ...inputSchema } = z.toJSONSchema(tool.schema, { io: 'input' })
  return { name: tool.name, description: tool.description, inputSchema: { ...inputSchema, type: 'object' } as Tool['inputSchema'] }
}
