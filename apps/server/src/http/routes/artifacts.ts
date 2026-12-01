import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { basename } from 'node:path'
import { eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { conversations, projects } from '@solera/db'
import { MAX_ATTACHMENT_BYTES } from '@solera/protocol'
import { MCP_ARTIFACT_PATH } from '../../agents/mcp-builtin.js'
import type { ArtifactStore } from '../../artifacts/store.js'
import type { AppContext } from '../context.js'
import { badRequest, forbidden, notFound } from '../errors.js'
import { requireUser } from '../require-user.js'

/** Types que le navigateur affiche tel quels ; le reste se télécharge. */
const INLINE_DISPOSITION = /^image\/(png|jpeg|gif|webp)$|^application\/pdf$/

const MAX_CAPTION_CHARS = 500

export function registerArtifactRoutes(app: FastifyInstance, store: ArtifactStore, ctx: AppContext): void {
  /**
   * Réception d'un artefact, par le processus MCP de la session : il lit le fichier de
   * l'agent et en envoie les octets. Le serveur ne reçoit jamais un chemin, donc ne lit
   * jamais un fichier que l'agent désignerait ; et l'envoi marche aussi quand l'agent
   * travaille ailleurs que sur cette machine. Seul le jeton d'une session y entre.
   */
  app.post(MCP_ARTIFACT_PATH, async (request, reply) => {
    const grant = request.mcpGrant
    if (!grant) throw forbidden('artifact_session_required', 'Only an agent session can share an artifact.')

    const conversation = ctx.db
      .select({ userId: conversations.userId, projectId: conversations.projectId })
      .from(conversations)
      .where(eq(conversations.id, grant.conversationId))
      .get()
    if (!conversation) throw notFound('conversation_not_found', 'Conversation not found.')

    const file = await request.file({ limits: { fileSize: MAX_ATTACHMENT_BYTES } })
    if (!file) throw badRequest('no_file', 'No file received.')

    const content = await file.toBuffer().catch(() => null)
    if (!content) {
      throw badRequest('file_too_large', 'File is too large (maximum {maxMb} MB).', {
        maxMb: Math.round(MAX_ATTACHMENT_BYTES / 1024 / 1024),
      })
    }
    if (content.byteLength === 0) throw badRequest('empty_file', 'File is empty.')

    const caption = (request.query as { caption?: string }).caption?.trim().slice(0, MAX_CAPTION_CHARS) || null
    const dto = await store.save({
      conversationId: grant.conversationId,
      projectId: conversation.projectId,
      userId: conversation.userId,
      filename: basename(file.filename).slice(0, 200) || 'fichier',
      content,
      caption,
    })
    return reply.status(201).send(dto)
  })

  /**
   * Lecture. Mêmes droits que les pièces jointes d'un fil : le propriétaire, et avec lui
   * quiconque voit le projet quand il est partagé. L'artefact survit à son fil, donc
   * le droit ne passe pas par la conversation, qui a pu disparaître.
   */
  app.get('/api/artifacts/:id', async (request, reply) => {
    const user = requireUser(request)
    const { id } = request.params as { id: string }

    const row = store.get(id)
    if (!row) throw notFound('artifact_not_found', 'Artifact not found.')
    if (row.userId !== user.id) {
      const project = row.projectId
        ? ctx.db
            .select({ visibility: projects.visibility })
            .from(projects)
            .where(eq(projects.id, row.projectId))
            .get()
        : undefined
      if (project?.visibility !== 'shared') throw notFound('artifact_not_found', 'Artifact not found.')
    }

    const path = store.pathOf(row.sha256)
    const info = await stat(path).catch(() => null)
    if (!info) throw notFound('artifact_file_missing', 'The file is gone from disk.')

    const disposition = INLINE_DISPOSITION.test(row.mimeType) ? 'inline' : 'attachment'
    return reply
      .type(row.mimeType)
      .header('content-length', info.size)
      .header('content-disposition', `${disposition}; filename*=UTF-8''${encodeURIComponent(row.filename)}`)
      .header('x-content-type-options', 'nosniff')
      .header('cache-control', 'private, max-age=31536000, immutable')
      .send(createReadStream(path))
  })
}
