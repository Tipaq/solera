import type { CardDto } from '@solera/protocol'
import { awaitsMe, loadedStatus, type StatusOf } from './card-state'
import { cardPageHref } from './card-tree'
import { leadSession, sheetSessions } from './card-sheet'
import { conversationPath } from './conversation-route'
import { newSessionHref } from './hrefs'

/*
 * Où mène un clic sur une carte hors du board (#188, spec jalons FCH-10) : l'Aperçu,
 * Travail, les jalons, le portefeuille, `/sessions`. Une carte se pilote par sa session,
 * pas par sa fiche du board.
 */

/** Ce qu'il faut d'une carte pour savoir où mène son clic. */
type Destined = Pick<CardDto, 'id' | 'number' | 'conversations' | 'refinement'>

export type CardDestination =
  /** Une session attend : la page de la carte, où l'on voit ce qui attend. */
  | { kind: 'card'; number: number }
  | { kind: 'session'; conversationId: string }
  /** Aucune session : un brouillon de conversation déjà rattaché à la carte, pour la lancer. */
  | { kind: 'draft'; cardId: string }

/**
 * La carte qui t'attend ouvre sa page ; sinon sa session la plus active (en erreur, puis
 * qui tourne), sinon la plus récente, archivées exclues ; sans session de travail, un
 * jalon ouvre sa session d'affinage, et une carte un brouillon rattaché.
 */
export function cardDestination(
  card: Destined,
  statusOf: StatusOf = loadedStatus,
): CardDestination {
  if (awaitsMe(card, statusOf)) return { kind: 'card', number: card.number }
  const session = leadSession(sheetSessions(card), statusOf)
  if (session) return { kind: 'session', conversationId: session.id }
  if (card.refinement) return { kind: 'session', conversationId: card.refinement.conversationId }
  return { kind: 'draft', cardId: card.id }
}

/** L'adresse d'une destination. */
export function destinationHref(projectId: string, destination: CardDestination): string {
  switch (destination.kind) {
    case 'card':
      return cardPageHref(projectId, destination.number)
    case 'session':
      return conversationPath({ id: destination.conversationId, projectId })
    case 'draft':
      return newSessionHref(projectId, { card: destination.cardId })
  }
}

/** Les deux d'un coup, pour un lien. */
export function cardDestinationHref(
  projectId: string,
  card: Destined,
  { statusOf }: { statusOf?: StatusOf } = {},
): string {
  return destinationHref(projectId, cardDestination(card, statusOf))
}
