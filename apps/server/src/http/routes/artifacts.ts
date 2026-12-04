import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { and, desc, eq, inArray, isNull, or } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { artifacts, conversations, projects } from '@solera/db'
import type { ArtifactListItemDto } from '@solera/protocol'
import { toArtifactDto, type ArtifactRow, type ArtifactStore } from '../../artifacts/store.js'
import type { AppContext } from '../context.js'
import { forbidden, notFound } from '../errors.js'
import { requireAdmin, requireUser } from '../require-user.js'

/** Types que le navigateur affiche tel quels ; le reste se télécharge. */
const INLINE_DISPOSITION = /^image\/(png|jpeg|gif|webp)$|^application\/pdf$/

export function registerArtifactRoutes(app: FastifyInstance, store: ArtifactStore, ctx: AppContext): void {
  /**
   * La liste de la page Artefacts : les siens, et ceux des projets partagés. Elle ne passe
   * pas par les conversations, dont l'artefact survit : un fil supprimé n'en retire rien.
   * `?projet=` filtre sur un projet, `none` sur les fils libres.
   */
  app.get('/api/artifacts', async (request) => {
    const user = requireUser(request)
    const { projet } = request.query as { projet?: string }

    const shared = ctx.db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.visibility, 'shared'))
      .all()
      .map((row) => row.id)
    const visible = shared.length
      ? or(eq(artifacts.userId, user.id), inArray(artifacts.projectId, shared))
      : eq(artifacts.userId, user.id)
    const scope = projet ? (projet === 'none' ? isNull(artifacts.projectId) : eq(artifacts.projectId, projet)) : undefined

    const rows = ctx.db.select().from(artifacts).where(and(visible, scope)).orderBy(desc(artifacts.createdAt)).all()
    const alive = new Set(
      rows.length
        ? ctx.db
            .select({ id: conversations.id })
            .from(conversations)
            .where(inArray(conversations.id, [...new Set(rows.map((row) => row.conversationId))]))
            .all()
            .map((row) => row.id)
        : [],
    )
    const items: ArtifactListItemDto[] = rows.map((row) => ({
      ...toArtifactDto(row),
      projectId: row.projectId,
      conversationId: row.conversationId,
      conversationExists: alive.has(row.conversationId),
      canDelete: row.userId === user.id,
    }))
    return items
  })

  /** L'espace occupé et le ménage : à l'administrateur, le disque étant celui du serveur. */
  app.get('/api/artifacts/usage', async (request) => {
    requireAdmin(request)
    return store.usage()
  })

  app.post('/api/artifacts/cleanup', async (request) => {
    requireAdmin(request)
    return store.sweepOrphans()
  })

  /** Supprime un artefact ; son contenu part avec lui seulement si aucun autre ne le lit. */
  app.delete('/api/artifacts/:id', async (request, reply) => {
    const user = requireUser(request)
    const { id } = request.params as { id: string }
    const row = store.get(id)
    // Un artefact qu'on ne voit pas n'existe pas ; un artefact vu mais d'autrui se refuse.
    if (!row) throw notFound('artifact_not_found', 'Artifact not found.')
    if (row.userId !== user.id) throw forbidden('artifact_not_yours', 'Only the person who owns an artifact can delete it.')
    await store.remove(id)
    return reply.status(204).send()
  })

  /**
   * Lecture. Mêmes droits que les pièces jointes d'un fil : le propriétaire, et avec lui
   * quiconque voit le projet quand il est partagé. L'artefact survit à son fil, donc
   * le droit ne passe pas par la conversation, qui a pu disparaître.
   */
  function readable(id: string, userId: string): ArtifactRow {
    const row = store.get(id)
    if (!row) throw notFound('artifact_not_found', 'Artifact not found.')
    if (row.userId !== userId) {
      const project = row.projectId
        ? ctx.db
            .select({ visibility: projects.visibility })
            .from(projects)
            .where(eq(projects.id, row.projectId))
            .get()
        : undefined
      if (project?.visibility !== 'shared') throw notFound('artifact_not_found', 'Artifact not found.')
    }
    return row
  }

  /** Les versions du même nom dans le même fil, la plus ancienne d'abord. */
  app.get('/api/artifacts/:id/versions', async (request) => {
    const user = requireUser(request)
    const row = readable((request.params as { id: string }).id, user.id)
    return store.versionsOf(row).map((version, index) => toArtifactDto(version, index + 1))
  })

  app.get('/api/artifacts/:id', async (request, reply) => {
    const user = requireUser(request)
    const { id } = request.params as { id: string }

    const row = readable(id, user.id)

    const path = store.pathOf(row.sha256)
    const info = await stat(path).catch(() => null)
    if (!info) throw notFound('artifact_file_missing', 'The file is gone from disk.')

    const disposition = INLINE_DISPOSITION.test(row.mimeType) ? 'inline' : 'attachment'
    // `frame-ancestors 'self'` : le panneau encadre lui-même un PDF, que le garde de
    // `frame-guard.ts` refuserait sinon à tous. Le reste ne reçoit aucune ressource : un
    // PDF y échappe, car la même politique priverait sa visionneuse de tout affichage.
    const policy =
      row.mimeType === 'application/pdf'
        ? "frame-ancestors 'self'"
        : "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self'"
    return reply
      .header('content-security-policy', policy)
      .type(row.mimeType)
      .header('content-length', info.size)
      .header('content-disposition', `${disposition}; filename*=UTF-8''${encodeURIComponent(row.filename)}`)
      .header('x-content-type-options', 'nosniff')
      .header('cache-control', 'private, max-age=31536000, immutable')
      .send(createReadStream(path))
  })
}
