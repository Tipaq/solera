import { randomUUID } from 'node:crypto'
import { sessionMessages, type Db, type Tx } from '@solera/db'

type SessionMessageKind = (typeof sessionMessages.$inferInsert)['kind']

export interface SessionMessageInput {
  projectId: string
  from: string
  /** La même que `from` quand c'est Solera qui parle à une session, au nom de quelqu'un. */
  to: string
  body: string
  /** `message` par défaut ; voir `session_messages.kind` pour les autres. */
  kind?: SessionMessageKind
  /** Le message auquel celui-ci répond, pour compter la profondeur d'un échange. */
  replyTo?: string | null
  at?: number
}

/**
 * Dépose un message pour une session. Le relais (`session-relay.ts`) le lui remet, au
 * prochain tour ou en en ouvrant un selon son genre.
 */
export function postSessionMessage(db: Db | Tx, message: SessionMessageInput): void {
  db.insert(sessionMessages)
    .values({
      id: randomUUID(),
      projectId: message.projectId,
      fromConversationId: message.from,
      toConversationId: message.to,
      kind: message.kind ?? 'message',
      body: message.body,
      replyTo: message.replyTo ?? null,
      createdAt: message.at ?? Date.now(),
    })
    .run()
}
