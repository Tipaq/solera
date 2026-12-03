import { readFile, stat } from 'node:fs/promises'
import { sql } from 'drizzle-orm'
import { z } from 'zod4'
import { MAX_PROJECT_IMAGE_BYTES } from '@solera/protocol'
import { globalCaller, visibleProjects } from '../mcp/global.js'
import { sessionPaths } from '../mcp/paths.js'
import { defineTool, projectSession, toolText } from '../mcp/tools.js'
import { WORKING_SQL } from '../sessions/activity-text.js'
import { ago, errorMessage } from '../text.js'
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

interface ProjectRow {
  id: string
  name: string
  path: string
  working: number | null
  lastActivity: number | null
}

/**
 * `list_projects`, du seul mode global : les projets que le jeton atteint
 * (`visibleProjects`), avec leur dossier, leurs sessions qui travaillent et leur dernière
 * activité.
 */
export const listProjectsTool = defineTool({
  name: 'list_projects',
  mode: 'global',
  description:
    "Liste les projets de cette instance Solera que ton compte voit, avec leur dossier, leurs sessions en train de travailler et leur dernière activité. Les autres outils prennent un paramètre `project` : le nom ou l'identifiant rendus ici. Appelle cet outil en premier quand tu ne sais pas sous quel nom Solera connaît un projet.",
  family: 'soleraMcp',
  schema: z.object({}),
  handler: (_args, ctx) => {
    const visible = visibleProjects(ctx, globalCaller(ctx)).map((row) => row.id)
    if (visible.length === 0) return toolText('Aucun projet que ce compte voie dans cette instance.')
    const rows = ctx.app.db.all<ProjectRow>(sql`
      SELECT p.id AS id, p.name AS name, p.workspace_path AS path,
             sum(CASE WHEN ${WORKING_SQL} THEN 1 ELSE 0 END) AS working,
             max(c.updated_at) AS lastActivity
      FROM projects AS p
      LEFT JOIN conversations AS c ON c.project_id = p.id AND c.archived_at IS NULL
      WHERE p.id IN (SELECT value FROM json_each(${JSON.stringify(visible)}))
      GROUP BY p.id
      ORDER BY p.position, p.name`)
    return toolText(
      [
        `${rows.length} projet(s) :`,
        ...rows.map(
          (row) =>
            `- ${row.name} (id ${row.id}) — ${row.path}${row.working ? ` — ${row.working} session(s) en train de travailler` : ''}${row.lastActivity ? ` — dernière activité ${ago(row.lastActivity)}` : ' — aucune conversation'}`,
        ),
      ].join('\n'),
    )
  },
})
