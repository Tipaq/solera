import { sql } from 'drizzle-orm'
import { z } from 'zod4'
import type { TaskPendingDto } from '@solera/protocol'
import { presentOf } from '../http/v1/task-view.js'
import { allowedProjectIds } from '../http/v1/access.js'
import { globalCaller, globalVariant, visibleProjects } from '../mcp/global.js'
import { defineTool, listedAs, projectScope, projectSession, SESSION_ID_DESCRIPTION, toolText, type McpMode, type McpToolContext } from '../mcp/tools.js'
import { describeActivity, isWorking } from '../sessions/activity-text.js'
import { ago } from '../text.js'
import { clipped, renderThread, sessionId, type ThreadConversation } from './read-mcp-tools.js'

/**
 * `read_conversation`, une seule définition pour les deux modes : l'état de la session en
 * tête, sollicitation ouverte comprise, puis le fil ; `wait_seconds` attend d'abord la fin
 * de son tour. C'est par là qu'on lit la réponse d'une session qu'on a lancée ou à qui on
 * a écrit. Ne diffèrent que les sessions visibles (celles du projet de l'appelant, ou celles
 * du jeton), la description, et l'aide à répondre, que seul le mode global peut suivre.
 */

/** Plus long qu'un tour de parole, plus court que le délai d'une requête HTTP d'un client. */
export const MAX_WAIT_SECONDS = 100

/**
 * Un message vient souvent d'être envoyé : le statut ne passe à `running` qu'après un
 * court délai, et rendre tout de suite « au repos » ferait rater le tour entier.
 */
const GRACE_MS = 3000

interface SessionRow extends ThreadConversation {
  projectId: string | null
  userId: string
  status: string
  background: number
  loops: number
  updatedAt: number
  worktree: string | null
}

/**
 * Une session que l'appelant peut lire, ou null : celle de son projet pour une session ; pour
 * un jeton, dans un projet qu'il atteint, ou un fil libre du compte quand aucune liste blanche
 * ne le borne. Lire ne demande pas qu'elle
 * soit au compte : un projet partagé se lit à plusieurs.
 */
function visibleSession(ctx: McpToolContext, id: string): SessionRow | null {
  const row = ctx.app.db.get<SessionRow>(sql`
    SELECT c.id AS id, c.title AS title, c.agent AS agent, c.created_at AS createdAt,
           c.project_id AS projectId, c.user_id AS userId, c.status AS status,
           c.background_count AS background, c.loop_count AS loops, c.updated_at AS updatedAt,
           w.name AS worktree
    FROM conversations AS c LEFT JOIN worktrees AS w ON w.id = c.worktree_id
    WHERE c.id = ${id}`)
  if (!row) return null
  if (ctx.caller.kind === 'session') return row.projectId === projectScope(ctx).projectId ? row : null
  const caller = globalCaller(ctx)
  const visible =
    row.projectId === null
      ? row.userId === caller.user.id && allowedProjectIds(caller.token).length === 0
      : visibleProjects(ctx, caller).some((project) => project.id === row.projectId)
  return visible ? row : null
}

/** La prochaine annonce de statut de cette session, ou le délai, ou l'abandon du client. */
function nextStatus(ctx: McpToolContext, id: string, ms: number): Promise<void> {
  const bus = ctx.services.bus
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      bus?.off('status', onStatus)
      ctx.signal.removeEventListener('abort', done)
      resolve()
    }
    const onStatus = (update: { conversationId: string }) => {
      if (update.conversationId === id) done()
    }
    const timer = setTimeout(done, Math.max(0, ms))
    bus?.on('status', onStatus)
    ctx.signal.addEventListener('abort', done, { once: true })
  })
}

/**
 * Attend que la session ait fini son tour, ou qu'elle s'arrête sur une question : relue à
 * chaque annonce de son statut, plutôt que sondée.
 */
async function waitForSession(ctx: McpToolContext, id: string, seconds: number): Promise<{ row: SessionRow | null; timedOut: boolean }> {
  const deadline = Date.now() + seconds * 1000
  const grace = Date.now() + GRACE_MS
  const settled = (current: SessionRow) => !isWorking(current) || current.status === 'awaiting_input'
  let row = visibleSession(ctx, id)
  while (row && Date.now() < deadline && !ctx.signal.aborted) {
    if (settled(row) && Date.now() >= grace) return { row, timedOut: false }
    // Pendant la grâce, un statut déjà au repos se relit à son terme : il n'annoncera rien.
    await nextStatus(ctx, id, (isWorking(row) ? deadline : Math.min(grace, deadline)) - Date.now())
    row = visibleSession(ctx, id)
  }
  // Passée au repos pile à l'échéance : elle a fini, ce n'est pas un délai dépassé.
  return { row, timedOut: row !== null && !settled(row) }
}

/** Ce que la sollicitation porte, lu sans présumer de son genre. */
interface PromptFields {
  toolName?: string
  input?: unknown
  questions?: {
    id: string
    question: string
    options?: { label: string; description?: string }[]
    multiSelect?: boolean
    allowOther?: boolean
  }[]
  plan?: string
  followUpOptions?: { id: string; label: string }[]
  message?: string
  requestedSchema?: unknown
}

/** La sollicitation ouverte, avec ce qu'il faut pour y répondre. */
function renderPending(pending: TaskPendingDto, canReply: boolean): string {
  const event = pending.event as PromptFields
  const head = canReply
    ? `Elle attend ta réponse (${pending.kind}, request_id ${pending.requestId}, ${ago(pending.requestedAt)}) :`
    : `Elle attend une réponse de l'utilisateur (${pending.kind}, ${ago(pending.requestedAt)}) :`
  const reply = (hint: string) => (canReply ? `\n  ${hint}` : '')
  if (pending.kind === 'permission') {
    return `${head}\n  Permission pour l'outil ${event.toolName}${event.input !== undefined ? `, entrée ${clipped(JSON.stringify(event.input), 600)}` : ''}.${reply('reply_session avec decision allowed ou denied, et scope once ou session.')}`
  }
  if (pending.kind === 'question') {
    const questions = (event.questions ?? []).map((question) => {
      const options = (question.options ?? [])
        .map((option) => `« ${option.label}${option.description ? ` : ${option.description}` : ''} »`)
        .join(', ')
      return `  - [${question.id}] ${question.question}${options ? ` Options : ${options}.` : ''}${question.multiSelect ? ' Plusieurs réponses possibles.' : ''}${question.allowOther ? ' Réponse libre acceptée.' : ''}`
    })
    return `${head}\n${questions.join('\n')}${reply('reply_session avec answers { "<id>": ["réponse"] }, ou status cancelled.')}`
  }
  if (pending.kind === 'plan') {
    const follow = (event.followUpOptions ?? []).map((option) => `${option.id} (${option.label})`).join(', ')
    return `${head}\n  Plan proposé :\n${clipped(event.plan ?? '', 4000)}${reply(`reply_session avec decision approved ou rejected${follow ? `, et followUpMode parmi ${follow}` : ''}.`)}`
  }
  return `${head}\n  Saisie demandée : ${event.message ?? ''}${event.requestedSchema ? `\n  Schéma : ${clipped(JSON.stringify(event.requestedSchema), 1500)}` : ''}${reply('reply_session avec action accept et content, ou action decline.')}`
}

/** L'en-tête d'état, replié du journal comme la vue d'une tâche de l'API (`presentOf`). */
function renderSessionState(ctx: McpToolContext, row: SessionRow): string {
  const canReply = ctx.caller.kind === 'global'
  const { activity, pending } = ctx.services.log ? presentOf(ctx.services.log, row.id) : { activity: null, pending: null }
  const lines = [
    `État : ${describeActivity(row)}, ${row.projectId ? (row.worktree ? `worktree ${row.worktree}` : 'racine du projet') : 'session libre'}, dernière activité ${ago(row.updatedAt)}.`,
  ]
  if (row.status === 'running' && activity) lines.push(`En train d'appeler l'outil ${activity.toolName} (depuis ${ago(activity.startedAt)}).`)
  if (pending) lines.push(renderPending(pending, canReply))
  else if (!isWorking(row)) lines.push('Elle est au repos : send_session_message la fait reprendre, avec son contexte.')
  return lines.join('\n')
}

/** Ce qui change de sens selon l'appelant : où `id` se trouve, et ce qu'on peut faire d'une sollicitation. */
function describeReadConversation(mode: McpMode): string {
  const global = mode === 'global'
  return [
    global
      ? 'Lit une session Solera, identifiée par le `id` que list_sessions, search_history ou start_session rendent.'
      : 'Lit une session de ce projet, identifiée par le `id` que search_history, list_sessions ou start_session rendent.',
    global
      ? "En tête, son état : statut, outil en cours, et ce qu'elle attend de toi s'il y a une permission, une question, un plan ou une saisie en suspens, avec ce qu'il faut pour y répondre par reply_session."
      : "En tête, son état : statut, outil en cours, et ce qu'elle attend de l'utilisateur s'il y a une permission, une question, un plan ou une saisie en suspens.",
    "Puis ses messages, de l'utilisateur et de l'agent, sans les appels d'outils ; d'une session trop longue, la demande initiale et la fin, en annonçant combien de messages ont été élidés et comment les lire.",
    'Avec `wait_seconds`, attend d\'abord que la session finisse son tour ou s\'arrête sur une question : c\'est la façon de lire sa réponse après start_session ou send_session_message, sans rappeler l\'outil en boucle.',
  ].join(' ')
}

export const readConversationTool = defineTool({
  name: 'read_conversation',
  description: describeReadConversation('session'),
  family: 'soleraMcp',
  offered: projectSession,
  schema: z.object({
    id: z.string().describe('Identifiant rendu par search_history ou list_sessions, nu ou sous sa forme session:<id>.'),
    before: listedAs(
      z.number().describe("Remonte dans la session : rend la tranche qui précède ce numéro de message, tel qu'annoncé par un appel précédent. Omettre pour lire la demande et la fin."),
      { type: 'integer' },
    ).optional(),
    wait_seconds: listedAs(
      z
        .number()
        .describe(
          `Attendre d'abord, au plus ce nombre de secondes (${MAX_WAIT_SECONDS} au plus), que la session finisse son tour ou s'arrête sur une question. Au-delà, l'état est rendu tel quel et la session continue.`,
        ),
      { type: 'integer' },
    ).optional(),
  }),
  handler: async (args, ctx) => {
    const id = sessionId(args.id)
    let row = id ? visibleSession(ctx, id) : null
    if (!row) {
      return toolText(
        ctx.caller.kind === 'global'
          ? `Aucune session « ${id} » que ce compte voie. list_sessions donne leurs identifiants.`
          : `Aucune session « ${id} » dans ce projet.`,
        true,
      )
    }
    let waited = ''
    const wait = args.wait_seconds
    if (typeof wait === 'number' && Number.isInteger(wait) && wait > 0) {
      const seconds = Math.min(wait, MAX_WAIT_SECONDS)
      const result = await waitForSession(ctx, id, seconds)
      if (!result.row) return toolText(`La session « ${id} » n'est plus visible.`, true)
      row = result.row
      if (result.timedOut) waited = `Toujours au travail après ${seconds} s : rappelle read_conversation avec wait_seconds pour attendre encore.\n`
    }
    const thread = renderThread(ctx.app.db, row, Number.isInteger(args.before) ? args.before! : null)
    return toolText(`${waited}${renderSessionState(ctx, row)}\n\n${thread}`)
  },
})

export const readConversationGlobalTool = globalVariant(readConversationTool, {
  project: 'none',
  description: describeReadConversation('global'),
  replace: { id: z.string().describe(SESSION_ID_DESCRIPTION) },
})
