import { mkdir, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod4'
import { MAX_MEMORY_FILE_CHARS, MEMORY_INDEX_FILE, memoryFileSchema } from '@solera/protocol'
import { globalVariant } from '../mcp/global.js'
import { defineTool, toolText, type McpCaller, type McpToolContext } from '../mcp/tools.js'
import { deleteMemoryFile, indexMemoryNote, projectMemoryDir, writeMemoryFile } from './store.js'

/**
 * `write_memory`, qui retire aussi une note (#366), servi par le serveur (ADR 0004). Le
 * dossier est celui que la portée du jeton désigne (`McpSessionScope.memoryDir`), lu et
 * écrit sur l'hôte.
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
    ? { description: description.replaceAll('ce projet', 'tes sessions libres') }
    : null

/**
 * Le dossier de la session, ou null : la famille refusée laisse la portée vide. En mode
 * global, celui du projet de l'appel, ou sans projet celui du compte, le même que ses
 * fils libres (`freeThreadMemoryDir`) ; la mémoire y suit l'interrupteur de l'instance.
 */
function memoryDir({ caller, app, project }: McpToolContext): string | null {
  if (caller.kind === 'session') return caller.grant.scope.memoryDir !== '' ? caller.grant.scope.memoryDir : null
  const root = app.config.mcp.agentMemory ? app.config.paths.memory : ''
  if (!root) return null
  return project ? projectMemoryDir(root, project) : join(root, 'threads', caller.user.id)
}

function memoryLabel({ caller, project }: McpToolContext): string {
  if (caller.kind === 'global') return project ? 'du projet' : 'de ton compte'
  return caller.grant.scope.projectId ? 'du projet' : 'de tes sessions libres'
}

const UNAVAILABLE = "La mémoire n'est pas disponible dans cette session."

/** En session, la lecture se fait avec `cat` (le prompt le dit) ; ici, lire une note ou savoir si elle existe. */
const readNote = (dir: string, file: string) => readFile(join(dir, file), 'utf8').catch(() => null)

/** Les notes de la mémoire, index d'abord. */
async function memoryFiles(dir: string): Promise<string[]> {
  const names = await readdir(dir).catch(() => [] as string[])
  return names
    .filter((name) => memoryFileSchema.safeParse(name).success)
    .sort((a, b) => (a === MEMORY_INDEX_FILE ? -1 : b === MEMORY_INDEX_FILE ? 1 : a.localeCompare(b)))
}

const READ_DESCRIPTION =
  "Lit la mémoire de ce projet, les notes que les sessions précédentes, quel que soit leur CLI, ont prises : sans `file`, l'index `MEMORY.md` et la liste des notes ; avec `file`, la note entière. Une note peut avoir vieilli : vérifie-la avant de t'appuyer dessus. Lis avant d'écrire : `write_memory` remplace la note."

/**
 * Seulement en mode global (#790) : une session lit sa mémoire avec `cat` (le dossier lui
 * est ouvert, confinée ou en conteneur), un client hors session n'a aucun système de
 * fichiers et écraserait des notes qu'il n'a jamais vues.
 */
const readMemoryTool = defineTool({
  name: 'read_memory',
  description: READ_DESCRIPTION,
  family: 'agentMemory',
  schema: z.object({ file: z.string().describe("Note à lire. Omettre pour l'index.").optional() }),
  handler: async (args, ctx) => {
    const dir = memoryDir(ctx)
    if (!dir) return toolText(UNAVAILABLE, true)
    const file = args.file?.trim() ?? ''
    if (file) {
      const content = memoryFileSchema.safeParse(file).success ? await readNote(dir, file) : null
      if (content === null) return toolText(`Aucune note « ${file} ». read_memory sans \`file\` les liste.`, true)
      return toolText(content)
    }
    const files = await memoryFiles(dir)
    if (files.length === 0) return toolText('Mémoire vide.')
    const index = await readNote(dir, MEMORY_INDEX_FILE)
    return toolText(
      [
        `Mémoire ${memoryLabel(ctx)} :`,
        index ? `${MEMORY_INDEX_FILE} :\n\n${index.trim()}` : `Pas de ${MEMORY_INDEX_FILE}.`,
        `Notes : ${files.filter((candidate) => candidate !== MEMORY_INDEX_FILE).join(', ') || 'aucune'}.`,
      ].join('\n\n'),
    )
  },
})

const WRITE_DESCRIPTION =
  "Écrit une note dans la mémoire de ce projet, comme on écrit un fichier : le contenu remplace la note s'il y en a une. Sert à retenir ce qui servira aux sessions suivantes et que le dépôt ne dit pas : une préférence de l'utilisateur, une décision et sa raison, un piège rencontré, une ressource externe. Une note commence par un en-tête `---` avec `name`, `description` (une ligne, sert à juger de sa pertinence) et `type` (`user`, `feedback`, `project` ou `reference`), puis le fait. L'index `MEMORY.md` gagne seul une ligne pour une note nouvelle ; il s'écrit aussi directement. Mets à jour une note existante plutôt que d'en créer une seconde sur le même sujet. `delete: true` retire une note devenue fausse ou sans objet, et sa ligne de l'index. Une règle que l'utilisateur fixe pour tous ses agents va plutôt dans SOLERA.md."

export const writeMemoryTool = defineTool({
  name: 'write_memory',
  description: WRITE_DESCRIPTION,
  family: 'agentMemory',
  listedFor: forFreeThread(WRITE_DESCRIPTION),
  schema: z.object({
    file: z.string().describe(FILE_DESCRIPTION),
    content: z.string().describe('Contenu entier de la note, en markdown. Requis, sauf avec `delete`.').optional(),
    delete: z.boolean().describe('Vrai pour retirer la note au lieu de l’écrire.').optional(),
  }),
  handler: async (args, ctx) => {
    const dir = memoryDir(ctx)
    if (!dir) return toolText(UNAVAILABLE, true)
    const file = args.file.trim()
    if (!memoryFileSchema.safeParse(file).success) return toolText(BAD_FILE, true)
    if (args.delete === true) {
      if (args.content !== undefined) return toolText('Donne soit `content` pour écrire la note, soit `delete: true` pour la retirer, pas les deux.', true)
      if ((await readNote(dir, file)) === null) return toolText(`Aucune note « ${file} ».`, true)
      await deleteMemoryFile(dir, file)
      return toolText(`Note « ${file} » retirée de la mémoire.`)
    }
    const { content } = args
    if (content === undefined) return toolText('Le paramètre `content` est requis : le contenu entier de la note.', true)
    if (content.length > MAX_MEMORY_FILE_CHARS) {
      return toolText(`Note trop longue (${content.length} caractères, ${MAX_MEMORY_FILE_CHARS} au plus).`, true)
    }
    await mkdir(dir, { recursive: true })
    await writeMemoryFile(dir, file, content)
    const indexed = file !== MEMORY_INDEX_FILE && (await indexMemoryNote(dir, file, content))
    return toolText(
      `Note « ${file} » écrite dans la mémoire ${memoryLabel(ctx)}${indexed ? `, et ajoutée à ${MEMORY_INDEX_FILE}` : ''}. Les sessions suivantes, quel que soit leur CLI, la verront.`,
    )
  },
})

export const MEMORY_TOOLS = [writeMemoryTool]

const ACCOUNT_MEMORY = 'Omettre pour la mémoire de ton compte, celle que partagent tes sessions libres.'

export const MEMORY_GLOBAL_TOOLS = [
  globalVariant(readMemoryTool, { project: 'optional', omitted: ACCOUNT_MEMORY }),
  globalVariant(writeMemoryTool, { project: 'optional', omitted: ACCOUNT_MEMORY, writes: true }),
]
