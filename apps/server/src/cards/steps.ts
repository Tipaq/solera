import { and, eq, inArray } from 'drizzle-orm'
import { cardRunCards, cardRuns, type CardRow, type Db, type Tx } from '@solera/db'
import type { CardColumn } from '@solera/protocol'
import { descendsFrom, hasChildren, hasOwnSession, isReviewer } from './tree.js'

/**
 * Les étapes d'une carte que sa session traite elle-même (#451).
 *
 * Depuis le tout-cartes (#448), une étape est une sous-carte, et une carte n'implique pas
 * une session : la session de la mère fait les petites étapes et donne aux autres leur
 * propre session. Elle range donc seule, jusqu'à « terminé », une descendante de sa carte
 * que personne d'autre ne traite. Le reste — une étape qui a sa session, ou que le
 * pilotage est en train de lancer — appartient à cette session-là, et se propose comme
 * avant.
 */

/** Les colonnes d'où et vers où la mère range une étape. « Abandonné » reste un verdict. */
export const STEP_FROM_COLUMNS: readonly CardColumn[] = ['todo', 'in_progress', 'review']
export const STEP_TO_COLUMNS: readonly CardColumn[] = ['todo', 'in_progress', 'review', 'done']

/**
 * Pourquoi la session `requester` ne range pas elle-même cette carte vers `to` ; `null`
 * si elle le peut. Les raisons sont écrites pour l'agent.
 *
 * La session qui relit une PR est rattachée à la carte de l'auteur sans la traiter : elle
 * ne range pas ses étapes. Une étape encore en file dans un pilotage n'en sort que
 * terminée : posée « en cours » ou « à vérifier », le pilotage la lancerait quand même.
 */
export function stepRefusal(
  db: Db | Tx,
  requester: { id: string; cardId: string },
  card: CardRow,
  to: CardColumn,
): string | null {
  if (isReviewer(db, requester.id)) return 'Une session de revue ne range pas les étapes de la carte qu\'elle relit.'
  if (!descendsFrom(db, card, requester.cardId)) return `#${card.number} n'est pas une étape de ta carte.`
  if (hasChildren(db, card.id)) {
    return `#${card.number} a ses propres sous-cartes : sa colonne se déduit d'elles.`
  }
  if (hasOwnSession(db, card.id)) {
    return `#${card.number} a sa propre session : c'est elle qui la range.`
  }
  const launching = db
    .select({ cardId: cardRunCards.cardId })
    .from(cardRunCards)
    .where(and(eq(cardRunCards.cardId, card.id), eq(cardRunCards.launch, 'launching')))
    .get()
  if (launching) return `#${card.number} est en train d'être lancée par le pilotage : sa session la rangera.`
  if (to !== 'done') {
    const queued = db
      .select({ cardId: cardRunCards.cardId })
      .from(cardRunCards)
      .innerJoin(cardRuns, eq(cardRuns.id, cardRunCards.runId))
      .where(and(eq(cardRunCards.cardId, card.id), eq(cardRunCards.launch, 'queued'), inArray(cardRuns.state, ['running', 'paused'])))
      .get()
    if (queued) return `#${card.number} attend son tour dans le pilotage, qui la lancera : tu ne peux que la terminer.`
  }
  if (!STEP_FROM_COLUMNS.includes(card.column)) {
    return `#${card.number} est close, un verdict posé par une personne.`
  }
  return null
}
