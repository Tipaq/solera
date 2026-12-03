import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod4'
import { MAX_MEMORY_FILE_CHARS, MEMORY_INDEX_FILE, memoryFileSchema } from '@solera/protocol'
import { defineTool, toolText, type McpCaller } from '../mcp/tools.js'
import { deleteMemoryFile, indexMemoryNote, writeMemoryFile } from './store.js'

/**
 * `write_memory` et `delete_memory`, servis par le serveur (ADR 0004). Le dossier est
 * celui que la portée du jeton désigne (`McpSessionScope.memoryDir`), écrit sur l'hôte
 * comme le faisait le `.mjs`. `read_memory` reste au `.mjs` jusqu'au portage des lectures.
 */

const FILE_DESCRIPTION =
  "Nom du fichier, à plat et en `.md` : `MEMORY.md` pour l'index, sinon un nom court en kebab-case (`port-du-serveur-de-dev.md`)."

const BAD_FILE = "`file` doit être un nom de fichier `.md` à plat : lettres, chiffres, points, tirets et soulignés, sans dossier."

/**
 * Un fil libre n'a pas de projet : sa mémoire est celle de son compte, commune à tous
 * ses fils libres, et la description le dit.
 */
const forFreeThread = (description: string) => (caller: McpCaller) =>
  caller.kind === 'session' && caller.grant.scope.projectId === null
    ? { description: description.replaceAll('ce projet', 'tes fils libres') }
    : null

/** Le dossier de la session, ou null : la famille refusée laisse la portée vide. */
function memoryDir(caller: McpCaller): string | null {
  return caller.kind === 'session' && caller.grant.scope.memoryDir !== '' ? caller.grant.scope.memoryDir : null
}

const memoryLabel = (caller: McpCaller) =>
  caller.kind === 'session' && caller.grant.scope.projectId ? 'du projet' : 'de tes fils libres'

const UNAVAILABLE = "La mémoire n'est pas disponible dans cette session."

const WRITE_DESCRIPTION =
  "Écrit une note dans la mémoire de ce projet, comme on écrit un fichier : le contenu remplace la note s'il y en a une. Sert à retenir ce qui servira aux sessions suivantes et que le dépôt ne dit pas : une préférence de l'utilisateur, une décision et sa raison, un piège rencontré, une ressource externe. Une note commence par un en-tête `---` avec `name`, `description` (une ligne, sert à juger de sa pertinence) et `type` (`user`, `feedback`, `project` ou `reference`), puis le fait. L'index `MEMORY.md` gagne seul une ligne pour une note nouvelle ; il s'écrit aussi directement. Mets à jour une note existante plutôt que d'en créer une seconde sur le même sujet. Une règle que l'utilisateur fixe pour tous ses agents va plutôt dans SOLERA.md."

export const writeMemoryTool = defineTool({
  name: 'write_memory',
  description: WRITE_DESCRIPTION,
  family: 'agentMemory',
  listedFor: forFreeThread(WRITE_DESCRIPTION),
  schema: z.object({
    file: z.string().describe(FILE_DESCRIPTION),
    content: z.string().describe('Contenu entier de la note, en markdown.'),
  }),
  handler: async (args, ctx) => {
    const dir = memoryDir(ctx.caller)
    if (!dir) return toolText(UNAVAILABLE, true)
    const file = args.file.trim()
    if (!memoryFileSchema.safeParse(file).success) return toolText(BAD_FILE, true)
    if (args.content.length > MAX_MEMORY_FILE_CHARS) {
      return toolText(`Note trop longue (${args.content.length} caractères, ${MAX_MEMORY_FILE_CHARS} au plus).`, true)
    }
    await mkdir(dir, { recursive: true })
    await writeMemoryFile(dir, file, args.content)
    const indexed = file !== MEMORY_INDEX_FILE && (await indexMemoryNote(dir, file, args.content))
    return toolText(
      `Note « ${file} » écrite dans la mémoire ${memoryLabel(ctx.caller)}${indexed ? `, et ajoutée à ${MEMORY_INDEX_FILE}` : ''}. Les sessions suivantes, quel que soit leur CLI, la verront.`,
    )
  },
})

const DELETE_DESCRIPTION =
  "Retire une note de la mémoire de ce projet, et sa ligne de l'index. Pour une note devenue fausse ou sans objet."

export const deleteMemoryTool = defineTool({
  name: 'delete_memory',
  description: DELETE_DESCRIPTION,
  family: 'agentMemory',
  listedFor: forFreeThread(DELETE_DESCRIPTION),
  schema: z.object({ file: z.string().describe(FILE_DESCRIPTION) }),
  handler: async (args, ctx) => {
    const dir = memoryDir(ctx.caller)
    if (!dir) return toolText(UNAVAILABLE, true)
    const file = args.file.trim()
    if (!memoryFileSchema.safeParse(file).success) return toolText(BAD_FILE, true)
    if ((await readFile(join(dir, file), 'utf8').catch(() => null)) === null) return toolText(`Aucune note « ${file} ».`, true)
    await deleteMemoryFile(dir, file)
    return toolText(`Note « ${file} » retirée de la mémoire.`)
  },
})

export const MEMORY_TOOLS = [writeMemoryTool, deleteMemoryTool]
