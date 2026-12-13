import { useQuery } from '@tanstack/react-query'
import type {
  PortfolioPullRequestsDto,
  ProjectPullRequestListDto,
} from '@solera/protocol'
import { api } from './api'
import { queryKeys } from './query-keys'

/**
 * Les PR d'un projet, une par branche, pour les badges de l'onglet Activité (#115).
 *
 * Une seule requête par projet, que toutes les lignes lisent. Le serveur ne relit la
 * forge qu'une fois par minute : relire ici plus souvent ne ferait que resservir son
 * cache.
 */
export function usePullRequests(projectId: string | undefined) {
  return useQuery({
    queryKey: queryKeys.pullRequests.ofProject(projectId ?? ''),
    queryFn: () => api.get<ProjectPullRequestListDto>(`/api/projects/${projectId}/pull-requests`),
    enabled: Boolean(projectId),
    staleTime: 30_000,
    refetchInterval: 60_000,
  })
}

/** Les mêmes pour tous les projets visibles, d'une requête : l'Activité du portefeuille (#117). */
export function usePortfolioPullRequests(enabled = true) {
  return useQuery({
    queryKey: queryKeys.pullRequests.all,
    queryFn: () => api.get<PortfolioPullRequestsDto>('/api/pull-requests'),
    enabled,
    staleTime: 30_000,
    refetchInterval: 60_000,
  })
}
