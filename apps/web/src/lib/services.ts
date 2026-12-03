import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { ServicesDto } from '@solera/protocol'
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
