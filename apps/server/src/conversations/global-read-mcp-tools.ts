import { sql } from 'drizzle-orm'
import { z } from 'zod4'
import type { TaskPendingDto } from '@solera/protocol'
import { presentOf } from '../http/v1/task-view.js'
import { allowedProjectIds } from '../http/v1/access.js'
import { globalCaller, globalVariant, visibleProjects } from '../mcp/global.js'
import { listedAs, toolText, type McpToolContext } from '../mcp/tools.js'
import { describeActivity, isWorking } from '../sessions/activity-text.js'
import { ago } from '../text.js'
import { clipped, readConversationTool, renderThread, sessionId, type ThreadConversation } from './read-mcp-tools.js'

/**
 * `read_conversation` en mode global : l'état de la session en tête, sollicitation ouverte
 * comprise, puis le fil ; `wait_seconds` attend d'abord la fin de son tour. C'est par là
 * qu'un client hors session lit la réponse d'une session qu'il a lancée ou à qui il a écrit.
 */

/** Plus long qu'un tour de parole, plus court que le délai d'une requête HTTP d'un client. */
export const MAX_WAIT_SECONDS = 100

/**
 * Un message vient souvent d'être envoyé : le statut ne passe à `running` qu'après un
 * court délai, et rendre tout de suite « au repos » ferait rater le tour entier.
 */
const GRACE_MS = 3000

const SESSION_ID_DESCRIPTION = 'Identifiant de la session, tel que list_sessions, search_history ou start_session le rendent.'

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
 * Une session que le jeton peut lire, ou null : dans un projet qu'il atteint, ou un fil
 * libre du compte quand aucune liste blanche ne le borne. Lire ne demande pas qu'elle
 * soit au compte : un projet partagé se lit à plusieurs.
 */
function visibleSession(ctx: McpToolContext, id: string): SessionRow | null {
  const caller = globalCaller(ctx)
  const row = ctx.app.db.get<SessionRow>(sql`
    SELECT c.id AS id, c.title AS title, c.agent AS agent, c.created_at AS createdAt,
           c.project_id AS projectId, c.user_id AS userId, c.status AS status,
           c.background_count AS background, c.loop_count AS loops, c.updated_at AS updatedAt,
           w.name AS worktree
    FROM conversations AS c LEFT JOIN worktrees AS w ON w.id = c.worktree_id
    WHERE c.id = ${id}`)
  if (!row) return null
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
function renderPending(pending: TaskPendingDto): string {
  const event = pending.event as PromptFields
  const head = `Elle attend ta réponse (${pending.kind}, request_id ${pending.requestId}, ${ago(pending.requestedAt)}) :`
  if (pending.kind === 'permission') {
    return `${head}\n  Permission pour l'outil ${event.toolName}${event.input !== undefined ? `, entrée ${clipped(JSON.stringify(event.input), 600)}` : ''}.\n  reply_session avec decision allowed ou denied, et scope once ou session.`
  }
  if (pending.kind === 'question') {
    const questions = (event.questions ?? []).map((question) => {
      const options = (question.options ?? [])
        .map((option) => `« ${option.label}${option.description ? ` : ${option.description}` : ''} »`)
        .join(', ')
      return `  - [${question.id}] ${question.question}${options ? ` Options : ${options}.` : ''}${question.multiSelect ? ' Plusieurs réponses possibles.' : ''}${question.allowOther ? ' Réponse libre acceptée.' : ''}`
    })
    return `${head}\n${questions.join('\n')}\n  reply_session avec answers { "<id>": ["réponse"] }, ou status cancelled.`
  }
  if (pending.kind === 'plan') {
    const follow = (event.followUpOptions ?? []).map((option) => `${option.id} (${option.label})`).join(', ')
    return `${head}\n  Plan proposé :\n${clipped(event.plan ?? '', 4000)}\n  reply_session avec decision approved ou rejected${follow ? `, et followUpMode parmi ${follow}` : ''}.`
  }
  return `${head}\n  Saisie demandée : ${event.message ?? ''}${event.requestedSchema ? `\n  Schéma : ${clipped(JSON.stringify(event.requestedSchema), 1500)}` : ''}\n  reply_session avec action accept et content, ou action decline.`
}

/** L'en-tête d'état, replié du journal comme la vue d'une tâche de l'API (`presentOf`). */
function renderSessionState(ctx: McpToolContext, row: SessionRow): string {
  const { activity, pending } = ctx.services.log ? presentOf(ctx.services.log, row.id) : { activity: null, pending: null }
  const lines = [
    `État : ${describeActivity(row)}, ${row.projectId ? (row.worktree ? `worktree ${row.worktree}` : 'racine du projet') : 'fil libre'}, dernière activité ${ago(row.updatedAt)}.`,
  ]
  if (row.status === 'running' && activity) lines.push(`En train d'appeler l'outil ${activity.toolName} (depuis ${ago(activity.startedAt)}).`)
  if (pending) lines.push(renderPending(pending))
  else if (!isWorking(row)) lines.push('Elle est au repos : send_session_message la fait reprendre, avec son contexte.')
  return lines.join('\n')
}

export const readConversationGlobalTool = globalVariant(readConversationTool, {
  project: 'none',
  description:
    "Lit une conversation Solera, identifiée par le `id` que list_sessions, search_history ou start_session rendent. En tête, son état : statut, outil en cours, et ce qu'elle attend de toi s'il y a une permission, une question, un plan ou une saisie en suspens, avec ce qu'il faut pour y répondre par reply_session. Puis le fil, messages de l'utilisateur et de l'agent sans les appels d'outils ; d'un fil trop long, la demande initiale et la fin. Avec `wait_seconds`, attend d'abord que la session finisse son tour ou s'arrête sur une question : c'est la façon de lire sa réponse après start_session ou send_session_message, sans rappeler l'outil en boucle.",
  leading: {
    wait_seconds: listedAs(
      z
        .number()
        .describe(
          `Attendre d'abord, au plus ce nombre de secondes (${MAX_WAIT_SECONDS} au plus), que la session finisse son tour ou s'arrête sur une question. Au-delà, l'état est rendu tel quel et la session continue.`,
        ),
      { type: 'integer' },
    ).optional(),
  },
  replace: { id: z.string().describe(SESSION_ID_DESCRIPTION) },
  handler: async (args, ctx) => {
    const id = sessionId(args.id)
    let row = id ? visibleSession(ctx, id) : null
    if (!row) return toolText(`Aucune conversation « ${id} » que ce compte voie. list_sessions donne leurs identifiants.`, true)
    let waited = ''
    const wait = args.wait_seconds
    if (typeof wait === 'number' && Number.isInteger(wait) && wait > 0) {
      const seconds = Math.min(wait, MAX_WAIT_SECONDS)
      const result = await waitForSession(ctx, id, seconds)
      if (!result.row) return toolText(`La conversation « ${id} » n'est plus visible.`, true)
      row = result.row
      if (result.timedOut) waited = `Toujours au travail après ${seconds} s : rappelle read_conversation avec wait_seconds pour attendre encore.\n`
    }
    const thread = renderThread(ctx.app.db, row, Number.isInteger(args.before) ? args.before! : null)
    return toolText(`${waited}${renderSessionState(ctx, row)}\n\n${thread}`)
  },
})
