import { sql, type SQL } from 'drizzle-orm'
import { z } from 'zod4'
import type { Db } from '@solera/db'
import { sessionReference } from '@solera/protocol'
import { globalVariant } from '../mcp/global.js'
import { defineTool, listedAs, projectScope, projectSession, toolText } from '../mcp/tools.js'

/**
 * `search_history` et `read_conversation`, servis par le serveur (ADR 0004) : mêmes noms,
 * paramètres et textes que l'ancien serveur MCP, sur des requêtes bornées.
 */

/** Au-delà, le fil ne tient plus dans un contexte sans en chasser le travail en cours. */
export const MAX_THREAD_CHARS = 20000

/**
 * Part du budget qu'un seul message peut prendre. Un quart : une session de
 * vérification tient parfois toute entière dans son dernier message, et un plafond
 * serré coupait exactement la conclusion qu'on venait chercher.
 */
const MAX_MESSAGE_CHARS = Math.floor(MAX_THREAD_CHARS / 4)

/**
 * Messages lus depuis la fin du fil. Un message pèse au moins quelques caractères :
 * au-delà, le budget est épuisé bien avant, et le reste ne se compte plus qu'en nombre.
 */
const TAIL_ROWS = 500

/** Un entier tel que l'ancien serveur MCP l'annonçait, qui retombe sur son défaut s'il n'en est pas un. */
const integer = (description: string) => listedAs(z.number().describe(description), { type: 'integer' }).optional()

/** Coupé à `max`, la coupure dite : un extrait de fil, pas un titre. */
export const clipped = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}\n[...]` : text)

const asDate = (ts: number) => new Date(ts).toISOString().slice(0, 10)

/** L'identifiant nu, que l'agent l'ait recopié tel quel ou sous sa forme de référence. */
export const sessionId = (value: string) => value.trim().replace(/^session:/i, '')

/**
 * Traduit une saisie libre en requête FTS5, chaque terme cité. Pas de préfixe sur le
 * dernier, contrairement à la recherche de l'interface (`search/search-messages.ts`) : la
 * requête arrive complète, personne n'est en train de la taper.
 */
function toMatchQuery(input: string): string {
  return input
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((term) => `"${term.replaceAll('"', '""')}"`)
    .join(' ')
}

interface SearchRow {
  id: string
  title: string
  agent: string
  ts: number
  excerpt: string
}

/**
 * Conversations du projet dont un message contient la requête. Seul le message le mieux
 * classé de chacune est gardé, l'agent cherchant une conversation à ouvrir : d'où la
 * marge sur la limite SQL.
 */
function searchHistory(db: Db, scope: { projectId: string; conversationId: string }, query: string, limit: number): SearchRow[] {
  const match = toMatchQuery(query)
  if (!match) return []
  const rows = db.all<SearchRow>(sql`
    SELECT m.conversation_id AS id, c.title AS title, c.agent AS agent, m.ts AS ts,
           snippet(search_messages, 0, '', '', '...', 15) AS excerpt
    FROM search_messages AS m
    JOIN conversations AS c ON c.id = m.conversation_id
    WHERE search_messages MATCH ${match}
      AND c.project_id = ${scope.projectId}
      AND c.id != ${scope.conversationId}
      AND c.archived_at IS NULL
    ORDER BY bm25(search_messages)
    LIMIT ${limit * 5}`)
  const best = new Map<string, SearchRow>()
  for (const row of rows) {
    if (!best.has(row.id)) best.set(row.id, row)
    if (best.size >= limit) break
  }
  return [...best.values()]
}

function renderSearch(query: string, results: SearchRow[]): string {
  if (results.length === 0) return `Aucune conversation de ce projet ne contient « ${query} ».`
  const lines = results.map(
    (row) => `- ${row.id} | ${sessionReference(row.id)} | ${row.agent} | échange du ${asDate(row.ts)} | ${row.title}\n  ${row.excerpt}`,
  )
  return `${results.length} conversation(s) pour « ${query} » :\n${lines.join('\n')}`
}

export const searchHistoryTool = defineTool({
  name: 'search_history',
  description:
    "Cherche dans les conversations passées de ce projet sur Solera, celles menées avec ce CLI comme avec les autres. Rend une liste de conversations avec un extrait, pas leur contenu : utiliser read_conversation ensuite pour en lire une. Appelle cet outil avant de conclure qu'un sujet est neuf, quand une décision semble avoir déjà été prise, quand un bug ressemble à du déjà-vu, ou quand l'utilisateur fait référence à un travail antérieur.",
  family: 'soleraMcp',
  offered: projectSession,
  schema: z.object({
    query: z.string().describe('Mots à chercher. Recherche plein texte sur le corps des messages.'),
    limit: integer('Nombre maximum de conversations rendues. 10 par défaut, 50 au plus.'),
  }),
  handler: (args, ctx) => {
    if (!args.query.trim()) return toolText('Le paramètre `query` est requis.', true)
    const asked = Number.isInteger(args.limit) ? args.limit! : 10
    const limit = Math.min(Math.max(asked, 1), 50)
    return toolText(renderSearch(args.query, searchHistory(ctx.app.db, projectScope(ctx), args.query, limit)))
  },
})

interface Message {
  seq: number
  role: string
  text: string | null
}

export interface ThreadConversation {
  id: string
  title: string
  agent: string
  createdAt: number
}

/** Les messages du fil, appels d'outils et sous-agents exclus, comme l'index de recherche. */
const MESSAGE_FILTER = (id: string, before: number | null): SQL => sql`
  event.conversation_id = ${id}
  AND event.type = 'message.completed'
  AND block.value ->> '$.type' = 'text'
  AND coalesce(event.payload ->> '$.parentToolCallId', '') = ''
  AND (${before} IS NULL OR event.seq < ${before})`

function messages(db: Db, id: string, before: number | null, order: 'ASC' | 'DESC', limit: number): Message[] {
  return db.all<Message>(sql`
    SELECT event.seq AS seq, event.payload ->> '$.role' AS role,
           group_concat(block.value ->> '$.text', char(10)) AS text
    FROM events AS event, json_each(event.payload ->> '$.blocks') AS block
    WHERE ${MESSAGE_FILTER(id, before)}
    GROUP BY event.seq
    ORDER BY event.seq ${sql.raw(order)}
    LIMIT ${limit}`)
}

/**
 * Ce que le rendu lit du fil : son premier message, les derniers, et combien il en a. Lu
 * depuis la fin et borné ; le compte et le premier message ne coûtent une requête de plus
 * que pour un fil plus long que la borne.
 */
function threadSlice(db: Db, id: string, before: number | null) {
  const recent = messages(db, id, before, 'DESC', TAIL_ROWS).reverse()
  if (recent.length < TAIL_ROWS) return { first: recent[0] ?? null, recent, total: recent.length }
  const total =
    db.get<{ total: number }>(sql`
      SELECT count(DISTINCT event.seq) AS total
      FROM events AS event, json_each(event.payload ->> '$.blocks') AS block
      WHERE ${MESSAGE_FILTER(id, before)}`)?.total ?? recent.length
  return { first: messages(db, id, before, 'ASC', 1)[0] ?? null, recent, total }
}

const block = (role: string, body: string) => `## ${role === 'user' ? 'Utilisateur' : 'Agent'}\n${body}`

/**
 * Remplit un budget en partant de la fin, sans casser l'ordre chronologique. Un message
 * seul plus gros que le budget entier est rendu quand même, tronqué.
 */
function fillFromEnd(list: Message[], budget: number) {
  const kept: (Message & { body: string })[] = []
  let total = 0
  for (let i = list.length - 1; i >= 0; i--) {
    const body = clipped(list[i]!.text ?? '', MAX_MESSAGE_CHARS)
    if (total + body.length > budget && kept.length > 0) break
    total += body.length
    kept.unshift({ ...list[i]!, body })
  }
  return kept
}

/**
 * Le fil, ou ce qui en tient dans le budget : la demande et la fin, le milieu sacrifié
 * en disant combien de messages manquent et par où les reprendre. Le curseur est le
 * numéro de message, stable quand le fil continue.
 */
export function renderThread(db: Db, conversation: ThreadConversation, before: number | null): string {
  const header = `${conversation.title} | ${sessionReference(conversation.id)} (${conversation.agent}, ouverte le ${asDate(conversation.createdAt)})`
  const { first, recent, total } = threadSlice(db, conversation.id, before)
  if (total === 0) {
    const empty = before === null || messages(db, conversation.id, null, 'DESC', 1).length === 0
    return empty ? `${header}\n\nAucun message dans ce fil.` : `${header}\n\nAucun message avant ${before} dans ce fil.`
  }

  // La demande n'est reprise qu'à la première lecture : en remontant le fil, l'appelant l'a déjà.
  const head = before === null && first?.role === 'user' ? first : null
  const rest = head && recent[0]?.seq === head.seq ? recent.slice(1) : recent
  const restCount = total - (head ? 1 : 0)
  const headBody = head ? clipped(head.text ?? '', MAX_MESSAGE_CHARS) : ''
  const tail = fillFromEnd(rest, MAX_THREAD_CHARS - headBody.length)

  const parts = head ? [block(head.role, headBody)] : []
  const elided = restCount - tail.length
  if (elided > 0) {
    parts.push(`[${elided} message(s) élidés. Rappeler read_conversation avec before=${tail[0]!.seq} pour lire ce qui précède.]`)
  }
  for (const message of tail) parts.push(block(message.role, message.body))
  return `${header}\n\n${parts.join('\n\n')}`
}

export const readConversationTool = defineTool({
  name: 'read_conversation',
  description:
    "Lit le fil d'une conversation passée de ce projet, identifiée par le `id` rendu par search_history. Rend les messages de l'utilisateur et de l'agent, sans les appels d'outils. D'un fil trop long pour tenir d'un coup, rend la demande initiale et la fin, en annonçant combien de messages ont été élidés et comment les lire.",
  family: 'soleraMcp',
  offered: projectSession,
  schema: z.object({
    id: z.string().describe('Identifiant rendu par search_history ou list_sessions, nu ou sous sa forme session:<id>.'),
    before: integer(
      "Remonte dans le fil : rend la tranche qui précède ce numéro de message, tel qu'annoncé par un appel précédent. Omettre pour lire la demande et la fin.",
    ),
  }),
  handler: (args, ctx) => {
    const { projectId } = projectScope(ctx)
    const id = sessionId(args.id)
    // Le projet est vérifié ici et pas seulement à la recherche : rien n'empêche l'agent de fabriquer un identifiant.
    const conversation = id
      ? ctx.app.db.get<ThreadConversation>(sql`
          SELECT id, title, agent, created_at AS createdAt FROM conversations
          WHERE id = ${id} AND project_id IS ${projectId}`)
      : undefined
    if (!conversation) return toolText(`Aucune conversation « ${id} » dans ce projet.`, true)
    return toolText(renderThread(ctx.app.db, conversation, Number.isInteger(args.before) ? args.before! : null))
  },
})

export const CONVERSATION_READ_TOOLS = [searchHistoryTool, readConversationTool]

export const searchHistoryGlobalTool = globalVariant(searchHistoryTool, { project: 'required' })
