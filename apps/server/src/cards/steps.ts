import { and, eq } from 'drizzle-orm'
import { cardRunCards, cards, type CardRow, type Db, type Tx } from '@solera/db'
import type { CardColumn } from '@solera/protocol'
import { hasChildren, hasOwnSession } from './tree.js'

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

/** Garde-fou contre un arbre corrompu, comme `cards/tree.ts`. */
const MAX_DEPTH = 64

/** Vrai si `card` descend de `ancestorId`, à n'importe quelle profondeur. */
export function descendsFrom(db: Db | Tx, card: Pick<CardRow, 'parentId'>, ancestorId: string): boolean {
  let cursor = card.parentId
  for (let depth = 0; cursor && depth <= MAX_DEPTH; depth += 1) {
    if (cursor === ancestorId) return true
    cursor = db.select({ parentId: cards.parentId }).from(cards).where(eq(cards.id, cursor)).get()?.parentId ?? null
  }
  return false
}

/**
 * Pourquoi la session de `ownCardId` ne range pas elle-même cette carte ; `null` si elle
 * le peut. Les raisons sont écrites pour l'agent.
 */
export function stepRefusal(db: Db | Tx, ownCardId: string, card: CardRow): string | null {
  if (!descendsFrom(db, card, ownCardId)) return `#${card.number} n'est pas une étape de ta carte.`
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
  if (!STEP_FROM_COLUMNS.includes(card.column)) {
    return `#${card.number} est close, un verdict posé par une personne.`
  }
  return null
}
