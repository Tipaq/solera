import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { and, count, eq, gt, inArray, isNull } from 'drizzle-orm'
import { sessionMessages, sessionWatches, type Db, type Tx } from '@solera/db'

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
 * Le signal que le relais (`session-relay.ts`) écoute : un message déposé, lu ou une
 * surveillance posée. Tout dépôt passe par ce module, dans le process du serveur : le
 * relais n'a plus à relire la table pour les découvrir (ADR 0004).
 *
 * Émis après l'écriture, et écouté en différé : un dépôt fait dans une transaction est
 * validé avant que le relais ne le lise.
 */
const changes = new EventEmitter<{ changed: [] }>()
changes.setMaxListeners(50)

export function onSessionMessages(listener: () => void): () => void {
  changes.on('changed', listener)
  return () => changes.off('changed', listener)
}

/**
 * Dépose un message pour une session, et rend son identifiant. Le relais le lui remet,
 * au prochain tour ou en en ouvrant un selon son genre.
 */
export function postSessionMessage(db: Db | Tx, message: SessionMessageInput): string {
  const id = randomUUID()
  db.insert(sessionMessages)
    .values({
      id,
      projectId: message.projectId,
      fromConversationId: message.from,
      toConversationId: message.to,
      kind: message.kind ?? 'message',
      body: message.body,
      replyTo: message.replyTo ?? null,
      createdAt: message.at ?? Date.now(),
    })
    .run()
  changes.emit('changed')
  return id
}

/**
 * Profondeur au-delà de laquelle une réponse ne relance plus son destinataire.
 *
 * Deux agents polis se remercient indéfiniment, chacun relancé par l'autre, et brûlent
 * des jetons sans que personne regarde. La chaîne `reply_to` compte les allers-retours ;
 * passé ce seuil le message est retenu, et le fil du destinataire le montre pour qu'une
 * personne le remette ou l'écarte.
 */
export const MAX_HOPS = 6

/**
 * Relances par destinataire et par heure, quelle que soit la chaîne.
 *
 * Le garde-fou précédent suppose que l'agent renseigne `reply_to`, ce que rien n'oblige.
 * Celui-ci ne suppose rien : une session réveillée six fois en une heure par ses voisines
 * attend désormais une personne.
 */
export const WAKES_PER_HOUR = 6

/**
 * Pourquoi un message ne relancerait pas son destinataire au repos, ou null. La règle du
 * relais, que `send_session_message` évalue aussi à l'envoi : l'expéditeur qui attend une
 * réponse doit savoir tout de suite qu'elle ne viendra pas sans une personne.
 */
export function holdReason(db: Db | Tx, to: string, replyTo: string | null): 'loop' | 'rate' | null {
  let depth = 0
  let parent = replyTo
  while (parent && depth < MAX_HOPS) {
    depth++
    parent =
      db.select({ replyTo: sessionMessages.replyTo }).from(sessionMessages).where(eq(sessionMessages.id, parent)).get()?.replyTo ??
      null
  }
  if (depth >= MAX_HOPS) return 'loop'

  const [row] = db
    .select({ total: count() })
    .from(sessionMessages)
    .where(
      and(
        eq(sessionMessages.toConversationId, to),
        eq(sessionMessages.kind, 'message'),
        eq(sessionMessages.deliveredVia, 'wake'),
        gt(sessionMessages.deliveredAt, Date.now() - 60 * 60 * 1000),
      ),
    )
    .all()
  return (row?.total ?? 0) >= WAKES_PER_HOUR ? 'rate' : null
}

/** Pose une surveillance, sauf s'il en existe déjà une ouverte sur la même cible. Rend si elle est neuve. */
export function watchSession(db: Db, input: { projectId: string; watcher: string; target: string }): boolean {
  const open = db
    .select({ id: sessionWatches.id })
    .from(sessionWatches)
    .where(
      and(
        eq(sessionWatches.watcherConversationId, input.watcher),
        eq(sessionWatches.targetConversationId, input.target),
        isNull(sessionWatches.firedAt),
      ),
    )
    .get()
  if (open) return false
  db.insert(sessionWatches)
    .values({
      id: randomUUID(),
      projectId: input.projectId,
      watcherConversationId: input.watcher,
      targetConversationId: input.target,
      createdAt: Date.now(),
    })
    .run()
  // La cible a pu finir entre le constat qu'elle travaillait et l'écriture.
  changes.emit('changed')
  return true
}

/**
 * Marque lus des messages pas encore remis : les avoir sous les yeux rend leur remise
 * redondante. Le relais clôt ensuite les retenues qu'ils montraient dans le fil.
 */
export function markSessionMessagesRead(db: Db, ids: readonly string[]): void {
  if (ids.length === 0) return
  db.update(sessionMessages)
    .set({ deliveredAt: Date.now(), deliveredVia: 'read' })
    .where(and(inArray(sessionMessages.id, [...ids]), isNull(sessionMessages.deliveredAt)))
    .run()
  changes.emit('changed')
}
