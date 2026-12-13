import type { FastifyInstance } from 'fastify'
import { and, eq, isNotNull, isNull } from 'drizzle-orm'
import { conversations, projects } from '@solera/db'
import {
  paletteContentQuerySchema,
  paletteFilesQuerySchema,
  type PaletteCatalogDto,
  type PaletteContentDto,
  type PaletteFilesDto,
} from '@solera/protocol'
import { visibilityFilter } from '../../projects/scope.js'
import { searchPaletteContent, type ContentSearchTarget } from '../../search/palette-content.js'
import { searchProjectFiles, type FileSearchTarget } from '../../search/palette-files.js'
import type { SkillLibrary } from '../../skill-library/store.js'
import { conversationWorkspace } from '../../workspace.js'
import { isWorkingDirectoryMissing } from '../../worktrees/gone.js'
import type { AppContext } from '../context.js'
import { badRequest, conflict, HttpError, notFound } from '../errors.js'
import { requireUser } from '../require-user.js'

/**
 * Palette de recherche : ce qu'aucune liste de l'interface ne porte déjà.
 *
 * Projets visibles et non archivés seulement : la palette voit ce que la navigation
 * voit, comme la recherche dans les messages.
 */
export function registerPaletteRoutes(app: FastifyInstance, ctx: AppContext, library: SkillLibrary): void {
  const visibleProjects = (userId: string) =>
    ctx.db
      .select({ id: projects.id, name: projects.name, workspacePath: projects.workspacePath })
      .from(projects)
      .where(and(visibilityFilter(userId), isNull(projects.archivedAt)))
      .all()

  app.get('/api/palette/catalog', async (request): Promise<PaletteCatalogDto> => {
    const user = requireUser(request)
    return { skills: library.summaries(visibleProjects(user.id).map((project) => project.id)) }
  })

  app.get('/api/palette/files', async (request): Promise<PaletteFilesDto> => {
    const user = requireUser(request)
    const { q, conversationId } = paletteFilesQuerySchema.parse(request.query)

    const targets: FileSearchTarget[] = visibleProjects(user.id).map((project) => ({
      projectId: project.id,
      projectName: project.name,
      cwd: project.workspacePath,
    }))

    if (conversationId) {
      const row = ctx.db
        .select({ projectId: conversations.projectId })
        .from(conversations)
        .where(eq(conversations.id, conversationId))
        .get()
      const target = targets.find((entry) => entry.projectId === row?.projectId)
      // `conversationWorkspace` refait le contrôle d'accès ; une conversation que ce
      // compte ne voit pas appartient à un projet qu'il ne voit pas non plus, absent
      // de `targets`, donc rien n'est substitué.
      if (target) {
        try {
          target.cwd = conversationWorkspace(ctx.db, conversationId, user.id)
        } catch (err) {
          // Un worktree disparu : la recherche reste sur le workspace du projet plutôt
          // que d'échouer pour tous les projets à cause d'un seul fil.
          if (!isWorkingDirectoryMissing(err)) throw err
        }
      }
    }

    return { projects: await searchProjectFiles(targets, q) }
  })

  /**
   * Recherche dans le contenu des fichiers (#462), sur le périmètre que la palette
   * choisit d'après la page ouverte : le dossier d'une session, la racine d'un projet,
   * ou tous les projets visibles, le plus proche d'abord.
   */
  app.get('/api/palette/content', async (request, reply): Promise<PaletteContentDto> => {
    const user = requireUser(request)
    const { q, scope, conversationId, projectId } = paletteContentQuerySchema.parse(request.query)
    const visible = visibleProjects(user.id)

    /** Le dossier de la session, son contrôle d'accès compris. */
    const sessionTarget = (id: string): ContentSearchTarget => {
      const row = ctx.db
        .select({ projectId: conversations.projectId })
        .from(conversations)
        .where(eq(conversations.id, id))
        .get()
      return { projectId: row?.projectId ?? null, conversationId: id, cwd: conversationWorkspace(ctx.db, id, user.id) }
    }
    const rootOf = (project: (typeof visible)[number]): ContentSearchTarget => ({
      projectId: project.id,
      conversationId: null,
      cwd: project.workspacePath,
    })

    let targets: ContentSearchTarget[]
    if (scope === 'session') {
      if (!conversationId) throw badRequest('conversation_required', 'A session is required for this scope.')
      targets = [sessionTarget(conversationId)]
    } else if (scope === 'project') {
      const project = visible.find((entry) => entry.id === projectId)
      if (!project) {
        // Un projet archivé reste lisible par son adresse : on dit pourquoi il ne rend
        // rien plutôt que de le faire passer pour inconnu.
        const archived = projectId
          ? ctx.db
              .select({ id: projects.id })
              .from(projects)
              .where(and(eq(projects.id, projectId), visibilityFilter(user.id), isNotNull(projects.archivedAt)))
              .get()
          : undefined
        if (archived) throw conflict('project_archived', 'This project is archived: its files are not searched.')
        throw notFound('project_not_found', 'Project not found.')
      }
      targets = [rootOf(project)]
    } else {
      // La session ouverte remplace la racine de son projet, comme pour la famille
      // *Fichiers* : c'est là que le fichier trouvé s'ouvrira. Un fil libre ou un
      // worktree disparu n'ont pas de dossier, et la recherche continue sans eux.
      let session: ContentSearchTarget | null = null
      if (conversationId) {
        try {
          session = sessionTarget(conversationId)
        } catch (err) {
          if (!(err instanceof HttpError) && !isWorkingDirectoryMissing(err)) throw err
        }
      }
      const first = session?.projectId ?? projectId
      const roots = visible
        .filter((project) => project.id !== session?.projectId)
        .sort((a, b) => Number(b.id === first) - Number(a.id === first))
        .map(rootOf)
      targets = session ? [session, ...roots] : roots
    }

    // Chaque frappe en remplace une autre : celle qu'on a quittée s'arrête au lieu de
    // finir de lire des milliers de fichiers pour personne.
    const controller = new AbortController()
    reply.raw.on('close', () => {
      if (!reply.raw.writableFinished) controller.abort()
    })
    return searchPaletteContent(targets, q, controller.signal)
  })
}
