import { useMemo, useSyncExternalStore } from 'react'
import type { CardDto, ConversationStatus } from '@solera/protocol'
import type { StatusOf } from './card-state'
import { liveStatus, subscribeStatus } from './conversation-status'

/**
 * Le statut vivant des sessions de ces cartes, affinage compris : celui du socket quand
 * il en a poussé un, celui du chargement sinon. `CardConversationDto.status` est une
 * photo, que la liste des cartes ne relit qu'au bout de son `staleTime`.
 *
 * L'instantané est une chaîne : elle ne change, et ne fait rerendre, que quand l'une de
 * ces sessions-là change d'état — pas à chaque relevé de volume du socket.
 */
export function useLiveCardStatuses(cards: readonly Pick<CardDto, 'conversations' | 'refinement'>[] | undefined): StatusOf {
  const ids = useMemo(
    () =>
      (cards ?? []).flatMap((card) => [
        ...card.conversations.map((session) => session.id),
        ...(card.refinement ? [card.refinement.conversationId] : []),
      ]),
    [cards],
  )
  const signature = useSyncExternalStore(
    subscribeStatus,
    () => ids.flatMap((id) => {
      const status = liveStatus(id)
      return status ? [`${id}=${status}`] : []
    }).join(','),
    () => '',
  )
  return useMemo(() => {
    const live = new Map(
      signature ? signature.split(',').map((pair) => pair.split('=') as [string, ConversationStatus]) : [],
    )
    return (session) => live.get(session.id) ?? session.status
  }, [signature])
}
