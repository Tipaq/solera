import { useQuery } from '@tanstack/react-query'
import {
  JOURNAL_DEFAULT_DAYS,
  type JournalDto,
} from '@solera/protocol'
import { api } from './api'
import { queryKeys } from './query-keys'

/**
 * Le Journal, d'un projet ou de tous.
 *
 * Une seule requête, et c'est le point : les sept sources sont assemblées et triées par
 * le serveur, parce que deux d'entre elles — les fusions de branche et les audits versés
 * — ne se lisent ni en base ni depuis le navigateur. Les rassembler ici aurait demandé
 * cinq appels, un tri local, et aurait tronqué la fenêtre différemment à chaque fois.
 */
export function useJournal(projectId: string | undefined, days = JOURNAL_DEFAULT_DAYS) {
  const scope = projectId ?? 'all'
  return useQuery({
    queryKey: queryKeys.journal(scope, days),
    queryFn: () =>
      api.get<JournalDto>(
        projectId
          ? `/api/projects/${projectId}/journal?days=${days}`
          : `/api/journal?days=${days}`,
      ),
    // Un journal n'est pas un tableau de bord : il regarde en arrière, et la ligne qui
    // vient d'apparaître peut attendre la prochaine ouverture. Plus long que le board
    // (15 s), parce qu'un `git log` par projet se paie à chaque relecture.
    staleTime: 60_000,
  })
}
