import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { ArtifactListItemDto, ArtifactUsageDto } from '@solera/protocol'
import { api } from './api'

/**
 * La page Artefacts et ses réglages. L'espace occupé et la liste bougent ensemble —
 * supprimer un artefact libère peut-être un contenu — donc une mutation invalide les deux.
 */

const LIST_KEY = ['artifacts']
const USAGE_KEY = ['artifacts', 'usage']

/** Valeur de `?projet=` pour les fils sans projet, la même que celle de la page Sessions. */
export const NO_PROJECT_FILTER = 'none'

export function useArtifacts(project: string | null) {
  return useQuery({
    queryKey: [...LIST_KEY, 'list', project],
    queryFn: () => api.get<ArtifactListItemDto[]>(`/api/artifacts${project ? `?projet=${encodeURIComponent(project)}` : ''}`),
  })
}

export function useArtifactUsage(enabled = true) {
  return useQuery({
    queryKey: USAGE_KEY,
    queryFn: () => api.get<ArtifactUsageDto>('/api/artifacts/usage'),
    enabled,
  })
}

export function useDeleteArtifact() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => api.delete<void>(`/api/artifacts/${id}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: LIST_KEY }),
  })
}

export function useArtifactCleanup() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: () => api.post<{ files: number; bytes: number }>('/api/artifacts/cleanup', {}),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: LIST_KEY }),
  })
}
