import { keepPreviousData, useQuery } from '@tanstack/react-query'
import {
  fuzzyTokens,
  matchFields,
  type FuzzyField,
  SEARCH_MIN_QUERY,
  type PaletteCatalogDto,
  type PaletteContentDto,
  type PaletteContentScope,
  type PaletteFilesDto,
} from '@solera/protocol'
import { api } from './api'
import { useDebounced } from './search'
import { queryKeys } from './query-keys'
import { splitPath } from './paths'

/**
 * Ce que la palette demande au serveur en plus des listes de la navigation.
 *
 * Le catalogue (les skills) se relit à chaque ouverture plutôt que de se tenir à jour :
 * un skill renommé ou éteint depuis la dernière fois doit s'y lire tel qu'il est.
 */
export function usePaletteCatalog(open: boolean) {
  return useQuery({
    queryKey: queryKeys.palette.catalog,
    queryFn: () => api.get<PaletteCatalogDto>('/api/palette/catalog'),
    enabled: open,
    staleTime: 0,
  })
}

/**
 * Fichiers de tous les projets visibles, rendus par projet.
 *
 * La conversation sous les yeux fait chercher son projet dans son répertoire, worktree
 * compris : c'est là que le fichier choisi s'ouvrira.
 */
export function usePaletteFiles(query: string, conversationId: string | null) {
  const settled = useDebounced(query.trim())

  const result = useQuery({
    queryKey: queryKeys.palette.files(settled, conversationId),
    queryFn: () => {
      const params = new URLSearchParams({ q: settled })
      if (conversationId) params.set('conversationId', conversationId)
      return api.get<PaletteFilesDto>(`/api/palette/files?${params}`)
    },
    enabled: settled.length > 0,
    // Sans lui, chaque frappe viderait la famille avant de la remplir.
    placeholderData: keepPreviousData,
    staleTime: 15_000,
  })
  return { ...result, data: settled.length > 0 ? result.data : undefined }
}

/**
 * Où la palette a été ouverte, pour le périmètre de la recherche dans le contenu : la
 * session sous les yeux (et le dossier de son worktree s'il en a un), ou le projet.
 */
export interface ContentContext {
  conversationId: string | null
  /** Le projet de la session, ou celui de la page. */
  projectId: string | null
  /** La session travaille dans un worktree : la racine du projet est un autre dossier. */
  inWorktree: boolean
  /** Son worktree a disparu : il n'y a plus de dossier de session où chercher. */
  worktreeGone: boolean
}

/**
 * Les périmètres qu'offre la pastille, du plus étroit au plus large (#462).
 *
 * Une session cherche d'abord dans son dossier ; la racine de son projet ne s'ajoute que
 * si elle en diffère, c'est-à-dire si la session est en worktree. Une page de projet
 * cherche dans ce projet. Tous les projets ferment toujours la liste. Un fil libre n'a
 * pas de dossier : il ne lui reste que tous les projets. Une session dont le worktree a
 * disparu non plus : elle commence à la racine de son projet.
 */
export function contentScopes(context: ContentContext): PaletteContentScope[] {
  const scopes: PaletteContentScope[] = []
  const session = Boolean(context.conversationId && context.projectId && !context.worktreeGone)
  if (session) scopes.push('session')
  if (context.projectId && (!session || context.inWorktree)) scopes.push('project')
  scopes.push('all')
  return scopes
}

/** Recherche dans le contenu des fichiers, sur un périmètre. */
export function usePaletteContent(query: string, scope: PaletteContentScope, context: ContentContext) {
  const settled = useDebounced(query.trim())
  const enabled = settled.length >= SEARCH_MIN_QUERY

  const result = useQuery({
    queryKey: queryKeys.palette.content(settled, scope, context.conversationId, context.projectId),
    queryFn: ({ signal }) => {
      const params = new URLSearchParams({ q: settled, scope })
      if (context.conversationId) params.set('conversationId', context.conversationId)
      if (context.projectId) params.set('projectId', context.projectId)
      // Le signal coupe la requête d'une frappe dépassée, et le serveur cesse de lire.
      return api.get<PaletteContentDto>(`/api/palette/content?${params}`, signal)
    },
    enabled,
    placeholderData: keepPreviousData,
    staleTime: 15_000,
  })
  return { ...result, data: enabled ? result.data : undefined }
}

/**
 * Classe une liste contre la saisie, chaque mot dans le champ où il vaut le plus.
 *
 * La correspondance floue est celle du serveur (`@solera/protocol`) : « power » ne
 * retrouve plus « ApprovalsReviewer » en piochant une lettre par mot, et « nimbus
 * cache » trouve une conversation de Nimbus qui parle de cache.
 */
export function rankByFields<T>(
  source: readonly T[],
  query: string,
  fields: (entry: T) => FuzzyField[],
  boost: (entry: T) => number = () => 0,
): T[] {
  const tokens = fuzzyTokens(query)
  if (tokens.length === 0) return [...source]
  return source
    .map((entry) => {
      const match = matchFields(fields(entry), tokens)
      return match ? { entry, score: match.score + boost(entry) } : null
    })
    .filter((entry) => entry !== null)
    .sort((a, b) => b.score - a.score)
    .map((entry) => entry.entry)
}

/**
 * Les poids d'un fichier, les mêmes que ceux du serveur qui les a présélectionnés : le
 * nom compte plus que le dossier, et le nom du projet ne fait que restreindre.
 */
export function fileFields(path: string, projectName: string): FuzzyField[] {
  const { dir, name } = splitPath(path)
  return [
    { text: name, weight: 1 },
    { text: dir, weight: 0.6, mode: 'strict' },
    { text: projectName, weight: 0.35, mode: 'strict' },
  ]
}
