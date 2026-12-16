import { and, eq, isNull } from 'drizzle-orm'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { actions, conversations, projects, worktrees } from '@solera/db'
import {
  actionPlaceBodySchema,
  createProjectActionBodySchema,
  runProjectActionBodySchema,
  serviceActionControlSchema,
  tryProjectActionBodySchema,
  updateProjectActionBodySchema,
  type ActionDto,
  type ActionRunDetailDto,
  type ActionSuggestion,
  type ProjectActionDto,
  type ScheduledTaskDto,
} from '@solera/protocol'
import { listsChanged } from '../../events/server-bus.js'
import {
  approveAction,
  createAction,
  deleteAction,
  listActionRows,
  loadAction,
  rejectAction,
  unitsOrphanedBy,
  updateAction,
  type ActionRunner,
} from '../../actions/actions.js'
import { runDetails } from '../../actions/runs.js'
import { readSuggestions, withoutExisting } from '../../actions/suggestions.js'
import { requireVisibleProject, visibilityFilter } from '../../projects/scope.js'
import type { SessionManager } from '../../sessions/session-manager.js'
import type { AppContext } from '../context.js'
import { badRequest, conflict, notFound } from '../errors.js'
import { requireUser } from '../require-user.js'
import type { AgentActionHandlers } from './schedules.js'

/**
 * Actions de projet.
 *
 * Mêmes droits que les terminaux : qui voit le projet peut lancer et modifier ses
 * actions. Une action n'exécute rien qu'un terminal du même projet ne permette déjà ;
 * ce qui la distingue, c'est qu'un agent peut l'écrire, d'où le passage obligé par la
 * relecture avant qu'un clic la lance.
 *
 * Le contrat est unique : `/api/actions` rend aussi les tâches d'agent (`type: 'agent'`),
 * et les routes par identifiant aiguillent sur la nature de la ligne. Les gestionnaires
 * des tâches sont ceux de `schedules.ts`, qui garde ses anciens chemins en alias.
 */
export function registerActionRoutes(
  app: FastifyInstance,
  ctx: AppContext,
  sessions: SessionManager,
  runner: ActionRunner,
  agent: AgentActionHandlers,
): void {
  /** La nature de la ligne ; absente, l'identifiant ne désigne rien (404 par le chemin « commande »). */
  const typeOf = (actionId: string) =>
    ctx.db.select({ type: actions.type }).from(actions).where(eq(actions.id, actionId)).get()?.type

  /** Les routes propres à une commande, ou à une tâche : l'autre nature reçoit une 400 claire. */
  const requireType = (actionId: string, wanted: 'command' | 'agent') => {
    const type = typeOf(actionId)
    if (type && type !== wanted) {
      throw badRequest('action_wrong_type', `This route is for ${wanted} actions; this one is of type ${type}.`)
    }
  }

  const guardAction = (actionId: string, userId: string) => {
    requireType(actionId, 'command')
    const action = loadAction(ctx.db, actionId)
    const project = requireVisibleProject(ctx.db, action.projectId, userId)
    return { action, project }
  }

  /**
   * Le worktree de la conversation si elle est donnée, sinon le worktree choisi, sinon
   * la racine. L'un ou l'autre doit appartenir au projet.
   */
  const baseDir = (
    projectId: string,
    workspacePath: string,
    { conversationId, worktreeId }: { conversationId?: string; worktreeId?: string },
  ) => {
    if (worktreeId) {
      const worktree = ctx.db
        .select({ path: worktrees.path })
        .from(worktrees)
        .where(and(eq(worktrees.id, worktreeId), eq(worktrees.projectId, projectId), isNull(worktrees.removedAt)))
        .get()
      if (!worktree) throw notFound('worktree_not_found', 'Worktree not found.')
      return worktree.path
    }
    if (!conversationId) return workspacePath
    const row = ctx.db
      .select({ projectId: conversations.projectId })
      .from(conversations)
      .where(eq(conversations.id, conversationId))
      .get()
    if (!row || row.projectId !== projectId) {
      throw notFound('conversation_not_found', 'Conversation not found.')
    }
    return sessions.workingDirectory(conversationId)
  }

  /** Toutes les actions visibles : la palette les propose tous projets confondus. */
  app.get('/api/actions', async (request): Promise<ActionDto[]> => {
    const user = requireUser(request)
    const visible = ctx.db.select({ id: projects.id }).from(projects).where(visibilityFilter(user.id)).all()
    const commands = await runner.toDtos(listActionRows(ctx.db, visible.map((project) => project.id)))
    return [...commands, ...(await agent.list(request))]
  })

  const changed = { onResponse: listsChanged(sessions.statusBus) }
  const bodyType = (request: FastifyRequest) => (request.body as { type?: unknown } | null | undefined)?.type

  app.post('/api/projects/:id/actions', changed, async (request, reply) => {
    if (bodyType(request) === 'agent') return agent.createInProject(request, reply)
    const user = requireUser(request)
    const { id } = request.params as { id: string }
    requireVisibleProject(ctx.db, id, user.id)
    const body = createProjectActionBodySchema.parse(request.body)
    const row = createAction(ctx.db, id, body, null)
    return reply.status(201).send(await runner.toDto(row))
  })

  /** Création hors projet (le vault, l'instance, nulle part) : seule une tâche d'agent s'y crée. */
  app.post('/api/actions', changed, async (request, reply) => {
    if (bodyType(request) !== 'agent') {
      throw badRequest('action_scope_requires_agent', "An action outside a project is an agent action: send `type: 'agent'`.")
    }
    return agent.createScoped(request, reply)
  })

  /** L'essai d'un script de vérification : propre aux tâches d'agent. */
  app.post('/api/projects/:id/actions/check-test', (request) => agent.checkTestInProject(request))
  app.post('/api/actions/check-test', (request) => agent.checkTestScoped(request))

  /** « Trouvé dans le dépôt » : ce que la racine du projet sait lancer, moins ses boutons. */
  app.get('/api/projects/:id/actions/suggestions', async (request): Promise<ActionSuggestion[]> => {
    const user = requireUser(request)
    const { id } = request.params as { id: string }
    const project = requireVisibleProject(ctx.db, id, user.id)
    return withoutExisting(await readSuggestions(project.workspacePath), listActionRows(ctx.db, [id]))
  })

  /** « Essayer » depuis l'éditeur : un terminal d'essai, rien d'enregistré, les droits d'un terminal. */
  app.post('/api/projects/:id/actions/try', async (request, reply) => {
    const user = requireUser(request)
    const { id } = request.params as { id: string }
    const project = requireVisibleProject(ctx.db, id, user.id)
    const { conversationId, ...attempt } = tryProjectActionBodySchema.parse(request.body ?? {})
    const base = baseDir(id, project.workspacePath, { conversationId })
    return reply.status(201).send(await runner.tryCommand(id, attempt, base, conversationId ?? null, user.id))
  })

  app.patch('/api/actions/:id', changed, async (request): Promise<ActionDto> => {
    const user = requireUser(request)
    const { id } = request.params as { id: string }
    if (typeOf(id) === 'agent') return agent.patch(request)
    const { action } = guardAction(id, user.id)
    const patch = updateProjectActionBodySchema.parse(request.body)
    const next = updateAction(ctx.db, action, patch, null)
    // Un service qui devient une tâche, ou change de nombre d'instances, laisserait ses
    // unités tourner sans bouton.
    // L'écriture est faite : un systemd qui ne répond pas ne doit pas la faire passer pour ratée.
    if (unitsOrphanedBy(action, next)) await runner.forget(action).catch(() => undefined)
    return runner.toDto(next)
  })

  app.post('/api/actions/:id/approve', { onResponse: listsChanged(sessions.statusBus) }, async (request): Promise<ProjectActionDto> => {
    const user = requireUser(request)
    const { id } = request.params as { id: string }
    const { action } = guardAction(id, user.id)
    return runner.toDto(approveAction(ctx.db, action))
  })

  /**
   * Refuser ce qu'un agent propose : la commande relue en dernier revient, validée. Une
   * action jamais relue n'a rien où revenir : elle est supprimée (204).
   */
  app.post('/api/actions/:id/reject', async (request, reply) => {
    const user = requireUser(request)
    const { id } = request.params as { id: string }
    const { action } = guardAction(id, user.id)
    const restored = rejectAction(ctx.db, action)
    if (restored) {
      // Un agent a pu lancer ce qu'il proposait : revenu à la version relue (une autre
      // nature, un autre placement), ses unités tourneraient sans plus de bouton.
      if (unitsOrphanedBy(action, restored)) await runner.forget(action).catch(() => undefined)
      return reply.send(await runner.toDto(restored))
    }
    await runner.forget(action)
    deleteAction(ctx.db, id)
    return reply.status(204).send()
  })

  /** Les derniers passages, avec l'extrait de leur sortie : le détail d'une action. */
  app.get('/api/actions/:id/runs', async (request): Promise<ActionRunDetailDto[]> => {
    const user = requireUser(request)
    const { id } = request.params as { id: string }
    guardAction(id, user.id)
    return runDetails(ctx.db, id)
  })

  app.delete('/api/actions/:id', changed, async (request, reply) => {
    const user = requireUser(request)
    const { id } = request.params as { id: string }
    if (typeOf(id) === 'agent') return agent.remove(request, reply)
    const { action } = guardAction(id, user.id)
    await runner.forget(action)
    deleteAction(ctx.db, id)
    return reply.status(204).send()
  })

  app.post('/api/actions/:id/run', changed, async (request, reply) => {
    const user = requireUser(request)
    const { id } = request.params as { id: string }
    if (typeOf(id) === 'agent') return agent.run(request, reply)
    const { action, project } = guardAction(id, user.id)
    const body = runProjectActionBodySchema.parse(request.body ?? {})
    if (!action.approvedAt) {
      throw conflict('action_not_approved', 'Review this action before running it.')
    }
    const result = await runner.run(action, baseDir(action.projectId, project.workspacePath, body), body.conversationId ?? null, {
      args: body.args,
      switch: body.switch,
    })
    return reply.status(result.alreadyRunning ? 200 : 201).send(result)
  })

  app.delete('/api/actions/:id/grants/:grantId', changed, async (request, reply) => {
    const { id } = request.params as { id: string }
    requireType(id, 'agent')
    return agent.revokeGrant(request, reply)
  })

  app.post('/api/actions/:id/check/approve', changed, async (request): Promise<ScheduledTaskDto> => {
    const { id } = request.params as { id: string }
    requireType(id, 'agent')
    return agent.approveCheck(request)
  })

  app.post('/api/actions/:id/service/:op', async (request) => {
    const user = requireUser(request)
    const { id, op } = request.params as { id: string; op: string }
    const { action, project } = guardAction(id, user.id)
    const body = actionPlaceBodySchema.parse(request.body ?? {})
    const base = baseDir(action.projectId, project.workspacePath, body)
    if (op === 'logs') return runner.logs(action, base)
    // Relancer un service arrêté revient à le lancer : même relecture préalable.
    if (op === 'restart' && !action.approvedAt) {
      throw conflict('action_not_approved', 'Review this action before running it.')
    }
    return runner.control(action, serviceActionControlSchema.parse(op), base)
  })
}
