import { useMemo } from 'react'
import { boardModel, type BoardModel } from './board-model'
import type { StatusOf } from './card-state'
import { useCards } from './cards'
import { useLiveCardStatuses } from './live-card-statuses'

/**
 * Les tuiles et les jalons du Tableau d'un projet (B-2), au statut vivant des sessions.
 * Pas de déplacement local : un glissement passe par `useMoveCard`, qui écrit le cache.
 */
export function useBoardData(projectId: string | undefined): BoardModel & {
  /** Le statut vivant d'une session, pour qui doit savoir où mène une carte. */
  statusOf: StatusOf
  isPending: boolean
  isError: boolean
  refetch: () => void
} {
  const { data: cards, isPending, isError, refetch } = useCards(projectId)
  const statusOf = useLiveCardStatuses(cards)
  const model = useMemo(() => boardModel(cards ?? [], { statusOf }), [cards, statusOf])
  return { ...model, statusOf, isPending, isError, refetch: () => void refetch() }
}

