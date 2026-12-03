import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { AttachmentDto } from '@solera/protocol'
import { api } from './api'
import { uploadAttachment } from './attachments'
import { queryKeys } from './query-keys'

/** Un fichier refusé à l'envoi, et pourquoi quand le serveur l'a dit. */
export interface FailedUpload {
  name: string
  message: string | null
}

/**
 * Les fichiers joints à une carte : la liste, l'envoi et le retrait. Chaque geste relit
 * aussi les cartes du projet, dont la tuile compte les fichiers.
 */
export function useCardAttachments(cardId: string, projectId: string) {
  const client = useQueryClient()
  const endpoint = `/api/cards/${cardId}/attachments`
  const key = queryKeys.cardAttachments(cardId)
  const files = useQuery({ queryKey: key, queryFn: () => api.get<AttachmentDto[]>(endpoint) })
  const refresh = async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey: key }),
      client.invalidateQueries({ queryKey: queryKeys.cards.ofProject(projectId) }),
    ])
  }
  const upload = useMutation({
    /** Rend les fichiers refusés : un échec n'arrête pas les suivants. */
    mutationFn: async (selected: File[]): Promise<FailedUpload[]> => {
      const failed: FailedUpload[] = []
      // Envoi séquentiel : plusieurs vidéos ne saturent pas la mémoire du serveur.
      for (const file of selected) {
        try {
          await uploadAttachment(file, endpoint)
        } catch (error) {
          failed.push({ name: file.name, message: error instanceof Error ? error.message : null })
        }
      }
      return failed
    },
    onSettled: refresh,
  })
  const remove = useMutation({ mutationFn: (id: string) => api.delete(`${endpoint}/${id}`), onSuccess: refresh })
  return { files, upload, remove }
}
