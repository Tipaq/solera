import { and, eq, isNull } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { cards, projects, type CardRow, type ProjectRow } from '@solera/db'
import {
  launchCardRunCardBodySchema,
  startCardRunBodySchema,
  updateCardRunBodySchema,
  type PortfolioCardRunsDto,
} from '@solera/protocol'
import type { CardRuns } from '../../card-runs/card-runs.js'
import { canSeeProject, requireVisibleProject, visibilityFilter } from '../../projects/scope.js'
import { requireUser } from '../require-user.js'
import type { AppContext } from '../context.js'
import { badRequest, notFound } from '../errors.js'

/**
 * Lancer un jalon (#72) : l'aperçu, le lancement, et la conduite du pilotage (pause,
 * reprise, arrêt, concurrence, mode et confinement). Le jalon est une carte parente ;
 * ses enfants partent, ensemble ou une à une, à la main (#186).
 */
export function registerCardRunRoutes(app: FastifyInstance, ctx: AppContext, cardRuns: CardRuns): void {
  const loadParent = (cardId: string, userId: string): { card: CardRow; project: ProjectRow } => {
    const card = ctx.db.select().from(cards).where(eq(cards.id, cardId)).get()
    if (!card) throw notFound('card_not_found', 'Card not found.')
    const project = ctx.db.select().from(projects).where(eq(projects.id, card.projectId)).get()
    if (!project || !canSeeProject(project, userId)) {
      throw notFound('card_not_found', 'Card not found.')
    }
    const child = ctx.db.select({ id: cards.id }).from(cards).where(eq(cards.parentId, card.id)).limit(1).get()
    if (!child) throw badRequest('card_not_parent', 'Only a card with child cards can be launched as a run.')
    return { card, project }
  }

  /**
   * Les jalons lancés d'un projet, en marche ou en pause : le bandeau de l'Activité et
   * de l'Aperçu, et la frise des Jalons (#116). Une liste, pas un seul : rien n'empêche
   * deux parentes de tourner ensemble.
   */
  app.get('/api/projects/:id/card-runs/active', async (request) => {
    const user = requireUser(request)
    const { id } = request.params as { id: string }
    const project = requireVisibleProject(ctx.db, id, user.id)
    return cardRuns.activeRuns(project.id).map((run) => cardRuns.read(run))
  })

  /**
   * Les mêmes pour tous les projets visibles et non archivés (#240) : les Jalons et
   * l'Aperçu du portefeuille les lisent d'une requête plutôt que d'une par projet.
   */
  app.get('/api/card-runs/active', async (request): Promise<PortfolioCardRunsDto> => {
    const user = requireUser(request)
    const rows = ctx.db
      .select({ id: projects.id })
      .from(projects)
      .where(and(visibilityFilter(user.id), isNull(projects.archivedAt)))
      .all()
    const entries = rows.flatMap(({ id }) => {
      const active = cardRuns.activeRuns(id)
      return active.length ? [[id, active.map((run) => cardRuns.read(run))] as const] : []
    })
    return { projects: Object.fromEntries(entries) }
  })

  app.get('/api/cards/:id/run/plan', async (request) => {
    const user = requireUser(request)
    const { id } = request.params as { id: string }
    const { card } = loadParent(id, user.id)
    return cardRuns.plan(card)
  })

  /** Le pilotage vivant, ou à défaut le dernier ; `null` pour un jalon jamais lancé. */
  app.get('/api/cards/:id/run', async (request) => {
    const user = requireUser(request)
    const { id } = request.params as { id: string }
    const { card } = loadParent(id, user.id)
    const run = cardRuns.latestRun(card.id)
    return run ? cardRuns.read(run) : null
  })

  app.post('/api/cards/:id/run', async (request, reply) => {
    const user = requireUser(request)
    const { id } = request.params as { id: string }
    const body = startCardRunBodySchema.parse(request.body ?? {})
    const { card, project } = loadParent(id, user.id)
    return reply.status(201).send(await cardRuns.launch(card, project, user.id, body))
  })

  /** Lance une enfant à la main ; ouvre un pilotage à la main s'il n'y en a pas de vivant. */
  app.post('/api/cards/:id/run/cards/:cardId/launch', async (request) => {
    const user = requireUser(request)
    const { id, cardId } = request.params as { id: string; cardId: string }
    const body = launchCardRunCardBodySchema.parse(request.body ?? {})
    const { card, project } = loadParent(id, user.id)
    return cardRuns.launchByHand(card, project, user.id, cardId, body)
  })

  app.patch('/api/cards/:id/run', async (request) => {
    const user = requireUser(request)
    const { id } = request.params as { id: string }
    const body = updateCardRunBodySchema.parse(request.body ?? {})
    const { card } = loadParent(id, user.id)
    const run = cardRuns.latestRun(card.id)
    if (!run) throw notFound('card_run_not_running', 'This card has not been launched.')
    return cardRuns.update(run, user.id, body)
  })
}
