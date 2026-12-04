import { randomUUID } from 'node:crypto'
import { cardNotes, type Db, type Tx } from '@solera/db'

export interface CardNoteInput {
  cardId: string
  body: string
  /** La session qui signe la note ; null pour une personne, ou pour Solera lui-même. */
  conversationId?: string | null
  /** La personne qui signe la note ; null pour une session, ou pour Solera lui-même. */
  userId?: string | null
  at?: number
}

/**
 * Ajoute une note au fil d'une carte. Une note ne s'efface pas et ne se modifie pas :
 * c'est l'historique de la carte, que les sessions suivantes relisent.
 */
export function addCardNote(db: Db | Tx, note: CardNoteInput): void {
  db.insert(cardNotes)
    .values({
      id: randomUUID(),
      cardId: note.cardId,
      conversationId: note.conversationId ?? null,
      userId: note.userId ?? null,
      body: note.body,
      createdAt: note.at ?? Date.now(),
    })
    .run()
}
