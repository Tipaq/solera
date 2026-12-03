import { readFile, stat } from 'node:fs/promises'
import { z } from 'zod4'
import { MAX_PROJECT_IMAGE_BYTES } from '@solera/protocol'
import { sessionPaths } from '../mcp/paths.js'
import { defineTool, projectSession, toolText } from '../mcp/tools.js'
import { errorMessage } from '../text.js'
import { sniffProjectImage, writeProjectImage } from './image.js'

/**
 * `set_project_image`, servi par le serveur (ADR 0004). Le fichier se lit sur l'hôte,
 * dans le handler, comme le faisait le `.mjs` lancé sur l'hôte avec le même compte :
 * aucune route ne sert ce chemin, la lecture reste celle d'un appel d'outil.
 */
export const setProjectImageTool = defineTool({
  name: 'set_project_image',
  description:
    "Pose ou remplace l'image de ce projet dans Solera, celle qui le fait reconnaître d'un coup d'œil dans la navigation. Elle s'affiche en tout petit, dans un carré : préfère une icône ou un logo sans texte à une bannière. Sources, dans l'ordre : un logo ou une icône déjà dans le dépôt ; à défaut un SVG simple que tu dessines pour évoquer le projet, ou une image générée si tu as un outil pour ça, et dans ces deux cas passe `provisional: true`. Appelle aussi cet outil quand le projet gagne un vrai logo ou en change, pour que l'image suive.",
  family: 'soleraMcp',
  offered: projectSession,
  schema: z.object({
    path: z
      .string()
      .describe(
        'Chemin absolu du fichier image : PNG, JPEG, GIF, WebP ou SVG, carré de préférence, 1 Mo au plus. Le fichier est copié, il peut être supprimé ensuite.',
      ),
    provisional: z
      .boolean()
      .describe(
        "Vrai quand l'image est une solution d'attente, dessinée ou générée faute de logo dans le projet : les sessions suivantes se verront rappeler de la remplacer dès qu'un vrai logo existe. Faux, par défaut, quand c'est le logo du projet.",
      )
      .optional(),
  }),
  handler: async (args, ctx) => {
    const { caller } = ctx
    if (caller.kind !== 'session' || caller.grant.scope.projectId === null) return toolText('Outil inconnu : set_project_image', true)
    const path = args.path.trim()
    if (!path) return toolText('Le paramètre `path` est requis.', true)

    const paths = sessionPaths(caller)
    const file = paths.onHost(path)
    let data: Buffer
    try {
      // La taille avant la lecture : un chemin qui désigne par erreur une vidéo ou une
      // archive ne doit pas passer par la mémoire pour être refusé.
      const info = await stat(file)
      if (!info.isFile()) return toolText(`${paths.seen(file)} n'est pas un fichier.`, true)
      if (info.size > MAX_PROJECT_IMAGE_BYTES) {
        return toolText(
          `Image trop lourde (${Math.round(info.size / 1024)} Ko, ${MAX_PROJECT_IMAGE_BYTES / 1024} Ko au plus). Elle s'affiche en quelques dizaines de pixels : réduis-la à 256 pixels de côté et recommence.`,
          true,
        )
      }
      data = await readFile(file)
    } catch (err) {
      return toolText(`Lecture de ${paths.seen(file)} impossible : ${errorMessage(err)}`, true)
    }

    const mimeType = sniffProjectImage(data)
    if (!mimeType) {
      return toolText(`${paths.seen(file)} n'est pas une image reconnue. Formats acceptés : PNG, JPEG, GIF, WebP, SVG.`, true)
    }

    const provisional = args.provisional === true
    writeProjectImage(ctx.app.db, caller.grant.scope.projectId, { mimeType, data, provisional })
    // La navigation relit les projets, et l'image avec eux.
    ctx.services.bus?.emit('lists', { conversationId: caller.grant.conversationId })
    return toolText(
      provisional
        ? 'Image du projet posée, marquée provisoire : les sessions suivantes se verront rappeler de la remplacer quand le projet aura un vrai logo.'
        : 'Image du projet mise à jour.',
    )
  },
})
