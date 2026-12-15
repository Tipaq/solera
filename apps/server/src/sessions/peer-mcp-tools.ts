import { and, desc, eq, gt, isNull, ne, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'
import { z } from 'zod4'
import { conversations, sessionMessages, writeTransaction, type Db, type SessionMessageRow } from '@solera/db'
import { globalVariant } from '../mcp/global.js'
import { originOf, performRequest } from '../mcp/requests.js'
import { defineTool, projectSession, toolText, type McpCaller, type McpToolContext } from '../mcp/tools.js'
import { ago } from '../text.js'
import { isWorking, statusLabel } from './activity-text.js'
import { gestureTarget } from './mcp-tools.js'
import { holdReason, markSessionMessagesRead, MAX_HOPS, postSessionMessage, WAKES_PER_HOUR, watchSession } from './messages.js'

/**
 * La messagerie entre sessions d'un projet, servie par le serveur (ADR 0004). Le message
 * à une session et l'annonce à toutes sont un seul outil (#366). Chaque dépôt passe par
 * `sessions/messages.ts`, qui prévient le relais.
 */

/**
 * Taille maximale d'un message à une session, d'où qu'il vienne : une autre session ou un
 * client extérieur, qui n'ont qu'un handler et qu'un plafond.
 *
 * Il arrive dans le contexte du destinataire sans qu'il l'ait demandé, au milieu de son
 * propre travail : c'est un mot glissé à un collègue, pas un rapport. Ce qui demande plus
 * se met dans un fichier, ou se lit par read_conversation.
 */
export const MAX_SESSION_MESSAGE_CHARS = 4000

/** Messages rendus par read_session_messages, les plus récents. */
const PEER_HISTORY_LIMIT = 20

/** La session qui parle, dans un projet : `projectSession` a filtré tout autre appelant. */
function me(caller: McpCaller): { id: string; projectId: string } {
  if (caller.kind !== 'session' || caller.grant.scope.projectId === null) throw new Error('Outil réservé aux sessions de projet.')
  return { id: caller.grant.conversationId, projectId: caller.grant.scope.projectId }
}

/** Une conversation du projet que cette session peut joindre, ou null. */
function peerConversation(db: Db, projectId: string, id: string) {
  return (
    db
      .select({
        id: conversations.id,
        title: conversations.title,
        agent: conversations.agent,
        status: conversations.status,
        background: conversations.backgroundCount,
        loops: conversations.loopCount,
        archivedAt: conversations.archivedAt,
      })
      .from(conversations)
      .where(and(eq(conversations.id, id), eq(conversations.projectId, projectId)))
      .get() ?? null
  )
}

/** Ce qui travaille : un tour, du travail de fond ou une boucle. */
const WORKING = or(eq(conversations.status, 'running'), gt(conversations.backgroundCount, 0), gt(conversations.loopCount, 0))

/** Le destinataire d'une annonce : toutes les sessions du projet qui travaillent. */
const BROADCAST = 'all'

const NOT_FOUND = (id: string) =>
  toolText(`Aucune session « ${id} » dans ce projet. Appeler list_sessions pour voir celles qui existent.`, true)

const sendSessionMessageSchema = z.object({
  to: z.string().describe('Identifiant de la session destinataire, tel que rendu par list_sessions, ou `all` pour une annonce.'),
  body: z
    .string()
    .describe(
      `Texte du message, en markdown, ${MAX_SESSION_MESSAGE_CHARS} caractères au plus. Il doit se comprendre seul : le destinataire ne connaît ni ta session ni ce que l'utilisateur t'a demandé. Une annonce dit ce que tu vas faire, quand, et ce que les autres doivent éviter d'ici là.`,
    ),
  reply_to: z
    .string()
    .describe(
      "Identifiant du message auquel tu réponds, quand c'en est une. Il figure dans le message reçu. Permet à Solera de borner un échange qui tournerait en rond. Sans objet pour une annonce.",
    )
    .optional(),
})

type SendSessionMessageArgs = z.output<typeof sendSessionMessageSchema>

/** Le plafond, un seul pour les deux appelants : le refus, ou null. */
function overCap(body: string) {
  if (body.length <= MAX_SESSION_MESSAGE_CHARS) return null
  return toolText(
    `Message trop long (${body.length} caractères, ${MAX_SESSION_MESSAGE_CHARS} au plus). Résume, ou mets le détail dans un fichier et donne son chemin.`,
    true,
  )
}

/**
 * Le seul handler : le contrôle du texte est commun, ce qui change d'un appelant à l'autre
 * est ce qu'il a le droit de joindre. Une session écrit aux autres de son projet, et
 * annonce ; un client extérieur écrit à une session de son compte, au repos ou non.
 */
function sendSessionMessage(args: SendSessionMessageArgs, ctx: McpToolContext) {
  const to = args.to.trim()
  const body = args.body.trim()
  const replyTo = args.reply_to?.trim() || null
  if (ctx.caller.kind === 'global') {
    if (to === BROADCAST) return toolText("Une annonce n'existe qu'entre sessions d'un projet : écris à une session précise.", true)
    const { target, refusal } = gestureTarget(ctx, to)
    if (!target) return refusal
    if (!body) return toolText('Le paramètre `body` est requis.', true)
    const tooLong = overCap(body)
    if (tooLong) return tooLong
    return performRequest(ctx, 'message_session', { session: target.id, body }, originOf(ctx.caller, target.projectId))
  }

  if (!to || !body) return toolText('Les paramètres `to` et `body` sont requis.', true)
  const tooLong = overCap(body)
  if (tooLong) return tooLong
  const self = me(ctx.caller)
  if (to === BROADCAST) {
    if (replyTo) return toolText('Une annonce ne répond à aucun message : retire `reply_to`, ou écris à la session qui te l’a envoyé.', true)
    return broadcast(ctx.app.db, self, body)
  }
  if (to === self.id) return toolText("C'est l'identifiant de cette session-ci.", true)

  const { db } = ctx.app
  const peer = peerConversation(db, self.projectId, to)
  if (!peer) return NOT_FOUND(to)
  if (peer.archivedAt !== null) return toolText(`La session « ${peer.title} » est archivée : personne ne lira ce message.`, true)

  // Prédit avant le dépôt : le relais, prévenu, peut remettre le message aussitôt.
  const working = peer.status === 'running' || peer.status === 'awaiting_input'
  const held = working ? null : holdReason(db, to, replyTo)
  const id = postSessionMessage(db, { projectId: self.projectId, from: self.id, to, body, replyTo })
  if (working) {
    return toolText(
      `Message ${id} déposé pour « ${peer.title} » (${peer.agent}). Elle travaille en ce moment : il lui sera remis dans son tour, ou juste après. Si tu attends sa réponse, termine ton tour : elle te relancera.`,
    )
  }
  if (held) {
    const why =
      held === 'loop'
        ? `votre échange compte déjà ${MAX_HOPS} allers-retours`
        : `elle a déjà été relancée ${WAKES_PER_HOUR} fois dans l'heure par d'autres sessions`
    return toolText(
      `Message ${id} déposé pour « ${peer.title} », mais il ne la relancera pas : ${why}. Il est retenu, et sa session le montre jusqu'à ce qu'une personne le remette ou l'écarte ; il lui sera aussi remis si elle se remet à travailler. Ne compte pas sur une réponse rapide, et ne renvoie pas le message.`,
    )
  }
  return toolText(
    `Message ${id} déposé pour « ${peer.title} » (${peer.agent}). Elle est ${statusLabel(peer.status)} : Solera va la relancer pour qu'elle le lise. Si tu attends sa réponse, termine ton tour : elle te relancera.`,
  )
}

export const sendSessionMessageTool = defineTool({
  name: 'send_session_message',
  description:
    "Envoie un message à une autre session de ce projet, identifiée par le `id` rendu par list_sessions. Solera le lui remet dans quelques secondes : injecté dans son tour si elle travaille, sinon en la relançant pour qu'elle le lise. Sa réponse, si elle en fait une, te parvient de la même façon. Sert quand la coordination ne peut pas attendre l'utilisateur : prévenir qu'on va toucher à un fichier qu'elle modifie, lui demander de libérer l'arbre ou une branche, lui signaler qu'un travail dont elle dépend est fini, lui poser une question sur un choix qu'elle a fait. Pas pour bavarder ni pour rendre compte : chaque message coûte un tour à son destinataire. Si tu attends une réponse pour continuer, termine ton tour après l'envoi plutôt que d'attendre en boucle ; la réponse te relancera. Avec `to: \"all\"`, une annonce à toutes les autres sessions de ce projet qui travaillent en ce moment, et à elles seules : celles au repos ne sont pas relancées, et elles n'y répondent pas. Elle sert aux gestes qui touchent tout le monde : redémarrer le service Solera ou un serveur de dev partagé, changer de branche ou faire un rebase sur l'arbre commun, régénérer des fichiers que d'autres lisent.",
  family: 'soleraMcp',
  offered: projectSession,
  schema: sendSessionMessageSchema,
  handler: sendSessionMessage,
})

/** Le même handler pour un client extérieur, qui écrit à une de ses sessions comme s'il le tapait dans Solera. */
export const sendSessionMessageGlobalTool = globalVariant(sendSessionMessageTool, {
  project: 'none',
  drop: ['reply_to'],
  replace: { to: z.string().describe('Identifiant de la session, tel que list_sessions, search_history ou start_session le rendent.') },
  description:
    "Écrit à une de tes sessions, comme si tu le tapais dans Solera : glissé dans son tour si elle travaille et que son CLI le permet, mis en file pour la fin du tour sinon ; une session au repos reprend avec son contexte. Pour une mission neuve, préfère start_session. Enchaîne avec read_conversation et `wait_seconds` pour lire sa réponse.",
})

/** Annonce à toutes les autres conversations du projet qui travaillent. */
function broadcast(db: Db, self: { id: string; projectId: string }, body: string) {
  const sent = writeTransaction(db, (tx) => {
    const targets = tx
      .select({ id: conversations.id })
      .from(conversations)
      .where(
        and(
          eq(conversations.projectId, self.projectId),
          ne(conversations.id, self.id),
          isNull(conversations.archivedAt),
          WORKING,
        ),
      )
      .all()
    const at = Date.now()
    for (const target of targets) {
      postSessionMessage(tx, { projectId: self.projectId, from: self.id, to: target.id, body, kind: 'broadcast', at })
    }
    return targets.length
  })
  return toolText(
    sent === 0
      ? "Aucune autre session de ce projet ne travaille en ce moment : l'annonce n'a été envoyée à personne."
      : `Annonce déposée pour ${sent} session(s) en train de travailler. Elle leur sera remise dans leur tour ; celles qui auront fini d'ici là ne la recevront pas.`,
  )
}

export const notifyWhenDoneTool = defineTool({
  name: 'notify_when_done',
  description:
    "Demande à être prévenu quand une autre session de ce projet aura fini de travailler : plus de tour en cours, ni de travail de fond, ni de boucle. Solera te relance alors avec son état et son dernier message. Sert quand tu dépends de son travail, ou qu'elle occupe un fichier ou l'arbre dont tu as besoin : appelle cet outil puis termine ton tour, au lieu de rappeler list_sessions en boucle. La surveillance expire au bout de 24 heures.",
  family: 'soleraMcp',
  offered: projectSession,
  schema: z.object({
    session: z.string().describe('Identifiant de la session à surveiller, tel que rendu par list_sessions.'),
  }),
  handler: (args, ctx) => {
    const self = me(ctx.caller)
    const target = args.session.trim()
    if (!target) return toolText('Le paramètre `session` est requis.', true)
    if (target === self.id) return toolText("C'est l'identifiant de cette session-ci.", true)
    const { db } = ctx.app
    const peer = peerConversation(db, self.projectId, target)
    if (!peer) return NOT_FOUND(target)
    const working = isWorking(peer)
    if (!working && peer.status !== 'awaiting_input') {
      return toolText(
        `« ${peer.title} » ne travaille pas : elle est ${statusLabel(peer.status)}. Il n'y a rien à attendre ; read_conversation dit où elle s'est arrêtée.`,
      )
    }
    const created = watchSession(db, { projectId: self.projectId, watcher: self.id, target })
    const pause =
      peer.status === 'awaiting_input'
        ? " Elle attend en ce moment une réponse de l'utilisateur : la surveillance ne se déclenchera qu'après."
        : ''
    return toolText(
      `${created ? 'Surveillance posée' : 'Une surveillance était déjà posée'} sur « ${peer.title} ». Tu seras relancé quand elle aura fini.${pause} Termine ton tour maintenant si tu n'as rien d'autre à faire en attendant.`,
    )
  },
})

const DELIVERY_LABELS: Record<string, string> = {
  steer: 'remis dans son tour en cours',
  queue: 'remis à la fin de son tour',
  wake: 'remis en la relançant',
  read: 'lu par read_session_messages',
  failed: 'remise échouée',
  discarded: 'écarté par une personne',
  expired: 'expiré sans être remis',
  skipped: 'pas remis, elle ne travaillait plus',
}

const KIND_LABELS: Record<string, string> = { message: '', broadcast: 'annonce ', done: 'fin de travail ' }

type PeerRow = Pick<SessionMessageRow, 'id' | 'body' | 'kind' | 'replyTo' | 'createdAt' | 'deliveredAt' | 'deliveredVia'> & {
  fromId: string
  toId: string
  otherTitle: string | null
}

function renderPeerMessages(rows: PeerRow[], self: string): string {
  if (rows.length === 0) return 'Aucun message échangé avec les autres sessions de ce projet.'
  return rows
    .map((row) => {
      const outgoing = row.fromId === self
      const other = outgoing ? row.toId : row.fromId
      const who = `${other}${row.otherTitle ? ` « ${row.otherTitle} »` : ''}`
      const state =
        row.deliveredAt === null
          ? outgoing
            ? 'pas encore remis'
            : "retenu, lu à l'instant"
          : (DELIVERY_LABELS[row.deliveredVia ?? ''] ?? row.deliveredVia)
      const reply = row.replyTo ? `, en réponse à ${row.replyTo}` : ''
      const kind = KIND_LABELS[row.kind] ?? ''
      return `[${kind}${outgoing ? 'envoyé à' : 'reçu de'} ${who}, ${ago(row.createdAt)}, ${state}${reply}] id ${row.id}\n${row.body}`
    })
    .join('\n\n')
}

export const readSessionMessagesTool = defineTool({
  name: 'read_session_messages',
  description:
    "Relit les messages échangés entre cette session et les autres du projet, reçus comme envoyés, avec leur état de remise. Les messages reçus arrivent d'eux-mêmes dans la session : cet outil sert à les retrouver après une compaction, à voir si un message envoyé a été remis, ou à lire un message que Solera a retenu sans réveiller la session.",
  family: 'soleraMcp',
  offered: projectSession,
  schema: z.object({
    with: z.string().describe("Ne rendre que l'échange avec cette session. Omettre pour tous.").optional(),
  }),
  handler: (args, ctx) => {
    const self = me(ctx.caller)
    const withId = args.with?.trim() || null
    const other = alias(conversations, 'other')
    const rows = ctx.app.db
      .select({
        id: sessionMessages.id,
        fromId: sessionMessages.fromConversationId,
        toId: sessionMessages.toConversationId,
        body: sessionMessages.body,
        kind: sessionMessages.kind,
        replyTo: sessionMessages.replyTo,
        createdAt: sessionMessages.createdAt,
        deliveredAt: sessionMessages.deliveredAt,
        deliveredVia: sessionMessages.deliveredVia,
        otherTitle: other.title,
      })
      .from(sessionMessages)
      .leftJoin(
        other,
        eq(
          other.id,
          sql`CASE WHEN ${sessionMessages.fromConversationId} = ${self.id} THEN ${sessionMessages.toConversationId} ELSE ${sessionMessages.fromConversationId} END`,
        ),
      )
      .where(
        and(
          eq(sessionMessages.projectId, self.projectId),
          or(eq(sessionMessages.fromConversationId, self.id), eq(sessionMessages.toConversationId, self.id)),
          withId ? or(eq(sessionMessages.fromConversationId, withId), eq(sessionMessages.toConversationId, withId)) : undefined,
        ),
      )
      .orderBy(desc(sessionMessages.createdAt))
      .limit(PEER_HISTORY_LIMIT)
      .all()
      .reverse()

    // Les reçus pas encore remis sont marqués lus : les avoir sous les yeux ici rend leur
    // remise redondante, et elle tomberait en plein travail pour redire ce qui vient d'être lu.
    markSessionMessagesRead(
      ctx.app.db,
      rows.filter((row) => row.toId === self.id && row.deliveredAt === null).map((row) => row.id),
    )
    return toolText(renderPeerMessages(rows, self.id))
  },
})

export const PEER_TOOLS = [sendSessionMessageTool, notifyWhenDoneTool, readSessionMessagesTool]
