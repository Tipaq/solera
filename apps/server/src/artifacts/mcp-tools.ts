import { readFile, stat } from 'node:fs/promises'
import { basename } from 'node:path'
import { eq } from 'drizzle-orm'
import { z } from 'zod4'
import { conversations } from '@solera/db'
import { MAX_ATTACHMENT_BYTES } from '@solera/protocol'
import { sessionPaths } from '../mcp/paths.js'
import { defineTool, listedAs, toolText } from '../mcp/tools.js'
import { errorMessage } from '../text.js'

const MAX_CAPTION_CHARS = 500

/**
 * `share_artifact`, servi par le serveur (ADR 0004). Le handler lit le fichier sur
 * l'hôte, comme le `.mjs` le faisait avant d'en envoyer les octets à la route
 * d'artefacts : ADR 0003 tient, aucune route ne lit un chemin que l'agent désigne.
 */
export const shareArtifactTool = defineTool({
  name: 'share_artifact',
  description:
    "Livre un fichier à l'utilisateur : il le voit dans le fil de cette conversation (image, PDF) ou le télécharge, sur ordinateur comme sur téléphone. Réserve-le aux livrables destinés à l'utilisateur — un PDF, un export, une image, un rapport — et ne partage jamais le code que tu as modifié : il se lit dans le dépôt et dans les diffs. Le fichier est copié au moment de l'appel, tel qu'il est : repartage-le après l'avoir modifié. Un seul fichier par appel ; pour en livrer plusieurs, fais-en une archive zip.",
  family: 'soleraMcp',
  offered: (caller) => caller.kind === 'session',
  schema: z.object({
    path: z.string().describe(`Chemin absolu du fichier à livrer, ${MAX_ATTACHMENT_BYTES / 1024 / 1024} Mo au plus.`),
    // Annoncé borné comme dans le `.mjs`, et coupé plutôt que refusé.
    caption: listedAs(z.string().describe("Une phrase qui dit à l'utilisateur ce qu'est ce fichier. Facultatif."), {
      maxLength: MAX_CAPTION_CHARS,
    }).optional(),
  }),
  handler: async (args, ctx) => {
    const { caller } = ctx
    if (caller.kind !== 'session') return toolText('Outil inconnu : share_artifact', true)
    const path = args.path.trim()
    if (!path) return toolText('Le paramètre `path` est requis.', true)
    const store = ctx.services.artifacts
    if (!store) return toolText("Cette session ne peut pas livrer de fichier : Solera n'a pas de quoi le recevoir.", true)

    const paths = sessionPaths(caller)
    const file = paths.onHost(path)
    let content: Buffer
    try {
      // La taille avant la lecture : un chemin qui désigne par erreur un énorme fichier ne
      // doit pas passer par la mémoire pour être refusé.
      const info = await stat(file)
      if (!info.isFile()) return toolText(`${paths.seen(file)} n'est pas un fichier.`, true)
      if (info.size === 0) return toolText(`${paths.seen(file)} est vide.`, true)
      if (info.size > MAX_ATTACHMENT_BYTES) {
        return toolText(
          `Fichier trop lourd (${Math.round(info.size / 1024 / 1024)} Mo, ${MAX_ATTACHMENT_BYTES / 1024 / 1024} Mo au plus). Compresse-le ou réduis-le, puis recommence.`,
          true,
        )
      }
      content = await readFile(file)
    } catch (err) {
      return toolText(`Lecture de ${paths.seen(file)} impossible : ${errorMessage(err)}`, true)
    }

    const conversation = ctx.app.db
      .select({ userId: conversations.userId, projectId: conversations.projectId })
      .from(conversations)
      .where(eq(conversations.id, caller.grant.conversationId))
      .get()
    if (!conversation) return toolText('Solera a refusé le fichier (404) : Conversation not found.', true)

    const artifact = await store.save({
      conversationId: caller.grant.conversationId,
      projectId: conversation.projectId,
      userId: conversation.userId,
      filename: basename(file).slice(0, 200) || 'fichier',
      content,
      caption: args.caption?.trim().slice(0, MAX_CAPTION_CHARS) || null,
    })
    return toolText(
      JSON.stringify({
        artifact,
        message: `« ${artifact.filename} » est livré : l'utilisateur le voit dans le fil et peut le télécharger.`,
      }),
    )
  },
})
