import type { CallToolResult, Tool } from '@modelcontextprotocol/server'
import { z } from 'zod4'
import type { ApiTokenRow, UserRow } from '@solera/db'
import type { McpSessionGrant } from '../agents/mcp-session-tokens.js'
import type { AppContext } from '../http/context.js'
import type { ArtifactStore } from '../artifacts/store.js'
import type { EventLog } from '../events/event-log.js'
import type { AgentRequests } from '../sessions/agent-requests.js'
import type { SessionManager } from '../sessions/session-manager.js'

/**
 * Les outils MCP de Solera tels que le serveur les sert lui-même (ADR 0004).
 *
 * Un outil se déclare dans son domaine, avec `defineTool`, et rejoint `MCP_TOOLS`
 * dans `catalog.ts`.
 *
 * Les schémas sont en zod 4, comme le SDK MCP v2 l'exige, importé sous le nom `zod4` :
 * le reste du serveur reste en zod 3, et les deux ne doivent pas se mélanger.
 */

/**
 * Qui appelle, tiré du jeton à chaque requête : jamais d'une session MCP, que la spec
 * 2026-07-28 ne connaît plus.
 */
export type McpCaller =
  | { kind: 'session'; grant: McpSessionGrant }
  | { kind: 'global'; token: ApiTokenRow; user: UserRow }

/**
 * Les familles d'autorisation, nommées comme leurs réglages dans `AgentConfig`. Le
 * critère d'ouverture d'une famille est en tête de `packages/protocol/src/agent-config.ts`.
 * `soleraMcp` est le socle : une session qui joint le serveur l'a toujours.
 */
export type McpFamily = 'soleraMcp' | 'agentMemory' | 'projectFiling' | 'cardFiling' | 'decisions' | 'proposeCards'

/** Les familles que le jeton ouvre. */
export function grantedFamilies(caller: McpCaller, ctx: AppContext): Set<McpFamily> {
  const families = new Set<McpFamily>(['soleraMcp'])
  if (caller.kind === 'global') {
    // La mémoire suit l'interrupteur de l'instance : un client extérieur est un agent comme
    // un autre. Sans racine, il n'y aurait nulle part où lire ni écrire.
    if (ctx.config.mcp.agentMemory && ctx.config.paths.memory) families.add('agentMemory')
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

/**
 * Les services du serveur que les outils appellent. Facultatifs, comme dans les tests qui
 * ne montent que la route : un outil privé du sien répond que le service ne tourne
 * peut-être pas (`NOT_ANSWERED`, `requests.ts`).
 */
export interface McpServices {
  agentRequests?: AgentRequests
  /** Où un outil annonce ce qu'il a changé, comme le fait une route : `lists` pour les listes du web. */
  bus?: SessionManager['statusBus']
  artifacts?: ArtifactStore
  /** L'état présent d'une session, que `read_conversation` pose en tête. */
  log?: EventLog
}

export interface McpToolContext {
  caller: McpCaller
  app: AppContext
  services: McpServices
  /** Abandonné quand le client annule ou ferme sa connexion. */
  signal: AbortSignal
  /**
   * Mode global : le projet de l'appel, tiré de son paramètre `project` et vérifié contre
   * le jeton par `globalVariant` (`global.ts`). Absent ailleurs, et quand l'outil s'en passe.
   */
  project?: string
}

/**
 * Pour quel appelant l'outil est déclaré. Un même nom a une définition par appelant : le
 * mode global a ses propres descriptions et son paramètre `project` (`global.ts`).
 */
export type McpMode = McpCaller['kind']

export interface McpTool<S extends z.ZodObject = z.ZodObject> {
  name: string
  description: string
  family: McpFamily
  /** `session` par défaut. */
  mode?: McpMode
  /**
   * Ce que la famille ne dit pas : un outil sans objet pour cet appelant (un fil libre,
   * une session de revue) n'est ni listé ni servi. Retiré plutôt que refusé à l'appel.
   */
  offered?: (caller: McpCaller, app: AppContext) => boolean
  /**
   * Ce que l'outil annonce à cet appelant, quand ce n'est pas tout à fait ce qu'il est :
   * un fil libre lit « tes fils libres » là où une session lit « ce projet », et ne voit
   * pas un paramètre dont une branche serait toujours un refus. Le schéma annoncé ne
   * sert qu'à la liste ; l'appel se valide toujours sur `schema`.
   */
  listedFor?: (caller: McpCaller) => { description?: string; schema?: z.ZodObject } | null
  /**
   * Le schéma annoncé, quand il ne se déduit pas de `schema` : celui d'une variante
   * globale, réécrit d'après l'outil de session (`globalVariant`).
   */
  inputSchema?: ListedTool['inputSchema']
  schema: S
  handler: (args: z.output<S>, ctx: McpToolContext) => Promise<McpToolResult> | McpToolResult
}

/**
 * Ce qu'un paramètre annonce au modèle, quand il accepte plus large que ce qu'il dit :
 * le schéma qu'annonçait l'ancien serveur MCP, que le portage a gardé (#359), sur un zod
 * qui laisse le handler refuser avec ses propres mots.
 */
const LISTED_AS = new WeakMap<z.core.$ZodType, z.core.JSONSchema.BaseSchema>()

export function listedAs<T extends z.ZodType>(schema: T, listed: z.core.JSONSchema.BaseSchema): T {
  LISTED_AS.set(schema, listed)
  return schema
}

/** Une session dans un projet : ni un fil libre, ni un jeton d'API. */
export const projectSession = (caller: McpCaller): boolean =>
  caller.kind === 'session' && caller.grant.scope.projectId !== null

/**
 * La session et son projet, pour un outil que `projectSession` réserve, ou le projet de
 * l'appel en mode global, sans session : tout autre appelant a été filtré avant le
 * handler, d'où l'exception plutôt qu'un refus.
 */
export function projectScope({ caller, project }: Pick<McpToolContext, 'caller' | 'project'>): { conversationId: string; projectId: string } {
  if (caller.kind === 'global' && project) return { conversationId: '', projectId: project }
  if (caller.kind !== 'session' || caller.grant.scope.projectId === null) throw new Error('Outil réservé aux sessions de projet.')
  return { conversationId: caller.grant.conversationId, projectId: caller.grant.scope.projectId }
}

/** Déclare un outil : l'identité, mais typée, pour que le handler lise ses arguments. */
export function defineTool<S extends z.ZodObject>(tool: McpTool<S>): McpTool<S> {
  return tool
}

export const toolText = (text: string, isError = false): McpToolResult =>
  isError ? { content: [{ type: 'text', text }], isError: true } : { content: [{ type: 'text', text }] }

/** Ce que `tools/list` annonce d'un outil. */
export type ListedTool = Tool

/** Les outils du serveur, filtrés par appelant et par famille. */
export class McpToolCatalog {
  private readonly byKey = new Map<string, McpTool>()

  constructor(tools: readonly McpTool[]) {
    for (const tool of tools) {
      const key = keyOf(tool.mode ?? 'session', tool.name)
      if (this.byKey.has(key)) throw new Error(`Outil MCP déclaré deux fois : ${tool.name}`)
      this.byKey.set(key, tool)
    }
  }

  /** L'outil, si les familles du jeton l'ouvrent et qu'il a un objet pour l'appelant. */
  get(name: string, caller: McpCaller, families: Set<McpFamily>, app: AppContext): McpTool | null {
    const tool = this.byKey.get(keyOf(caller.kind, name))
    return tool && opens(tool, caller, families, app) ? tool : null
  }

  offered(caller: McpCaller, families: Set<McpFamily>, app: AppContext): ListedTool[] {
    return [...this.byKey.values()]
      .filter((tool) => (tool.mode ?? 'session') === caller.kind && opens(tool, caller, families, app))
      .map((tool) => listed(tool, tool.listedFor?.(caller) ?? null))
  }

  async call(tool: McpTool, args: unknown, ctx: McpToolContext): Promise<McpToolResult> {
    const parsed = tool.schema.safeParse(args ?? {})
    if (!parsed.success) return toolText(`Arguments invalides pour ${tool.name} : ${z.prettifyError(parsed.error)}`, true)
    return tool.handler(parsed.data, ctx)
  }
}

/**
 * Les outils retirés (#792), avec ce qui les remplace : un agent lancé avec l'ancienne
 * liste qui les appelle encore reçoit de quoi corriger, pas un « inconnu ».
 */
const REMOVED_TOOLS: Record<string, string> = {
  update_cards: 'write_cards',
  create_card: 'write_cards',
  link_card: 'write_cards',
  relate_cards: 'write_cards',
  propose_cards: 'write_cards',
  add_card_note: 'write_cards',
  list_actions: 'manage_actions (type `list`)',
  register_action: 'manage_actions (type `command`)',
  schedule_task: 'manage_actions',
}

/** Le refus d'un nom que le catalogue ne sert pas, avec son remplaçant s'il a été retiré. */
export function unknownToolText(name: string): string {
  const instead = REMOVED_TOOLS[name]
  return instead ? `Outil retiré : ${name}. Utilise ${instead}.` : `Outil inconnu : ${name}`
}

const keyOf = (mode: McpMode, name: string) => `${mode}:${name}`

function opens(tool: McpTool, caller: McpCaller, families: Set<McpFamily>, app: AppContext): boolean {
  return families.has(tool.family) && (tool.offered?.(caller, app) ?? true)
}

/** Ce que `tools/list` annonce d'un outil, pour cet appelant. */
export function listed(tool: McpTool, variant: { description?: string; schema?: z.ZodObject } | null = null): ListedTool {
  return {
    name: tool.name,
    description: variant?.description ?? tool.description,
    inputSchema: (!variant?.schema && tool.inputSchema) || jsonSchemaOf(variant?.schema ?? tool.schema),
  }
}

/** Le schéma JSON d'un schéma zod, tel que le modèle le lit. */
export function jsonSchemaOf(schema: z.ZodObject): ListedTool['inputSchema'] {
  const { $schema: _, ...inputSchema } = z.toJSONSchema(schema, { io: 'input', override: plainJsonSchema })
  return { ...inputSchema, type: 'object' } as Tool['inputSchema']
}

/**
 * Retire du schéma ce que zod y ajoute sans que l'outil l'ait dit : les bornes d'un
 * entier sûr, et le détail des clés d'un objet libre. Le modèle lit le schéma que l'outil
 * a écrit, le même qu'annonçait l'ancien serveur MCP.
 */
function plainJsonSchema({ zodSchema, jsonSchema }: { zodSchema: z.core.$ZodTypes; jsonSchema: z.core.JSONSchema.BaseSchema }): void {
  if (jsonSchema.minimum === Number.MIN_SAFE_INTEGER) delete jsonSchema.minimum
  if (jsonSchema.maximum === Number.MAX_SAFE_INTEGER) delete jsonSchema.maximum
  if (zodSchema._zod.def.type === 'record') {
    delete jsonSchema.propertyNames
    delete jsonSchema.additionalProperties
  }
  // Un `catch` laisse au handler le refus d'une valeur absente : rien à annoncer par défaut.
  if (zodSchema._zod.def.type === 'catch') delete jsonSchema.default
  // Un `looseObject`, qui laisse au service le refus d'une clé de trop.
  const extra = jsonSchema.additionalProperties
  if (typeof extra === 'object' && Object.keys(extra).length === 0) delete jsonSchema.additionalProperties
  const listed = LISTED_AS.get(zodSchema)
  if (listed) {
    if (listed.type) delete jsonSchema.anyOf
    Object.assign(jsonSchema, listed)
  }
}

/** Le paramètre qui désigne une session, partagé par les outils des deux modes. */
export const SESSION_ID_DESCRIPTION = 'Identifiant de la session, tel que list_sessions, search_history ou start_session le rendent.'
