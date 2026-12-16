import { and, eq, isNull } from 'drizzle-orm'
import {
  cards,
  conversations,
  writeTransaction,
  type CardRow,
  type ConversationRow,
  type Db,
  type Tx,
} from '@solera/db'
import {
  CARD_CLOSED_COLUMNS,
  CARD_RELATION_KINDS,
  appendCardPrecision,
} from '@solera/protocol'
import { addCardBlock } from '../cards/blocks.js'
import { addCardNote } from '../cards/notes.js'
import { addCardRelation, duplicateOf, removeCardRelation } from '../cards/relations.js'
import { createCard, syncCardReferences, writeCardReferences } from '../cards/create.js'
import { recordCardMove } from '../cards/moves.js'
import { HttpError } from '../http/errors.js'
import { clip } from '../text.js'
import { Refusal } from './refusal.js'

/**
 * Ce qu'un agent fait seul avec les cartes, au-delà de `move_card` (#66).
 *
 * Tout ici s'ajoute ou se reprend d'un geste, et c'est le critère qui le met dans le
 * socle plutôt que derrière un clic : créer une carte complète, compléter la description
 * de **sa** carte sans réécrire ce qui précède, rattacher à une carte la conversation lancée sans elle, relier deux cartes par un lien
 * informatif (« liée à », « doublon de »). Ce qui défait le choix d'une
 * personne — un verdict, l'échéance ou la parente d'une carte existante — se propose,
 * par `request_card_change`.
 *
 * Chaque écriture laisse une note sur la carte, signée de la session : c'est le fil que
 * l'utilisateur lit, et pour la description, son historique.
 */

/** Bornes d'accord avec `packages/protocol/src/cards.ts` et la route du board. */
const TITLE_MAX = 200
export const DESCRIPTION_MAX = 20_000
/** Un ajout est un paragraphe, pas un rapport : au-delà, une note ou un fichier. */
export const MAX_PRECISION_CHARS = 4000
/** Liens « bloque » qu'une création peut poser d'un coup. */
const MAX_CARD_LINKS = 20

type Requester = Pick<ConversationRow, 'id' | 'projectId' | 'userId' | 'title'>

/** Le jour d'un `YYYY-MM-DD`, en minuit local comme le champ de date du board. */
export function parseDueDay(value: unknown, field: string): number | null {
  if (value === null) return null
  const match = typeof value === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim()) : null
  const date = match ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : null
  if (!date || Number.isNaN(date.getTime()) || date.getDate() !== Number(match![3])) {
    throw new Refusal(`Le paramètre \`${field}\` est une date au format AAAA-MM-JJ, par exemple 2026-11-15.`)
  }
  return date.getTime()
}

/** Le jour local, tel que les précisions le signent. */
function today(): string {
  const date = new Date()
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

/** Une liste de numéros de carte, sans doublon, bornée. */
export function cardNumbers(value: unknown, field: string): number[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || !value.every((item) => Number.isInteger(item))) {
    throw new Refusal(`Le paramètre \`${field}\` est une liste de numéros de carte, sans le \`#\`.`)
  }
  if (value.length > MAX_CARD_LINKS) throw new Refusal(`Trop de cartes dans \`${field}\` (${MAX_CARD_LINKS} au plus).`)
  return [...new Set(value as number[])]
}

/** La carte du projet qui porte ce numéro, ou un refus qui dit où trouver les numéros. */
export function cardByNumber(db: Db | Tx, projectId: string, number: number): CardRow {
  const card = db.select().from(cards).where(and(eq(cards.projectId, projectId), eq(cards.number, number))).get()
  if (!card) throw new Refusal(`Aucune carte #${number} dans ce projet. list_cards donne les numéros.`)
  return card
}

/** Une note sur la carte, signée de la session. */
function noteFrom(db: Db | Tx, cardId: string, conversationId: string, body: string, at = Date.now()): void {
  addCardNote(db, { cardId, conversationId, body, at })
}

// --- create_card -----------------------------------------------------------------

/**
 * Crée une carte complète : parente, échéance et liens « bloque » d'un coup.
 *
 * Toujours en « à faire » : une carte ouverte par un agent est une proposition, pas un
 * travail engagé. Elle avance quand une session la prend, comme toute autre. Tout est
 * validé avant d'écrire, pour ne pas laisser une carte à moitié reliée derrière un refus.
 */
export function createCardFor(db: Db, requester: Requester, payload: Record<string, unknown>): string {
  const title = typeof payload.title === 'string' ? payload.title.trim() : ''
  if (!title) throw new Refusal('Le paramètre `title` est requis.')
  if (title.length > TITLE_MAX) throw new Refusal(`Titre trop long (${TITLE_MAX} caractères au plus).`)
  // Le board appartient à un projet : un fil libre n'en a pas, et il n'y a donc nulle
  // part où poser la carte tant qu'il n'est pas rangé.
  if (requester.projectId === null) {
    throw new Refusal("Cette session n'appartient à aucun projet : il n'y a nulle part où créer une carte.")
  }
  const projectId = requester.projectId

  const description = typeof payload.description === 'string' ? payload.description.trim() : ''
  if (description.length > DESCRIPTION_MAX) throw new Refusal('Description trop longue (20 000 caractères au plus).')

  let parent: CardRow | null = null
  if (payload.parent !== undefined && payload.parent !== null) {
    if (!Number.isInteger(payload.parent)) throw new Refusal('Le paramètre `parent` est le numéro de la carte parente, sans le `#`.')
    parent = cardByNumber(db, projectId, payload.parent as number)
    // Un enfant sous une carte close ne la rouvrirait pas, et resterait orphelin d'un
    // travail déclaré fini : c'est une personne qui rouvre.
    if (CARD_CLOSED_COLUMNS.includes(parent.column)) {
      throw new Refusal(`Refusé : la carte #${parent.number} est close. Choisis une parente ouverte, ou propose de la rouvrir avec \`write_cards\` (type \`update\`).`)
    }
  }
  const dueAt = payload.due === undefined ? null : parseDueDay(payload.due, 'due')
  const blocks = cardNumbers(payload.blocks, 'blocks').map((number) => cardByNumber(db, projectId, number))
  const blockedBy = cardNumbers(payload.blocked_by, 'blocked_by').map((number) => cardByNumber(db, projectId, number))
  const both = blocks.find((card) => blockedBy.some((other) => other.id === card.id))
  if (both) throw new Refusal(`La carte #${both.number} ne peut pas à la fois bloquer la nouvelle et être bloquée par elle.`)

  const card = createCard(
    db,
    projectId,
    requester.userId,
    { title, description, column: 'todo' },
    { parentId: parent?.id ?? null, dueAt, ...(requester.id ? { conversationId: requester.id } : {}) },
  )
  for (const target of blocks) addCardBlock(db, { projectId, sourceId: card.id, targetId: target.id, userId: requester.userId })
  for (const source of blockedBy) addCardBlock(db, { projectId, sourceId: source.id, targetId: card.id, userId: requester.userId })

  // La provenance se lit dans le fil de la carte, avec un lien vers la session : la
  // description reste celle que l'agent a rédigée, et la personne qui la reprendra
  // sait d'où elle vient. Une carte ouverte au nom d'un compte porte déjà son auteur.
  if (requester.id) noteFrom(db, card.id, requester.id, 'Carte ouverte depuis cette session.')

  const details = [
    parent ? `enfant de #${parent.number}` : null,
    dueAt !== null ? `échéance le ${payload.due as string}` : null,
    blocks.length > 0 ? `bloque ${blocks.map((other) => `#${other.number}`).join(', ')}` : null,
    blockedBy.length > 0 ? `bloquée par ${blockedBy.map((other) => `#${other.number}`).join(', ')}` : null,
  ].filter((part) => part !== null)
  return `Carte #${card.number} « ${card.title} » créée dans « à faire »${details.length > 0 ? ` (${details.join(', ')})` : ''}. Pour la faire traiter tout de suite : start_session avec card=${card.number}.`
}

// --- la carte de la conversation ---------------------------------------------------

/**
 * La carte d'une session : celle qu'elle traite, ou, pour une session de découpage sans
 * carte, celle qu'elle prépare (#453). Le lancement d'un découpage ne rattache pas la
 * carte (`routes/conversations.ts`), et `prepare-card` doit pourtant la réécrire et la
 * ranger.
 */
export function ownCardIdOf(requester: Pick<ConversationRow, 'cardId' | 'splitCardId' | 'purpose'>): string | null {
  return requester.cardId ?? (requester.purpose === 'split' ? requester.splitCardId : null)
}

/**
 * Les colonnes où une session de découpage range la carte qu'elle prépare : la mettre
 * « à préciser » pendant qu'elle la prépare, et la rendre « à faire » quand elle est prête.
 */
export const PREPARING_TARGETS: readonly string[] = ['to_clarify', 'todo']

/** La carte de la conversation, ou un refus qui dit comment s'en donner une. */
function ownCard(db: Db, requester: Pick<ConversationRow, 'cardId' | 'splitCardId' | 'purpose'>, projectId: string): CardRow {
  const id = ownCardIdOf(requester)
  const card = id ? db.select().from(cards).where(and(eq(cards.id, id), eq(cards.projectId, projectId))).get() : undefined
  if (!card) {
    throw new Refusal(
      "Cette session n'est rattachée à aucune carte. Si une carte décrit bien ton travail, rattache-la avec `write_cards` (type `take`) ; ces gestes ne valent que pour la carte de la session.",
    )
  }
  return card
}

/**
 * Réécrit la description si personne ne l'a changée depuis la lecture.
 *
 * Une personne qui édite la carte au même moment gagne : son texte est plus récent que
 * celui que l'agent a lu, et l'écraser défairait sa consigne, ce que ces gestes
 * promettent de ne jamais faire.
 */
function rewriteDescription(db: Db, card: CardRow, description: string, note: string | null, conversationId: string): void {
  writeTransaction(db, (tx) => {
    const at = Date.now()
    const written = tx
      .update(cards)
      .set({ description, updatedAt: at })
      .where(and(eq(cards.id, card.id), eq(cards.description, card.description)))
      .run()
    if (written.changes === 0) {
      throw new Refusal(`La description de #${card.number} vient de changer. Relis-la avec read_card, puis recommence.`)
    }
    if (note) noteFrom(tx, card.id, conversationId, note, at)
  })
}

/** Qui signe une précision : la session par son titre. */
const precisionAuthor = (title: string) => (title.trim() ? `session « ${title.trim()} »` : 'une session')

/**
 * La description de la carte une fois la précision ajoutée, ou un refus. Sans écrire :
 * `update_cards` s'en sert pour tout valider avant son premier geste.
 */
export function planPrecision(card: Pick<CardRow, 'description'>, title: string, payload: Record<string, unknown>): { description: string; body: string } {
  const body = typeof payload.text === 'string' ? payload.text.trim() : ''
  if (!body) throw new Refusal('Le paramètre `text` est requis.')
  if (body.length > MAX_PRECISION_CHARS) {
    throw new Refusal(`Ajout trop long (${body.length} caractères, ${MAX_PRECISION_CHARS} au plus). Le détail va dans une note, ou dans un fichier du dépôt.`)
  }
  const description = appendCardPrecision(card.description, { day: today(), author: precisionAuthor(title), body })
  if (description.length > DESCRIPTION_MAX) {
    throw new Refusal('La description dépasserait 20 000 caractères. Mets la suite dans une note avec `write_cards` (type `note`).')
  }
  return { description, body }
}

/**
 * Ajoute une précision à la description de sa carte, en fin, dans la section
 * « Précisions », datée et signée. Ce qui précède n'est pas touché.
 */
export function appendOwnDescription(
  db: Db,
  requester: ConversationRow,
  projectId: string,
  payload: Record<string, unknown>,
): string {
  const card = ownCard(db, requester, projectId)
  const { description, body } = planPrecision(card, requester.title, payload)
  const excerpt = clip(body, 200)
  rewriteDescription(db, card, description, `Description complétée, section « Précisions » :\n\n> ${excerpt.replace(/\n/g, '\n> ')}`, requester.id)
  syncCardReferences(db, card, description)
  return `Précision ajoutée en fin de description de #${card.number} « ${card.title} », section « Précisions ». Une note sur la carte le dit.`
}

/**
 * Le titre et la description de sa carte une fois réécrits, ou un refus. Sans écrire :
 * `update_cards` s'en sert pour tout valider avant son premier geste.
 *
 * Seulement tant que la carte est « à préciser » (#453) : c'est le temps où on la
 * prépare avec l'utilisateur, et son texte est encore un brouillon. Ensuite, il est la
 * consigne d'une personne, et une session ne fait plus que le compléter.
 */
export function planRewrite(
  card: Pick<CardRow, 'number' | 'title' | 'description' | 'column' | 'toClarifySince'>,
  payload: Record<string, unknown>,
): { title: string; description: string } {
  if (card.column !== 'todo' || card.toClarifySince === null) {
    throw new Refusal(
      `Le titre et la description de #${card.number} ne se réécrivent que tant qu'elle est « à préciser », le temps de la préparer. Complète-la plutôt avec \`append_description\`.`,
    )
  }
  const title = typeof payload.title === 'string' ? payload.title.trim() : card.title
  const description = typeof payload.description === 'string' ? payload.description.trim() : card.description
  if (!title) throw new Refusal('Le titre ne peut pas être vide.')
  if (title.length > TITLE_MAX) throw new Refusal(`Titre trop long (${TITLE_MAX} caractères au plus).`)
  if (description.length > DESCRIPTION_MAX) throw new Refusal('Description trop longue (20 000 caractères au plus).')
  return { title, description }
}

/**
 * Réécrit le titre et la description de sa carte pendant sa préparation. L'ancien texte
 * reste dans la note, qui en est l'historique.
 */
export function rewriteOwnCard(db: Db, requester: ConversationRow, projectId: string, payload: Record<string, unknown>): string {
  const card = ownCard(db, requester, projectId)
  const { title, description } = planRewrite(card, payload)
  if (title === card.title && description === card.description) return `Rien à réécrire : #${card.number} dit déjà cela.`
  const before = [
    title !== card.title ? `Ancien titre : « ${card.title} »` : null,
    description !== card.description ? `Ancienne description :\n\n> ${clip(card.description || '(vide)', 4000).replace(/\n/g, '\n> ')}` : null,
  ].filter((part) => part !== null)
  writeTransaction(db, (tx) => {
    const at = Date.now()
    const written = tx
      .update(cards)
      .set({ title, description, updatedAt: at })
      .where(and(eq(cards.id, card.id), eq(cards.title, card.title), eq(cards.description, card.description)))
      .run()
    if (written.changes === 0) {
      throw new Refusal(`#${card.number} vient de changer. Relis-la avec read_card, puis recommence.`)
    }
    noteFrom(tx, card.id, requester.id, `Carte réécrite pendant sa préparation.\n\n${before.join('\n\n')}`, at)
    writeCardReferences(tx, card, description)
  })
  return `#${card.number} réécrite${title !== card.title ? ` : « ${title} »` : ''}. L'ancien texte est dans la note laissée sur la carte.`
}

/**
 * Rattache à une carte la conversation lancée sans elle.
 *
 * Seulement si elle n'en a pas : changer de carte détacherait le travail de celle qui le
 * décrit, et c'est un geste de l'interface. Une carte close ou pas encore acceptée ne
 * prend pas de session, comme au lancement.
 */
export function linkOwnConversation(db: Db, requester: ConversationRow, projectId: string, payload: Record<string, unknown>): string {
  const number = typeof payload.card === 'number' ? payload.card : Number(String(payload.card ?? '').replace(/^#/, ''))
  if (!Number.isInteger(number)) throw new Refusal('Le paramètre `card` est le numéro de la carte, par exemple 12.')
  const card = cardByNumber(db, projectId, number)

  if (requester.cardId === card.id) return `Cette session est déjà rattachée à #${card.number} « ${card.title} ».`
  if (requester.cardId) {
    const current = db.select({ number: cards.number }).from(cards).where(eq(cards.id, requester.cardId)).get()
    throw new Refusal(
      `Refusé : cette session est déjà rattachée à ${current ? `#${current.number}` : 'une carte'}. Changer de carte se fait dans l'interface ; dis-le dans ta réponse si c'est la mauvaise.`,
    )
  }
  if (card.acceptedAt === null) {
    throw new Refusal(`Refusé : la carte #${card.number} est arrivée de l'extérieur et personne ne l'a encore acceptée.`)
  }
  if (CARD_CLOSED_COLUMNS.includes(card.column)) {
    throw new Refusal(`Refusé : la carte #${card.number} est close. Si le travail la rouvre, propose-le avec \`write_cards\` (type \`update\`).`)
  }

  writeTransaction(db, (tx) => {
    const at = Date.now()
    const linked = tx
      .update(conversations)
      .set({ cardId: card.id, updatedAt: at })
      .where(and(eq(conversations.id, requester.id), isNull(conversations.cardId)))
      .run()
    if (linked.changes === 0) throw new Refusal("Cette session vient d'être rattachée à une carte depuis l'interface.")
    // Comme au lancement d'une session sur la carte : le travail a commencé.
    if (card.column === 'todo') {
      tx.update(cards).set({ column: 'in_progress', updatedAt: at }).where(and(eq(cards.id, card.id), eq(cards.column, 'todo'))).run()
      recordCardMove(tx, { cardId: card.id, from: 'todo', to: 'in_progress', userId: requester.userId, conversationId: requester.id, at })
    }
    noteFrom(tx, card.id, requester.id, 'Session rattachée à cette carte.', at)
  })
  return `Session rattachée à #${card.number} « ${card.title} »${card.column === 'todo' ? ', passée en « en cours »' : ''}. Lis-la avec read_card si ce n'est pas fait : sa description dit ce qui est attendu.`
}

// --- relate_cards ----------------------------------------------------------------

/**
 * Pose ou retire un lien informatif entre deux cartes du projet (#109) : « liée à », ou
 * « doublon de » de `card` vers l'originale `target`.
 *
 * Sur n'importe quelles cartes, pas seulement la sienne : le lien ne change ni l'ordre
 * ni la colonne, se retire d'un geste, et une note sur `card` dit quelle session l'a
 * posé. Deux limites pourtant. Une originale déjà posée n'est pas remplacée : ce serait
 * défaire un lien qu'une personne a peut-être posé. Et un doublon n'est pas clos : la
 * fiche propose de l'abandonner, et c'est un clic.
 */
export function relateCardsFor(db: Db, requester: ConversationRow, projectId: string, payload: Record<string, unknown>): string {
  const kind = payload.kind
  if (!CARD_RELATION_KINDS.includes(kind as never)) {
    throw new Refusal('Le paramètre `kind` vaut `related` (liée à) ou `duplicate_of` (doublon de).')
  }
  const relation = kind as (typeof CARD_RELATION_KINDS)[number]
  if (!Number.isInteger(payload.target)) throw new Refusal('Le paramètre `target` est le numéro de la carte, sans le `#`.')
  if (payload.card !== undefined && !Number.isInteger(payload.card)) {
    throw new Refusal('Le paramètre `card` est le numéro de la carte, sans le `#`.')
  }
  const card = payload.card === undefined ? ownCard(db, requester, projectId) : cardByNumber(db, projectId, payload.card as number)
  const target = cardByNumber(db, projectId, payload.target as number)
  if (card.id === target.id) throw new Refusal(`Une carte ne se lie pas à elle-même (#${card.number}).`)

  const words = relation === 'related' ? `liée à #${target.number}` : `doublon de #${target.number}`

  if (payload.remove === true) {
    const removed = writeTransaction(db, (tx) => {
      const gone = removeCardRelation(tx, { sourceId: card.id, targetId: target.id, kind: relation })
      if (gone) noteFrom(tx, card.id, requester.id, `N'est plus ${words}.`)
      return gone
    })
    return removed
      ? `#${card.number} n'est plus ${words}.`
      : `Rien à retirer : #${card.number} n'était pas ${words}.`
  }

  if (relation === 'duplicate_of') {
    const current = duplicateOf(db, card.id)
    if (current && current.id !== target.id) {
      throw new Refusal(
        `Refusé : #${card.number} est déjà doublon de #${current.number}. Si c'est faux, retire ce lien avec remove: true, puis pose le bon.`,
      )
    }
  }

  const outcome = writeTransaction(db, (tx) => {
    try {
      const result = addCardRelation(tx, {
        projectId,
        sourceId: card.id,
        targetId: target.id,
        kind: relation,
        replace: false,
        userId: requester.userId,
        conversationId: requester.id,
      })
      if (result.kind !== 'unchanged') noteFrom(tx, card.id, requester.id, `Marquée ${words}.`)
      return result
    } catch (error) {
      if (error instanceof HttpError && error.code === 'card_relation_cycle') {
        throw new Refusal(`Refusé : #${target.number} est déjà doublon de #${card.number}. Une seule des deux est l'originale.`)
      }
      throw error
    }
  })
  if (outcome.kind === 'unchanged') return `Rien à changer : #${card.number} est déjà ${words}.`
  const closing =
    relation === 'duplicate_of' && !CARD_CLOSED_COLUMNS.includes(card.column)
      ? ` La fiche de #${card.number} propose de l'abandonner ; c'est un clic de l'utilisateur, ou une demande par \`write_cards\` (type \`update\`).`
      : ''
  return `#${card.number} « ${card.title} » est désormais ${words} « ${target.title} ».${closing}`
}
