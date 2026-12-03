import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import {
  SEARCH_MARK_CLOSE,
  SEARCH_MARK_OPEN,
  SEARCH_MIN_QUERY,
  type SearchMessageDto,
} from '@solera/protocol'
import { api } from './api'
import { queryKeys } from './query-keys'

/** Frappe moyenne : en dessous, on interroge le serveur à chaque lettre pour rien. */
const DEBOUNCE_MS = 200

export function useDebounced<T>(value: T, delay = DEBOUNCE_MS): T {
  const [settled, setSettled] = useState(value)

  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), delay)
    return () => clearTimeout(timer)
  }, [value, delay])

  return settled
}

/**
 * Recherche dans le contenu des messages.
 *
 * `keepPreviousData` : sans lui, chaque frappe vide la liste avant de la remplir, et la
 * section clignote alors qu'elle affichait déjà une réponse valable.
 */
export function useMessageSearch(query: string) {
  const settled = useDebounced(query)

  return useQuery({
    queryKey: queryKeys.search(settled),
    queryFn: () => api.get<SearchMessageDto[]>(`/api/search?q=${encodeURIComponent(settled)}`),
    enabled: settled.trim().length >= SEARCH_MIN_QUERY,
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  })
}

export interface ExcerptPart {
  text: string
  /** Vrai si ce fragment est l'une des correspondances trouvées. */
  hit: boolean
}

/**
 * Découpe un extrait sur les bornes posées par SQLite.
 *
 * Les correspondances arrivent encadrées par deux caractères de contrôle plutôt que
 * par du balisage : le rendu reste du texte, sans jamais injecter de HTML venu de la
 * base.
 */
export function splitExcerpt(excerpt: string): ExcerptPart[] {
  const parts: ExcerptPart[] = []
  let rest = excerpt

  for (;;) {
    const open = rest.indexOf(SEARCH_MARK_OPEN)
    const close = open === -1 ? -1 : rest.indexOf(SEARCH_MARK_CLOSE, open)
    if (open === -1 || close === -1) break

    if (open > 0) parts.push({ text: rest.slice(0, open), hit: false })
    parts.push({ text: rest.slice(open + 1, close), hit: true })
    rest = rest.slice(close + 1)
  }

  if (rest) parts.push({ text: rest, hit: false })
  return parts
}
