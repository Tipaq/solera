import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { MEMORY_INDEX_FILE, memoryFileSchema, type MemoryFileDto } from '@solera/protocol'

/**
 * Mémoire des agents, un dossier par projet sous `<data>/memory/projects/<id>`.
 *
 * Au format de la mémoire automatique de Claude Code, parce que c'est Claude qui l'écrit
 * nativement : Solera lui passe ce dossier en `autoMemoryDirectory` (sondé sur Claude
 * Code 2.1.286, les écritures y passent sans permission, comme dans le dossier par
 * défaut). Un dossier par projet et non par répertoire de travail, comme le fait Claude
 * seul : les worktrees d'un projet partagent ce qu'ils apprennent.
 *
 * Les outils MCP la lisent et y écrivent aussi pour Codex (`memory/mcp-tools.ts`) ; le
 * `.mjs` la sert encore au mode global, et doit rester d'accord sur la forme des noms.
 */

/** Trace de l'import de la mémoire Claude d'avant, pour ne le faire qu'une fois. */
const IMPORT_MARKER = '.imported-from.json'

/** Au-delà, l'index injecté à Codex pèse plus qu'il n'oriente. */
const MAX_INJECTED_INDEX_CHARS = 20_000

export function projectMemoryDir(root: string, projectId: string): string {
  return join(root, 'projects', projectId)
}

/**
 * La mémoire des fils libres d'un compte : une seule pour tous ses fils, et une par
 * compte.
 *
 * Un dossier par fil ne retiendrait rien — on ouvre un fil libre pour une question et
 * on n'y revient pas — alors que ce qu'un agent y apprend est précisément ce qui ne
 * relève d'aucun projet : qui est l'utilisateur, comment il travaille, ce qu'il a déjà
 * corrigé. C'est donc une mémoire personnelle, et elle a sa place à elle plutôt que
 * dans `projects/`, où elle se ferait prendre pour un projet.
 *
 * **Personnelle veut dire par compte.** Sans le segment `<userId>`, une instance à
 * plusieurs comptes versait ce que l'agent apprend de l'un dans les sessions de l'autre
 * — et sans rien d'autre pour le dire qu'un agent qui sait des choses qu'on ne lui a
 * jamais apprises. Un projet partagé a un propriétaire et des droits ; « qui est
 * l'utilisateur » n'en a pas, il n'y a que son compte.
 */
export function freeThreadMemoryDir(root: string, userId: string): string {
  const dir = join(root, 'threads', userId)
  mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * Le dossier où Claude Code range seul la mémoire d'un répertoire de travail : le chemin
 * dont chaque caractère hors lettres et chiffres devient un tiret.
 */
export function claudeNativeMemoryDir(cwd: string): string {
  const config = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
  return join(config, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'), 'memory')
}

function hasNotes(dir: string): boolean {
  return existsSync(dir) && readdirSync(dir).some((name) => name.endsWith('.md'))
}

/**
 * Le dossier de mémoire du projet, créé au besoin, avec la mémoire que Claude tenait
 * déjà pour ce workspace importée la première fois.
 *
 * Copiée et non déplacée : l'original reste là pour une session lancée hors de Solera.
 * L'import n'a lieu que dans un dossier encore vide, et une seule fois, d'où la trace :
 * sans elle, une mémoire vidée à la main se remplirait de nouveau au lancement suivant.
 */
export function ensureProjectMemory(root: string, projectId: string, workspacePath: string): string {
  const dir = projectMemoryDir(root, projectId)
  mkdirSync(dir, { recursive: true })
  const marker = join(dir, IMPORT_MARKER)
  if (existsSync(marker)) return dir

  const native = claudeNativeMemoryDir(workspacePath)
  const imported = !hasNotes(dir) && hasNotes(native)
  if (imported) cpSync(native, dir, { recursive: true, errorOnExist: false, force: false })
  writeFileSync(marker, JSON.stringify({ dir: imported ? native : null, at: Date.now() }))
  return dir
}

export function readImportMarker(dir: string): { dir: string; at: number } | null {
  try {
    const marker = JSON.parse(readFileSync(join(dir, IMPORT_MARKER), 'utf8')) as {
      dir: string | null
      at: number
    }
    return marker.dir ? { dir: marker.dir, at: marker.at } : null
  } catch {
    return null
  }
}

export async function listMemory(dir: string): Promise<MemoryFileDto[]> {
  const names = await readdir(dir).catch(() => [] as string[])
  const files = await Promise.all(
    names
      .filter((name) => memoryFileSchema.safeParse(name).success)
      .map(async (file) => {
        const path = join(dir, file)
        const info = await stat(path).catch(() => null)
        if (!info?.isFile()) return null
        return { file, content: await readFile(path, 'utf8'), updatedAt: info.mtimeMs }
      }),
  )
  return files
    .filter((file) => file !== null)
    .sort((a, b) =>
      a.file === MEMORY_INDEX_FILE ? -1 : b.file === MEMORY_INDEX_FILE ? 1 : a.file.localeCompare(b.file),
    )
}

export async function writeMemoryFile(dir: string, file: string, content: string): Promise<void> {
  memoryFileSchema.parse(file)
  await writeFile(join(dir, file), content, 'utf8')
}

/** Ce que l'en-tête d'une note dit d'elle, pour sa ligne d'index. */
function frontmatterField(content: string, field: string): string | null {
  const head = /^---\n([\s\S]*?)\n---/.exec(content)?.[1] ?? ''
  const line = head.split('\n').find((candidate) => candidate.startsWith(`${field}:`))
  return line ? line.slice(field.length + 1).trim().replace(/^["']|["']$/g, '') : null
}

/**
 * Ajoute à l'index la ligne d'une note qu'il ne cite pas encore, et dit s'il l'a fait.
 * Claude tient son index lui-même ; l'outil le fait pour que Codex n'ait pas à y penser,
 * et une note absente de l'index est une note que personne ne lira.
 */
export async function indexMemoryNote(dir: string, file: string, content: string): Promise<boolean> {
  const indexPath = join(dir, MEMORY_INDEX_FILE)
  const index = (await readFile(indexPath, 'utf8').catch(() => null)) ?? ''
  if (index.includes(`](${file})`)) return false
  const name = frontmatterField(content, 'name') ?? file.replace(/\.md$/, '')
  const description = frontmatterField(content, 'description')
  const line = `- [${name}](${file})${description ? ` — ${description}` : ''}`
  await writeFile(indexPath, index.trimEnd() ? `${index.trimEnd()}\n${line}\n` : `${line}\n`, 'utf8')
  return true
}

/**
 * Retire une note et sa ligne d'index : un pointeur vers un fichier absent tromperait.
 * `keepIndexLine` la garde, quand on le demande depuis l'interface : la page la montre
 * alors comme orpheline, et « Réparer l'index » la retire.
 */
export async function deleteMemoryFile(dir: string, file: string, keepIndexLine = false): Promise<void> {
  memoryFileSchema.parse(file)
  await rm(join(dir, file), { force: true })
  if (file === MEMORY_INDEX_FILE || keepIndexLine) return
  const indexPath = join(dir, MEMORY_INDEX_FILE)
  const index = await readFile(indexPath, 'utf8').catch(() => null)
  if (index === null) return
  const kept = index.split('\n').filter((line) => !line.includes(`](${file})`))
  await writeFile(indexPath, kept.join('\n'), 'utf8')
}

/**
 * La mémoire telle qu'on la donne à Codex en début de session : l'index, et de quoi
 * lire et écrire les notes. Claude n'en a pas besoin, il charge l'index de lui-même.
 * Null quand il n'y a ni index ni moyen d'écrire : rien à dire.
 *
 * `scope` dit de quelle mémoire il s'agit, parce que ce n'est pas la même : un fil libre
 * n'a pas de projet, et la sienne est celle de son compte, commune à tous ses fils et à
 * aucun projet (`freeThreadMemoryDir`). L'annoncer comme la mémoire d'un projet y ferait
 * ranger des notes sur un chantier dont les autres fils libres n'ont que faire.
 */
export function memoryAppendixForCodex(
  dir: string,
  soleraMcp: boolean,
  scope: 'project' | 'account' = 'project',
): string | null {
  let index = ''
  try {
    index = readFileSync(join(dir, MEMORY_INDEX_FILE), 'utf8').trim()
  } catch {
    // Pas encore d'index.
  }
  if (!index && !soleraMcp) return null
  if (index.length > MAX_INJECTED_INDEX_CHARS) {
    index = `${index.slice(0, MAX_INJECTED_INDEX_CHARS)}\n… (index tronqué, la suite est dans ${MEMORY_INDEX_FILE})`
  }

  const parts = [
    scope === 'project'
      ? `# Mémoire du projet\n\nNotes que les sessions précédentes, quel que soit leur CLI, ont prises sur ce projet. Elles sont dans \`${dir}\`, une par fichier : lis avec \`cat\` celles qui touchent ta tâche. Une note peut avoir vieilli ; vérifie-la avant de t'appuyer dessus.`
      : `# Ta mémoire\n\nNotes que les sessions précédentes ont prises hors de tout projet, quel que soit leur CLI : ce que tu sais de l'utilisateur et de sa façon de travailler. Elles sont dans \`${dir}\`, une par fichier : lis avec \`cat\` celles qui touchent ta tâche. Une note peut avoir vieilli ; vérifie-la avant de t'appuyer dessus.`,
    index ? `## ${MEMORY_INDEX_FILE}\n\n${index}` : 'La mémoire est encore vide.',
  ]
  if (soleraMcp) {
    parts.push(
      `Pour retenir un fait qui servira aux sessions suivantes et que ${scope === 'project' ? 'le dépôt' : 'cette conversation'} ne dit pas (une préférence de l'utilisateur, une décision, un piège rencontré), écris une note avec \`write_memory\` du serveur \`solera\` : un fichier markdown avec un en-tête \`name\`, \`description\` et \`type\` (\`user\`, \`feedback\`, \`project\` ou \`reference\`), puis le fait. Corrige ou retire une note fausse avec \`write_memory\` et \`delete_memory\`. Une règle que l'utilisateur fixe pour tous ses agents va plutôt dans SOLERA.md.`,
    )
  }
  return parts.join('\n\n')
}
