import { and, desc, eq, ne, max } from 'drizzle-orm'
import { cardReviews, cards, type Db, type Tx } from '@solera/db'
import type { CardColumn } from '@solera/protocol'
import { recordCardMove } from './moves.js'

/** Les états de revue de `card_reviews`, tels que la colonne les lit. */
type ReviewState = typeof cardReviews.$inferSelect.state

/**
 * La colonne qu'imposent les faits d'une carte de travail, ou `null` quand ils n'en
 * disent rien et que la colonne actuelle reste.
 *
 * - PR fusionnée : « terminé ».
 * - Revue au vert d'une PR qui attend une personne (`approved`) : « à vérifier ». Les PR
 *   de sous-cartes, au vert, sont fusionnées par le serveur lui-même (`to_merge`) : ce
 *   n'est pas une relecture à faire.
 * - Revue en cours, corrections demandées, fusion en attente ou refusée : « en cours »,
 *   le travail n'est pas posé.
 * - Sans revue, la carte garde sa colonne : le travail libre se range par un geste.
 *
 * Pure, pour que la règle se lise et se teste sans base.
 */
export function deriveCardColumn(facts: { reviewState: ReviewState | null }): CardColumn | null {
  switch (facts.reviewState) {
    case 'merged':
      return 'done'
    case 'approved':
      return 'review'
    case 'reviewing':
    case 'changes':
    case 'to_merge':
    case 'merging':
    case 'merge_failed':
      return 'in_progress'
    default:
      return null
  }
}

/**
 * Recale la colonne d'une carte sur ses faits (`deriveCardColumn`), et enregistre le
 * mouvement. Rend la nouvelle colonne, ou `null` si rien n'a bougé.
 *
 * Ne touche pas ce qu'une personne a tranché : une carte terminée ou abandonnée, ni une
 * carte « à préciser » (l'agent attend des réponses). Chaque événement qui change un fait
 * (revue demandée, verdict, PR fusionnée) appelle ce recalage plutôt que de déplacer la
 * carte lui-même, pour que les gestes ne se contredisent pas.
 */
export function settleCardColumn(
  db: Db | Tx,
  cardId: string,
  by: { userId: string | null; conversationId?: string; at?: number } = { userId: null },
): CardColumn | null {
  const card = db
    .select({ id: cards.id, projectId: cards.projectId, column: cards.column, toClarifySince: cards.toClarifySince })
    .from(cards)
    .where(eq(cards.id, cardId))
    .get()
  if (!card || card.column === 'done' || card.column === 'abandoned' || card.toClarifySince !== null) return null
  const latest = db
    .select({ state: cardReviews.state })
    .from(cardReviews)
    .where(and(eq(cardReviews.cardId, cardId), ne(cardReviews.state, 'closed')))
    .orderBy(desc(cardReviews.updatedAt))
    .get()
  const target = deriveCardColumn({ reviewState: latest?.state ?? null })
  if (!target || target === card.column) return null
  const at = by.at ?? Date.now()
  const set: { column: CardColumn; updatedAt: number; position?: number } = { column: target, updatedAt: at }
  if (target === 'done') {
    const last = db
      .select({ last: max(cards.position) })
      .from(cards)
      .where(and(eq(cards.projectId, card.projectId), eq(cards.column, 'done')))
      .get()
    set.position = (last?.last ?? 0) + 1
  }
  db.update(cards).set(set).where(eq(cards.id, cardId)).run()
  recordCardMove(db, { cardId, from: card.column, to: target, ...by, at })
  return target
}
