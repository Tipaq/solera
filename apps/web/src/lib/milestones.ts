import { useMemo } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  type AgentConfig,
  type CardRunPlanDto,
  type CardRunDto,
  type CardRunMode,
  type PortfolioCardRunsDto,
  type UpdateCardRunBody,
} from '@solera/protocol'
import { api } from './api'
import { queryKeys } from './query-keys'

/**
 * Lancer un jalon (#72) : l'aperçu, le pilotage et sa conduite. Le serveur pilote ; ces
 * hooks ne font que lire ce qu'il en dit et lui transmettre les gestes.
 */

const runKey = (cardId: string) => ['milestone-run', cardId]
const planKey = (cardId: string) => ['milestone-plan', cardId]
/** Le préfixe des listes de jalons lancés : une pause doit rafraîchir celle du projet. */
const ACTIVE_PREFIX = 'milestone-runs'

/** Un jalon qui tourne se relit à ce rythme : c'est la vue de qui travaille où. */
const LIVE_REFETCH_MS = 3_000

/** Le pilotage d'une carte parente ; `null` si elle n'a jamais été lancée. */
export function useMilestoneRun(cardId: string, enabled: boolean) {
  return useQuery({
    queryKey: runKey(cardId),
    queryFn: () => api.get<CardRunDto | null>(`/api/cards/${cardId}/run`),
    enabled,
    refetchInterval: (query) => {
      const state = query.state.data?.state
      return state === 'running' || state === 'paused' ? LIVE_REFETCH_MS : false
    },
  })
}

/** Sans jalon lancé, le projet se relit moins souvent : on attend seulement qu'il parte. */
const IDLE_REFETCH_MS = 15_000

/**
 * Les jalons lancés de tous les projets (le portefeuille, #240), d'une requête, par
 * projet. Sous le préfixe des listes de projet : une pause ou un arrêt les relit aussi.
 */
export function usePortfolioActiveMilestones(): ReadonlyMap<string, CardRunDto[]> {
  const { data } = useQuery({
    queryKey: [ACTIVE_PREFIX, PORTFOLIO],
    queryFn: () => api.get<PortfolioCardRunsDto>('/api/card-runs/active'),
    refetchInterval: (query) => (Object.keys(query.state.data?.projects ?? {}).length > 0 ? LIVE_REFETCH_MS : IDLE_REFETCH_MS),
  })
  return useMemo(() => new Map(Object.entries(data?.projects ?? {})), [data])
}

/** La clé du portefeuille sous le préfixe : aucun identifiant de projet ne la prend. */
const PORTFOLIO = '*'

/** Ce que ferait le lancement, lu à l'ouverture de l'aperçu et jamais mis en cache. */
export function useMilestonePlan(cardId: string, enabled: boolean) {
  return useQuery({
    queryKey: planKey(cardId),
    queryFn: () => api.get<CardRunPlanDto>(`/api/cards/${cardId}/run/plan`),
    enabled,
    staleTime: 0,
    gcTime: 0,
  })
}

export function useLaunchMilestone(projectId: string, cardId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    // Sans `config`, le CLI d'une session neuve du projet (#197, « comme une session neuve »).
    mutationFn: (body: {
      mode?: CardRunMode
      concurrency: number
      config?: AgentConfig
      cards?: Record<string, AgentConfig>
      confined: boolean | null
    }) =>
      api.post<CardRunDto>(`/api/cards/${cardId}/run`, body),
    onSuccess: (run) => {
      queryClient.setQueryData(runKey(cardId), run)
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards.ofProject(projectId) })
      // Celle du projet et celle du portefeuille.
      void queryClient.invalidateQueries({ queryKey: [ACTIVE_PREFIX] })
    },
  })
}

export function useUpdateMilestone(cardId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (body: UpdateCardRunBody) => api.patch<CardRunDto>(`/api/cards/${cardId}/run`, body),
    onSuccess: (run) => {
      queryClient.setQueryData(runKey(cardId), run)
      // Le bandeau et la frise suivent : une pause s'y lit, un arrêt les retire.
      void queryClient.invalidateQueries({ queryKey: [ACTIVE_PREFIX] })
    },
  })
}
