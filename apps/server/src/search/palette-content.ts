import { join } from 'node:path'
import type { ContentFileDto, ContentMatchDto, PaletteContentDto, PaletteContentGroupDto } from '@solera/protocol'
import { workspaceListing } from './palette-files.js'
import { matcher, matchesOf, readText } from './search-files.js'

/**
 * Recherche dans le contenu des fichiers, pour la palette (#462).
 *
 * Celle du panneau (`searchContent`) parcourt un seul dossier et rend jusqu'à deux mille
 * lignes ; la palette en montre une douzaine, et peut chercher dans tous les projets à la
 * fois. D'où des plafonds bien plus bas, et la liste des fichiers prise à `git ls-files`
 * (celle de la famille *Fichiers*, gardée un court moment) plutôt qu'à une marche du
 * disque : ce que git ignore n'est pas ce qu'on cherche, et la liste sert à toutes les
 * frappes d'une même saisie.
 *
 * Les répertoires sont lus dans l'ordre où on les donne, le plus proche d'abord : quand
 * un plafond tombe, c'est le plus lointain qui manque.
 */

/** Lignes rendues en tout : la famille en montre trois, douze une fois dépliée. */
const MAX_MATCHES = 60
/** Par fichier : un fichier qui répète le mot ne doit pas occuper toute la famille. */
const MAX_MATCHES_PER_FILE = 3
/** Fichiers lus par répertoire : au-delà, le dépôt est trop gros pour une frappe. */
const MAX_FILES_READ = 20_000
/** Lectures en même temps dans un répertoire. */
const READ_CONCURRENCY = 16

/** Fichiers générés qu'on ne lit pas : ils répètent le code qu'on cherche, sans en être. */
const GENERATED = /(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock|[^/]+\.min\.(js|css)|[^/]+\.map)$/

export interface ContentSearchTarget {
  projectId: string | null
  conversationId: string | null
  cwd: string
}

export async function searchPaletteContent(
  targets: readonly ContentSearchTarget[],
  query: string,
  signal?: AbortSignal,
): Promise<PaletteContentDto> {
  // Un terme littéral, sans égard à la casse : la palette n'a pas les options du panneau.
  const expression = matcher({ query, caseSensitive: false, wholeWord: false, regex: false, include: '', exclude: '' })
  const groups: PaletteContentGroupDto[] = []
  let found = 0
  let truncated = false

  for (const target of targets) {
    if (signal?.aborted || found >= MAX_MATCHES) {
      truncated = true
      break
    }
    const { paths } = await workspaceListing(target.cwd)
    const candidates = paths.filter((path) => !GENERATED.test(path))
    if (candidates.length > MAX_FILES_READ) truncated = true

    const files: ContentFileDto[] = []
    const shown = candidates.slice(0, MAX_FILES_READ)
    for (let start = 0; start < shown.length; start += READ_CONCURRENCY) {
      if (signal?.aborted || found >= MAX_MATCHES) {
        truncated = truncated || start < shown.length
        break
      }
      const batch = await Promise.all(
        shown.slice(start, start + READ_CONCURRENCY).map(async (path) => {
          const content = await readText(join(target.cwd, path))
          return content === null ? null : matchFile(path, content, expression)
        }),
      )
      for (const file of batch) {
        if (!file) continue
        if (found >= MAX_MATCHES) {
          truncated = true
          break
        }
        const matches = file.matches.slice(0, MAX_MATCHES - found)
        files.push({ ...file, matches })
        found += matches.length
      }
    }
    if (files.length > 0) groups.push({ projectId: target.projectId, conversationId: target.conversationId, files })
  }

  return { groups, truncated }
}

function matchFile(path: string, content: string, expression: RegExp): ContentFileDto | null {
  const matches: ContentMatchDto[] = []
  let total = 0
  const lines = content.split('\n')
  for (let index = 0; index < lines.length; index++) {
    const match = matchesOf(index + 1, lines[index] as string, expression)
    if (!match) continue
    total += match.ranges.length
    if (matches.length < MAX_MATCHES_PER_FILE) matches.push(match)
  }
  return total === 0 ? null : { path, matches, total }
}
