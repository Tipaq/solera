import { sql } from 'drizzle-orm'
import { z } from 'zod4'
import { allowedProjectIds } from '../http/v1/access.js'
import { jsonSchemaOf, listed, toolText, type ListedTool, type McpCaller, type McpTool, type McpToolContext } from './tools.js'

/**
 * Le mode global (`docs/mcp.md`) : un client hors session, derrière un jeton d'API de
 * portée `mcp`, au nom du compte du jeton. Le projet n'est plus un état du process qu'il
 * fallait sérialiser, comme dans l'ancien `.mjs` : c'est un paramètre de l'appel,
 * résolu et vérifié contre le jeton à chaque fois.
 */

export type GlobalCaller = Extract<McpCaller, { kind: 'global' }>

export interface VisibleProject {
  id: string
  name: string
  ownerId: string | null
}

/**
 * Les projets que le jeton atteint : ceux que son compte voit dans l'interface (les siens
 * et les partagés), bornés par la liste blanche du jeton s'il en a une. Les deux filtres
 * se composent, comme `loadProjectForToken` pour l'API : un compte emprunté ne s'élargit pas.
 */
export function visibleProjects(ctx: Pick<McpToolContext, 'app'>, caller: GlobalCaller): VisibleProject[] {
  const allowed = allowedProjectIds(caller.token)
  return ctx.app.db
    .all<VisibleProject>(sql`
      SELECT id, name, owner_id AS ownerId FROM projects
      WHERE archived_at IS NULL AND (owner_id = ${caller.user.id} OR visibility = 'shared')
      ORDER BY position, name`)
    .filter((row) => allowed.length === 0 || allowed.includes(row.id))
}

/** L'appelant global d'un outil que le catalogue ne sert qu'à lui. */
export function globalCaller(ctx: Pick<McpToolContext, 'caller'>): GlobalCaller {
  if (ctx.caller.kind !== 'global') throw new Error('Outil réservé au mode global.')
  return ctx.caller
}

/**
 * Le projet que `wanted` désigne parmi ceux du jeton, ou le refus à rendre. Par
 * identifiant, par nom exact, sinon par nom approchant s'il n'y en a qu'un : deviner
 * entre deux serait écrire dans le mauvais projet.
 */
export function resolveProject(ctx: Pick<McpToolContext, 'app' | 'caller'>, wanted: string): VisibleProject | { refusal: string } {
  const rows = visibleProjects(ctx, globalCaller(ctx))
  const lower = wanted.toLowerCase()
  let found = rows.filter((row) => row.id === wanted)
  if (found.length === 0) found = rows.filter((row) => row.name.toLowerCase() === lower)
  if (found.length === 0) found = rows.filter((row) => row.name.toLowerCase().includes(lower))
  if (found.length === 1) return found[0]!
  return {
    refusal:
      found.length === 0
        ? `Aucun projet « ${wanted} ». list_projects donne les noms et identifiants.`
        : `Plusieurs projets répondent à « ${wanted} » : ${found.map((row) => `${row.name} (${row.id})`).join(', ')}. Précise.`,
  }
}

const PROJECT_DESCRIPTION = 'Projet visé : son nom ou son identifiant, tels que list_projects les rend.'

/**
 * `required` pour ce qui vit dans un projet (le board, l'historique, un lancement) ;
 * `optional` pour ce qui a aussi un sens sans lui, et dit lequel (`omitted`) ; `none`
 * pour ce qui désigne une session, qui porte déjà son projet, ou ne regarde aucun projet.
 */
export type ProjectParam = 'required' | 'optional' | 'none'

export interface GlobalVariant<S extends z.ZodObject> {
  project: ProjectParam
  /** Ce que veut dire un `project` omis, quand il est facultatif. */
  omitted?: string
  /** La description, quand celle de la session parle de « ta » session ou de « cette conversation ». */
  description?: string
  /** Les paramètres que l'appelant global n'a pas : il n'est ni une session ni dans un projet. */
  drop?: (keyof S['shape'] & string)[]
  /** Les paramètres du seul mode global, annoncés en tête. */
  leading?: Record<string, z.ZodType>
  /** Les paramètres annoncés autrement, à leur place, ou à la fin s'ils n'existaient pas. */
  replace?: Record<string, z.ZodType>
  /** Requis en plus de ceux de la session, annoncés juste après `project`. */
  required?: string[]
  /**
   * L'outil écrit dans le projet là où l'interface exige d'en être propriétaire
   * (`assertOwner` des routes de consignes et de mémoire) : voir le projet, partagé, ne
   * suffit pas. Un `project` omis vise ce qui n'appartient qu'au compte, et passe.
   */
  writes?: boolean
  /** Le handler, quand celui de la session ne vaut pas tel quel sans session. */
  handler?: (args: z.output<S> & Record<string, unknown>, ctx: McpToolContext) => ReturnType<McpTool['handler']>
}

/**
 * L'outil de session tel que le mode global le sert : même nom, même famille, le
 * paramètre `project` en plus, et la description réécrite pour un appelant qui n'est pas
 * une session. Le projet est résolu parmi ceux du jeton avant le handler, qui le lit dans
 * `ctx.project` (`projectScope`, `performRequest`).
 */
export function globalVariant<S extends z.ZodObject>(base: McpTool<S>, options: GlobalVariant<S>): McpTool {
  const dropped = Object.fromEntries((options.drop ?? []).map((key) => [key, true])) as Record<string, true>
  const schema = (base.schema.omit(dropped) as z.ZodObject).extend({
    // Lu à la main : un `project` absent se refuse avec les mots de l'outil.
    project: z.string().optional(),
    ...options.leading,
    ...options.replace,
  })
  const handler = options.handler ?? (base.handler as NonNullable<GlobalVariant<S>['handler']>)
  return {
    name: base.name,
    family: base.family,
    mode: 'global',
    description: (options.description ?? base.description)
      .replaceAll('de ce projet', 'du projet visé')
      .replaceAll('dans ce projet', 'dans le projet visé')
      .replaceAll('ce projet', 'le projet visé'),
    inputSchema: announced(base, options),
    schema,
    handler: (parsed, ctx) => {
      const { project, ...args } = parsed as { project?: string } & Record<string, unknown>
      let scoped = ctx
      if (options.project !== 'none') {
        const wanted = project?.trim() ?? ''
        if (wanted) {
          const found = resolveProject(ctx, wanted)
          if ('refusal' in found) return toolText(found.refusal, true)
          if (options.writes && found.ownerId !== globalCaller(ctx).user.id) {
            return toolText(`Projet « ${found.name} » partagé : seul son propriétaire y écrit. Les lectures restent ouvertes.`, true)
          }
          scoped = { ...ctx, project: found.id }
        } else if (options.project === 'required') {
          return toolText("Le paramètre `project` est requis : le nom ou l'identifiant d'un projet, voir list_projects.", true)
        }
      }
      return handler(args as z.output<S> & Record<string, unknown>, scoped)
    },
  }
}

/** Le schéma annoncé, réécrit d'après celui de la session comme le faisait le `.mjs` (`forGlobal`). */
function announced<S extends z.ZodObject>(base: McpTool<S>, options: GlobalVariant<S>): ListedTool['inputSchema'] {
  const session = listed(base).inputSchema
  const json = (schema: z.ZodType) => jsonSchemaOf(z.object({ value: schema })).properties!.value!
  const drop = new Set<string>(options.drop ?? [])
  const properties: Record<string, JsonProperty> = Object.fromEntries(
    Object.entries(session.properties ?? {})
      .filter(([key]) => !drop.has(key))
      .map(([key, value]) => [key, options.replace?.[key] ? json(options.replace[key]) : outsideSession(key, value)]),
  )
  for (const [key, value] of Object.entries(options.replace ?? {})) if (!(key in properties)) properties[key] = json(value)
  const extra: Record<string, JsonProperty> = {}
  if (options.project === 'required') extra.project = { type: 'string', description: PROJECT_DESCRIPTION }
  if (options.project === 'optional') extra.project = { type: 'string', description: `${PROJECT_DESCRIPTION} ${options.omitted}` }
  for (const [key, value] of Object.entries(options.leading ?? {})) extra[key] = json(value)
  const required = [
    ...(options.project === 'required' ? ['project'] : []),
    ...(options.required ?? []),
    ...(session.required ?? []).filter((key) => !drop.has(key)),
  ]
  const { required: _, ...rest } = session
  return { ...rest, properties: { ...extra, ...properties }, ...(required.length > 0 ? { required } : {}) }
}

type JsonProperty = NonNullable<ListedTool['inputSchema']['properties']>[string]

/** Hors session, « le tien » ne désigne aucun CLI ni aucun arbre. */
function outsideSession(key: string, value: JsonProperty): JsonProperty {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || typeof value.description !== 'string') return value
  if (key === 'agent') {
    return { ...value, description: value.description.replace('Omettre pour le même que le tien.', 'Omettre pour Claude.') }
  }
  if (key === 'worktree') {
    return {
      ...value,
      description: value.description
        .replace('Omettre pour le même arbre que toi. `@root` pour la racine du projet.', 'Omettre pour la racine du projet.')
        .replace(' : à préférer pour un travail sans rapport avec le tien, pour que vos modifications ne se mêlent pas', ''),
    }
  }
  return value
}
