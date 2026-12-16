import { sql } from 'drizzle-orm'
import { z } from 'zod4'
import type { Db } from '@solera/db'
import { sessionReference } from '@solera/protocol'
import { gitResult } from '../git/exec.js'
import { allowedProjectIds } from '../http/v1/access.js'
import { globalCaller, globalVariant, visibleProjects } from '../mcp/global.js'
import { performRequest } from '../mcp/requests.js'
import { defineTool, listedAs, projectScope, projectSession, toolText, type McpMode, type McpToolContext } from '../mcp/tools.js'
import { ago } from '../text.js'
import { describeActivity, isWorking, WORKING_SQL, type Activity } from './activity-text.js'

/**
 * Ce que font les autres sessions du projet, servi par le serveur (ADR 0004) : un seul
 * outil, `list_sessions`, avec trois autres regards sur les mêmes lignes : `file` (qui a
 * modifié ce fichier), `count` (combien travaillent sur l'instance) et `worktrees` (les
 * arbres du projet, avec ou sans session).
 */

/**
 * La seule fenêtre de l'outil : « récemment » pour les sessions comme pour les éditions.
 * Assez large pour qu'une modification non commitée, qui reste dans l'arbre après la fin
 * de la session qui l'a faite, s'explique encore ; les sessions qui travaillent sortent
 * quelle que soit la fenêtre.
 */
const RECENT_MINUTES = 120

/** Plafond de `list_sessions`. */
const SESSION_LIMIT = 50

/** Plafond de couples session-fichier rendus, annoncé quand il mord. */
const EDIT_ROW_LIMIT = 40

/** Au-delà, la liste de fichiers d'une seule session noie les autres. */
const FILES_PER_SESSION = 8

const WEEK_MINUTES = 60 * 24 * 7

/** Un entier tel que l'ancien serveur MCP l'annonçait, qui retombe sur son défaut s'il n'en est pas un. */
const integer = (description: string) => listedAs(z.number().describe(description), { type: 'integer' }).optional()

/** Une fenêtre en minutes, entre une minute et une semaine. */
const window = (asked: number | undefined, fallback: number) =>
  Math.min(Math.max(Number.isInteger(asked) ? asked! : fallback, 1), WEEK_MINUTES)

interface SessionRow extends Activity {
  id: string
  title: string
  agent: string
  updatedAt: number
  worktree: string | null
  projectName: string | null
  path: string | null
}

interface SessionScope {
  projectIds: string[]
  /** Le compte dont les fils libres s'ajoutent, ou null. */
  freeThreadsOf: string | null
  /** Le projet de l'appel, que `file`, `worktrees` et le décompte regardent ; null pour tous les projets d'un compte. */
  here: string | null
  /** La session qui demande, exclue ; vide hors session. */
  conversationId: string
}

/**
 * Conversations des projets visés qui travaillent, plus celles vues récemment : celles qui
 * travaillent sortent quelle que soit la fenêtre.
 */
function listSessions(db: Db, scope: SessionScope, withinMinutes: number): SessionRow[] {
  return db.all<SessionRow>(sql`
    SELECT c.id AS id, c.title AS title, c.agent AS agent, c.status AS status,
           c.background_count AS background, c.loop_count AS loops, c.updated_at AS updatedAt,
           w.name AS worktree, p.name AS projectName, coalesce(w.path, p.workspace_path) AS path
    FROM conversations AS c
    LEFT JOIN projects AS p ON p.id = c.project_id
    LEFT JOIN worktrees AS w ON w.id = c.worktree_id
    WHERE (c.project_id IN (SELECT value FROM json_each(${JSON.stringify(scope.projectIds)}))
           OR (c.project_id IS NULL AND c.user_id = ${scope.freeThreadsOf}))
      AND c.id != ${scope.conversationId}
      AND c.archived_at IS NULL
      AND (${WORKING_SQL} OR c.updated_at >= ${Date.now() - withinMinutes * 60_000})
    ORDER BY c.updated_at DESC
    LIMIT ${SESSION_LIMIT}`)
}

/**
 * Branche et nombre de fichiers modifiés d'un arbre, ou null si git ne répond pas. Lu
 * sur le disque à l'appel : c'est justement quand une session a changé de branche sous
 * une autre que le journal ne le dit pas. Un appel par arbre distinct, en parallèle.
 */
async function gitState(path: string): Promise<{ branch: string; dirty: number } | null> {
  const { code, stdout } = await gitResult(path, ['status', '--porcelain=v1', '--branch'], { timeout: 3000 })
  if (code !== 0) return null
  const [head = '', ...files] = stdout.split('\n').filter(Boolean)
  const branch = head.startsWith('## HEAD (no branch)')
    ? 'HEAD détachée'
    : head.replace(/^## (No commits yet on )?/, '').split('...')[0]!.split(' ')[0]!
  return { branch, dirty: files.length }
}

/**
 * `session` pour les autres conversations du projet d'une session, `project` pour celles
 * d'un projet vu de l'extérieur, `everywhere` pour tous les projets d'un compte.
 */
type SessionsView = 'session' | 'project' | 'everywhere'

async function renderSessions(rows: SessionRow[], withinMinutes: number, view: SessionsView = 'session'): Promise<string> {
  if (rows.length === 0) {
    return view === 'everywhere'
      ? `Aucune session de tes projets n'a travaillé dans les ${withinMinutes} dernières minutes.`
      : `Aucune ${view === 'session' ? 'autre ' : ''}session de ce projet n'a travaillé dans les ${withinMinutes} dernières minutes.`
  }
  const paths = [...new Set(rows.flatMap((row) => (row.path ? [row.path] : [])))]
  const states = new Map(await Promise.all(paths.map(async (path) => [path, await gitState(path)] as const)))
  const lines = rows.map((row) => {
    const where = !row.projectName
      ? 'session libre'
      : `${view === 'everywhere' ? `projet ${row.projectName}, ` : ''}${row.worktree ? `worktree ${row.worktree}` : 'racine du projet'}`
    const git = row.path ? states.get(row.path) : null
    const tree = git ? `, branche ${git.branch}${git.dirty > 0 ? `, ${git.dirty} fichier(s) modifié(s)` : ''}` : ''
    return `- ${row.id} | ${sessionReference(row.id)} | ${row.agent} | ${describeActivity(row)} | ${where}${tree} | ${ago(row.updatedAt)}\n  ${row.title}`
  })
  return `${rows.length} session(s), fenêtre de ${withinMinutes} min :\n${lines.join('\n')}`
}

const listSessionsSchema = z.object({
  within_minutes: integer(
    "Fenêtre de « récemment », en minutes, pour les sessions comme pour les modifications de fichiers. 120 par défaut. Les sessions qui travaillent en ce moment sont rendues quelle que soit la fenêtre.",
  ),
  file: z
    .string()
    .describe(
      "Chemin d'un fichier, relatif au répertoire de travail : dit quelle autre session de cet arbre l'a modifié, et ce qu'elle fait maintenant. À défaut de correspondance exacte, un fichier de même nom ailleurs est rendu, avec son chemin réel. `*` pour tous les fichiers récemment modifiés par les autres sessions du même arbre.",
    )
    .optional(),
  count: z
    .boolean()
    .describe(
      "Ne rendre que des nombres, sur toute l'instance et non sur le seul projet : combien de sessions travaillent. Sert à décider s'il est sûr de redémarrer le service Solera, ce qui tue tous les process CLI en cours, y compris celui de cette session.",
    )
    .optional(),
  worktrees: z
    .boolean()
    .describe(
      "Rendre les worktrees du projet plutôt que les sessions, y compris ceux créés hors de Solera et ceux sans session : leur état par rapport à la branche par défaut (non commité, à fusionner, fusionné, sans travail encore, introuvable, illisible) et les sessions qui y travaillent. Sert avant create_worktree, pour reprendre un arbre existant.",
    )
    .optional(),
})

type ListSessionsArgs = z.output<typeof listSessionsSchema>

/** Un seul regard par appel : les trois modes ne se combinent pas. */
function listSessionsMode(args: ListSessionsArgs): 'sessions' | 'file' | 'count' | 'worktrees' | string {
  const asked = [args.file?.trim() ? 'file' : null, args.count ? 'count' : null, args.worktrees ? 'worktrees' : null].filter(Boolean)
  if (asked.length > 1) return `Les paramètres ${asked.map((name) => `\`${name}\``).join(', ')} ne se combinent pas : un regard par appel.`
  return asked[0] ?? 'sessions'
}

/**
 * La description de `list_sessions`, une phrase après l'autre : ce que les deux modes disent
 * pareil est écrit une fois, ce qui tient à l'appelant (une session de ce projet, ou un
 * client qui voit tous les projets du jeton) est choisi ici.
 */
function describeListSessions(mode: McpMode): string {
  const global = mode === 'global'
  return [
    global
      ? "Liste les sessions qui travaillent en ce moment, et celles qui ont travaillé récemment, dans un projet ou dans tous les tiens, avec leur état (une session qui « attend une réponse » attend la tienne : read_conversation dit laquelle), leur worktree et sa branche."
      : 'Liste les sessions de ce projet qui travaillent en ce moment, et celles qui ont travaillé récemment, avec leur worktree, la branche où il se trouve et son nombre de fichiers modifiés.',
    global
      ? "Appelle cet outil pour savoir où en est le travail, et avant de lancer une session sur un chantier qu'une autre tient peut-être déjà."
      : "Appelle cet outil avant d'ouvrir un chantier, pour vérifier qu'une autre session n'est pas déjà dessus, et avant toute manipulation de l'arbre de travail git : une autre session peut l'avoir laissé sur sa propre branche.",
    global
      ? 'Avec `file`, dit quelle session a modifié un fichier du projet ;'
      : "Avec `file`, dit qui a modifié un fichier : appelle-le quand tu trouves dans l'arbre des modifications que tu n'as pas faites, avant de les annuler ou de les contourner, car elles viennent souvent d'une session qui travaille encore sur le même arbre.",
    global
      ? 'avec `worktrees`, les arbres du projet plutôt que les sessions ; avec `count`, un décompte sur toute l\'instance.'
      : 'Avec `worktrees`, les arbres du projet plutôt que les sessions ; avec `count`, un décompte sur toute l\'instance.',
  ].join(' ')
}

export const listSessionsTool = defineTool({
  name: 'list_sessions',
  description: describeListSessions('session'),
  family: 'soleraMcp',
  offered: projectSession,
  schema: listSessionsSchema,
  handler: (args, ctx) => {
    const { projectId, conversationId } = projectScope(ctx)
    return runListSessions(args, ctx, { projectIds: [projectId], here: projectId, freeThreadsOf: null, conversationId }, 'session')
  },
})

async function runListSessions(args: ListSessionsArgs, ctx: McpToolContext, scope: SessionScope, view: SessionsView) {
  const mode = listSessionsMode(args)
  const within = window(args.within_minutes, RECENT_MINUTES)
  const { db } = ctx.app
  switch (mode) {
    case 'sessions':
      return toolText(await renderSessions(listSessions(db, scope, within), within, view))
    case 'file': {
      if (!scope.here) return toolText('Le paramètre `project` est requis avec `file`.', true)
      const edits = { projectId: scope.here, conversationId: scope.conversationId }
      const asked = args.file!.trim()
      const path = asked === '*' ? null : asked.replace(/^\.\//, '')
      let rows = queryEdits(db, edits, { path, byName: false, withinMinutes: within })
      // Repli et non cumul : tant qu'un chemin exact répond, un homonyme ailleurs n'est que du bruit.
      if (rows.length === 0 && path) rows = queryEdits(db, edits, { path: path.split('/').pop()!, byName: true, withinMinutes: within })
      const older = rows.length === 0 ? oldestOutsideWindow(db, edits, { path, byName: false, withinMinutes: within }) : null
      return toolText(renderFileEdits(rows, path, within, older))
    }
    case 'count':
      return toolText(renderCount(countActiveSessions(db, { projectId: scope.here, conversationId: scope.conversationId })))
    case 'worktrees':
      if (!scope.here) return toolText('Le paramètre `project` est requis avec `worktrees`.', true)
      return performRequest(ctx, 'list_worktrees', {})
    default:
      return toolText(mode, true)
  }
}

/**
 * En mode global sans `project`, tous les projets du compte, et ses fils libres quand
 * aucune liste blanche ne borne le jeton : la même règle que `loadTaskForToken`.
 */
export const listSessionsGlobalTool = globalVariant(listSessionsTool, {
  project: 'optional',
  omitted: 'Omettre pour tous tes projets ; `file` et `worktrees` demandent un projet.',
  description: describeListSessions('global'),
  handler: async (args, ctx) => {
    const caller = globalCaller(ctx)
    const scope: SessionScope = ctx.project
      ? { projectIds: [ctx.project], here: ctx.project, freeThreadsOf: null, conversationId: '' }
      : {
          projectIds: visibleProjects(ctx, caller).map((row) => row.id),
          here: null,
          freeThreadsOf: allowedProjectIds(caller.token).length === 0 ? caller.user.id : null,
          conversationId: '',
        }
    return runListSessions(args, ctx, scope, ctx.project ? 'project' : 'everywhere')
  },
})

interface EditRow extends Activity {
  id: string
  title: string
  agent: string
  worktree: string | null
  path: string
  action: string
  ts: number
  edits: number
}

interface EditQuery {
  /** Le chemin cherché, ou null pour tous les fichiers. */
  path: string | null
  /** `path` n'est qu'un nom de fichier, cherché dans tout l'arbre. */
  byName: boolean
  withinMinutes: number
}

/**
 * Les éditions des autres sessions du même arbre : deux worktrees éditent le même
 * chemin relatif sans jamais se marcher dessus. `IS` et non `=` : le worktree nul, la
 * racine du projet, est le cas le plus courant. Une conversation inconnue n'a pas
 * d'arbre, et ne filtre pas.
 */
function editFilter(db: Db, scope: { projectId: string; conversationId: string }, query: EditQuery, older: boolean) {
  const mine = db.get<{ worktreeId: string | null }>(sql`SELECT worktree_id AS worktreeId FROM conversations WHERE id = ${scope.conversationId}`)
  const since = Date.now() - query.withinMinutes * 60_000
  return sql.join(
    [
      sql`e.type = 'file.edited'`,
      sql`c.project_id = ${scope.projectId}`,
      sql`c.id != ${scope.conversationId}`,
      mine ? sql`c.worktree_id IS ${mine.worktreeId}` : null,
      older ? sql`e.ts < ${since}` : sql`e.ts >= ${since}`,
      query.path === null
        ? null
        : query.byName
          ? sql`e.payload ->> '$.path' LIKE '%/' || ${query.path}`
          : sql`e.payload ->> '$.path' = ${query.path}`,
    ].filter((part) => part !== null),
    sql` AND `,
  )
}

function queryEdits(db: Db, scope: { projectId: string; conversationId: string }, query: EditQuery): EditRow[] {
  // Regroupé sur les expressions et non sur les alias : `worktrees.path` et `events.ts`
  // l'emporteraient sur les alias de sortie.
  return db.all<EditRow>(sql`
    SELECT e.conversation_id AS id, c.title AS title, c.agent AS agent, c.status AS status,
           c.background_count AS background, c.loop_count AS loops, w.name AS worktree,
           e.payload ->> '$.path' AS path, e.payload ->> '$.action' AS action,
           max(e.ts) AS ts, count(*) AS edits
    FROM events AS e
    JOIN conversations AS c ON c.id = e.conversation_id
    LEFT JOIN worktrees AS w ON w.id = c.worktree_id
    WHERE ${editFilter(db, scope, query, false)}
    GROUP BY e.conversation_id, e.payload ->> '$.path'
    ORDER BY max(e.ts) DESC
    LIMIT ${EDIT_ROW_LIMIT}`)
}

/**
 * La modification la plus récente hors fenêtre, pour qu'une réponse vide dise s'il y a
 * quelque chose à aller chercher plutôt que de se lire « personne n'y a touché ».
 */
function oldestOutsideWindow(db: Db, scope: { projectId: string; conversationId: string }, query: EditQuery): number | null {
  return db.get<{ ts: number | null }>(sql`
    SELECT max(e.ts) AS ts FROM events AS e
    JOIN conversations AS c ON c.id = e.conversation_id
    WHERE ${editFilter(db, scope, query, true)}`)?.ts ?? null
}

const ACTION_LABELS: Record<string, string> = { created: 'créé', modified: 'modifié', deleted: 'supprimé' }

/**
 * Une conclusion en tête plutôt qu'une table : l'appelant doit décider d'attendre ou de
 * passer. Sur un chemin, une ligne par session qui y a touché ; sans chemin, une par
 * session, avec ses fichiers.
 */
function renderFileEdits(rows: EditRow[], path: string | null, withinMinutes: number, older: number | null) {
  if (rows.length === 0) {
    const scope = path ? `n'a touché à « ${path} »` : `n'a modifié de fichier`
    const head = `Aucune autre session de cet arbre de travail ${scope} dans les ${withinMinutes} dernières minutes.`
    return older === null
      ? `${head} Rien de plus ancien non plus.`
      : `${head} La dernière fois remonte à ${ago(older)} : rappeler avec une fenêtre plus large pour la voir.`
  }
  const busy = rows.filter(isWorking)
  const lead =
    busy.length > 0
      ? `Attention, ${busy.length} de ces sessions travaillent encore : attendre peut valoir mieux qu'annuler leurs modifications.`
      : 'Aucune de ces sessions ne travaille plus : leurs modifications sont figées.'
  const lines = path ? renderByFile(rows) : renderBySession(rows)
  const capped = rows.length >= EDIT_ROW_LIMIT ? `\n\n[Liste plafonnée à ${EDIT_ROW_LIMIT} couples session-fichier : il peut en manquer.]` : ''
  return `${lead}\n\n${lines.join('\n')}${capped}`
}

const whereOf = (row: { worktree: string | null }) => (row.worktree ? `worktree ${row.worktree}` : 'racine du projet')

function renderByFile(rows: EditRow[]) {
  return rows.map((row) => {
    const times = row.edits > 1 ? ` (${row.edits} fois)` : ''
    return `- ${row.path} | ${ACTION_LABELS[row.action] ?? row.action}${times} | ${ago(row.ts)}\n  par ${row.id} (${row.agent}, ${describeActivity(row)}, ${whereOf(row)})\n  ${row.title}`
  })
}

function renderBySession(rows: EditRow[]) {
  const sessions = new Map<string, { head: EditRow; files: EditRow[] }>()
  for (const row of rows) {
    const found = sessions.get(row.id)
    if (found) found.files.push(row)
    else sessions.set(row.id, { head: row, files: [row] })
  }
  return [...sessions.values()].map(({ head, files }) => {
    // Par nombre d'éditions : le fichier le plus remué est celui où une collision est la plus probable.
    const sorted = [...files].sort((a, b) => b.edits - a.edits)
    const shown = sorted.slice(0, FILES_PER_SESSION).map((file) => `${file.path}${file.edits > 1 ? ` (${file.edits}×)` : ''}`)
    const rest = sorted.length - shown.length
    const tail = rest > 0 ? `, et ${rest} autre(s)` : ''
    return `- ${head.id} (${head.agent}, ${describeActivity(head)}, ${whereOf(head)}), ${ago(head.ts)}\n  ${head.title}\n  ${files.length} fichier(s) : ${shown.join(', ')}${tail}`
  })
}

/**
 * Décompte sur toute l'instance, pour la seule question qui justifie d'en sortir :
 * peut-on redémarrer le service. Des nombres et rien d'autre.
 */
function countActiveSessions(db: Db, scope: { projectId: string | null; conversationId: string }) {
  const row = db.get<{ working: number | null; here: number | null; awaiting: number | null; oldest: number | null }>(sql`
    SELECT sum(CASE WHEN ${WORKING_SQL} THEN 1 ELSE 0 END) AS working,
           sum(CASE WHEN ${WORKING_SQL} AND c.project_id = ${scope.projectId} THEN 1 ELSE 0 END) AS here,
           sum(CASE WHEN c.status = 'awaiting_input' THEN 1 ELSE 0 END) AS awaiting,
           min(CASE WHEN ${WORKING_SQL} THEN c.updated_at END) AS oldest
    FROM conversations AS c
    WHERE c.archived_at IS NULL`)
  const self = db.get(sql`SELECT 1 AS yes FROM conversations AS c WHERE c.id = ${scope.conversationId} AND ${WORKING_SQL}`)
  return {
    working: row?.working ?? 0,
    here: row?.here ?? 0,
    awaiting: row?.awaiting ?? 0,
    oldest: row?.oldest ?? null,
    includesSelf: Boolean(self),
  }
}

function renderCount(state: ReturnType<typeof countActiveSessions>): string {
  if (state.working === 0) {
    const suffix = state.awaiting > 0 ? ` ${state.awaiting} attend(ent) une réponse : un redémarrage expirera ces sollicitations.` : ''
    return `Aucune session ne travaille sur l'instance.${suffix}`
  }
  const parts = [`${state.working} session(s) travaillent sur l'instance`]
  if (state.here > 0) parts.push(`dont ${state.here} dans ce projet`)
  if (state.includesSelf) parts.push('dont celle-ci')
  if (state.oldest !== null) parts.push(`la plus ancienne active depuis ${ago(state.oldest)}`)
  const awaiting =
    state.awaiting > 0 ? ` ${state.awaiting} autre(s) attend(ent) une réponse : un redémarrage expirera ces sollicitations.` : ''
  return `${parts.join(', ')}. Un redémarrage du service les coupe toutes.${awaiting}`
}

export const SESSION_READ_TOOLS = [listSessionsTool]
