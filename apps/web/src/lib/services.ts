import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { ServiceAppAction, ServiceEnvironmentAction, ServiceEnvironmentLogDto, ServicesDto } from '@solera/protocol'
import { api } from './api'
import { queryKeys } from './query-keys'

/** Une seule requête pour la page Services et « Lancés par les sessions ». */

/** Ce qui tourne sur la machine pour Solera, relu toutes les 5 s. */
export function useServices() {
  return useQuery({
    queryKey: queryKeys.services.all,
    queryFn: () => api.get<ServicesDto>('/api/services'),
    refetchInterval: 5000,
  })
}

/** Arrête un processus de la liste et tout ce qui en descend. */
export function stopService(id: string): Promise<unknown> {
  return api.post(`/api/services/${encodeURIComponent(id)}/stop`)
}

export function useStopService() {
  const client = useQueryClient()
  return useMutation({
    mutationFn: stopService,
    onSuccess: () => { void client.invalidateQueries({ queryKey: queryKeys.services.all }) },
  })
}

/** Démarre, arrête ou relance une application déclarée. */
export function useServiceAppControl() {
  const client = useQueryClient()
  return useMutation({
    mutationFn: ({ id, action }: { id: string; action: ServiceAppAction }) =>
      api.post(`/api/services/apps/${encodeURIComponent(id)}/${action}`),
    onSuccess: () => { void client.invalidateQueries({ queryKey: queryKeys.services.all }) },
  })
}

/** Un geste sur un dev container : démarrer, arrêter, reconstruire. */
export function useServiceEnvironmentAction() {
  const client = useQueryClient()
  return useMutation({
    mutationFn: ({ id, action }: { id: string; action: ServiceEnvironmentAction }) =>
      api.post(`/api/services/environments/${encodeURIComponent(id)}/${action}`),
    onSuccess: () => { void client.invalidateQueries({ queryKey: queryKeys.services.all }) },
  })
}

/** Le journal d'un dev container, relu toutes les 2 s pendant un démarrage. */
export function useEnvironmentLog(id: string, live: boolean) {
  return useQuery({
    queryKey: queryKeys.services.environmentLog(id),
    queryFn: () => api.get<ServiceEnvironmentLogDto>(`/api/services/environments/${encodeURIComponent(id)}/log`),
    refetchInterval: live ? 2000 : false,
  })
}
