import { randomUUID } from 'node:crypto'
import { and, asc, eq, inArray } from 'drizzle-orm'
import { conversations, permissionRequests, scheduledTaskGrants, type Db } from '@solera/db'
import { MAX_TASK_GRANTS, taskGrantFor, type TaskGrantDto, type TaskGrantRule } from '@solera/protocol'
import { badRequest, conflict } from '../http/errors.js'

/**
 * Les accords durables des tâches planifiées (D15, #689) : leur forme et leurs garde-fous
 * sont dans `@solera/protocol` (`task-grants.ts`), ici leur lecture et leur écriture.
 */

/** Les accords de chaque tâche, du plus ancien au plus récent. */
export function grantsByTask(db: Db, taskIds: string[]): Map<string, TaskGrantDto[]> {
  const byTask = new Map<string, TaskGrantDto[]>()
  if (taskIds.length === 0) return byTask
  const rows = db
    .select()
    .from(scheduledTaskGrants)
    .where(inArray(scheduledTaskGrants.taskId, taskIds))
    .orderBy(asc(scheduledTaskGrants.grantedAt))
    .all()
  for (const row of rows) {
    const list = byTask.get(row.taskId) ?? []
    list.push({
      id: row.id,
      toolName: row.toolName,
      match: row.match,
      grantedBy: row.grantedBy,
      grantedAt: row.grantedAt,
      conversationId: row.conversationId,
    })
    byTask.set(row.taskId, list)
  }
  return byTask
}

/** Les accords que rejoue une session : ceux de sa tâche, aucun hors d'un tir. Relus à chaque demande. */
export function grantsForConversation(db: Db, conversationId: string): TaskGrantRule[] {
  return db
    .select({ toolName: scheduledTaskGrants.toolName, match: scheduledTaskGrants.match })
    .from(scheduledTaskGrants)
    .innerJoin(conversations, eq(conversations.scheduleId, scheduledTaskGrants.taskId))
    .where(eq(conversations.id, conversationId))
    .all()
}

/** La tâche d'une session, null hors d'un tir. */
export function taskOfConversation(db: Db, conversationId: string): string | null {
  return db
    .select({ scheduleId: conversations.scheduleId })
    .from(conversations)
    .where(eq(conversations.id, conversationId))
    .get()?.scheduleId ?? null
}

/**
 * Garde sur la tâche l'accord qu'un « toujours autoriser » donne pour une demande en
 * attente. L'outil et la cible viennent de la demande enregistrée, jamais du client.
 * Un accord déjà connu n'est pas recopié.
 */
export function rememberTaskGrant(
  db: Db,
  input: { taskId: string; conversationId: string; requestId: string; userId: string },
): TaskGrantDto & { created: boolean } {
  const request = db
    .select({ toolName: permissionRequests.toolName, input: permissionRequests.input })
    .from(permissionRequests)
    .where(and(eq(permissionRequests.id, input.requestId), eq(permissionRequests.conversationId, input.conversationId)))
    .get()
  const rule = request ? taskGrantFor(request.toolName, JSON.parse(request.input) as unknown) : null
  if (!rule) {
    throw badRequest('task_grant_not_durable', 'This request cannot be allowed for every run: only an exact command, path or URL can.')
  }

  const existing = grantsByTask(db, [input.taskId]).get(input.taskId) ?? []
  const known = existing.find((grant) => grant.toolName === rule.toolName && grant.match === rule.match)
  if (known) return { ...known, created: false }
  if (existing.length >= MAX_TASK_GRANTS) {
    throw conflict('task_grants_full', 'This task already keeps {max} grants: revoke some on its page first.', { max: MAX_TASK_GRANTS })
  }

  const row = {
    id: randomUUID(),
    taskId: input.taskId,
    toolName: rule.toolName,
    match: rule.match,
    grantedBy: input.userId,
    conversationId: input.conversationId,
    grantedAt: Date.now(),
  }
  db.insert(scheduledTaskGrants).values(row).run()
  const { taskId: _taskId, ...dto } = row
  return { ...dto, created: true }
}

/** Retire un accord ; faux s'il n'était pas, ou plus, à cette tâche. */
export function revokeTaskGrant(db: Db, taskId: string, grantId: string): boolean {
  const result = db
    .delete(scheduledTaskGrants)
    .where(and(eq(scheduledTaskGrants.id, grantId), eq(scheduledTaskGrants.taskId, taskId)))
    .run()
  return result.changes > 0
}
