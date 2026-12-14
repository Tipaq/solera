import type { ConversationStatus } from './api.js'

/** Une demande de l'agent qui attend le clic, comptée comme la section « À décider ». */
export interface PendingRefinementRequestDto {
  requestId: string
  count: number
}

/**
 * La session de découpage d'une carte, telle que le board la porte : la conversation
 * `split` non archivée la plus récente dont la carte est le point de départ, ou la
 * parente neuve que son brouillon a créée (#474).
 *
 * `status` est l'état au chargement, comme pour `CardConversationDto` : le flux de
 * statuts du WebSocket a le dernier mot côté client.
 */
export interface CardRefinementDto {
  conversationId: string
  title: string
  status: ConversationStatus
  createdAt: number
  /** Le brouillon `propose_cards` de la session qui attend son clic. */
  draft: PendingRefinementRequestDto | null
  /** Le changement de cartes (`request_card_change`) de la session qui attend son clic. */
  change: PendingRefinementRequestDto | null
}
