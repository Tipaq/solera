import { and, eq } from 'drizzle-orm'
import { z } from 'zod4'
import { cards, conversations } from '@solera/db'
import { globalVariant } from '../mcp/global.js'
import { defineTool, listedAs, projectScope, projectSession, toolText } from '../mcp/tools.js'
import { addCardNote } from './notes.js'

/**
 * `add_card_note`, servi par le serveur (ADR 0004). Une note s'ajoute et ne défait rien,
 * d'où toutes les cartes du projet (#66) et non la seule carte de la conversation. En mode
 * global, `card` est requis, l'appelant n'ayant pas de conversation rattachée, et la note
 * est signée par le compte.
 */
export const addCardNoteTool = defineTool({
  name: 'add_card_note',
  description:
    "Ajoute une note au fil d'une carte, par défaut celle que traite cette session. Sert à laisser aux sessions suivantes ce qu'elles ne pourront pas redécouvrir seules : ce qui a été fait et où en est le travail, ce qui a été essayé sans marcher et pourquoi, une décision prise en route, une contrainte trouvée dans le code. Appelle cet outil en fin de travail, et avant toute interruption longue. N'y recopie pas ce que le dépôt dit déjà, ni ce que `git log` raconte : une note utile est celle qui aurait fait gagner du temps si on l'avait lue au début. Sur une autre carte, avec `card`, pour ce que tu as appris qui la concerne : une contrainte qu'elle devra respecter, un travail que tu as fait et dont elle dépend. Les notes s'ajoutent et ne s'effacent pas ; elles ne remplacent pas la description de la carte, qui appartient à la personne qui l'a écrite.",
  family: 'soleraMcp',
  offered: projectSession,
  schema: z.object({
    // Un nombre quelconque passe, refusé par le handler avec ses mots s'il n'est pas entier.
    card: listedAs(z.number().describe("Numéro de la carte, tel qu'il s'écrit après le `#`. Omettre pour la carte de cette session."), {
      type: 'integer',
    }).optional(),
    body: z
      .string()
      .describe(
        'Texte de la note, en markdown. Quelques phrases ou une courte liste, pas un rapport : elle sera relue en entier au début de chaque session suivante.',
      ),
  }),
  handler: (args, ctx) => {
    const { caller } = ctx
    const { projectId, conversationId } = projectScope(ctx)
    const body = args.body.trim()
    if (!body) return toolText('Le paramètre `body` est requis.', true)
    const named = args.card !== undefined
    if (named && !Number.isInteger(args.card)) return toolText('Le paramètre `card` est le numéro de la carte, sans le `#`.', true)

    const { db } = ctx.app
    const columns = { id: cards.id, number: cards.number, title: cards.title }
    const card = named
      ? db
          .select(columns)
          .from(cards)
          .where(and(eq(cards.projectId, projectId), eq(cards.number, args.card!)))
          .get()
      : conversationId
        ? db
            .select(columns)
            .from(conversations)
            .innerJoin(cards, eq(cards.id, conversations.cardId))
            .where(eq(conversations.id, conversationId))
            .get()
        : undefined
    if (!card) {
      return toolText(
        named || !conversationId
          ? `Aucune carte #${args.card ?? '?'} dans ce projet. list_cards donne leurs numéros.`
          : "Cette session n'est rattachée à aucune carte. Donne `card` pour écrire sur une autre, ou rattache-la d'abord avec `write_cards` (type `take`) si c'est bien son sujet.",
        true,
      )
    }

    addCardNote(db, {
      cardId: card.id,
      conversationId: conversationId || null,
      userId: caller.kind === 'global' ? caller.user.id : null,
      body,
    })
    // Comme les autres gestes d'un agent sur une carte : le board se relit.
    ctx.services.bus?.emit('lists', conversationId ? { conversationId } : {})
    return toolText(`Note ajoutée à la carte #${card.number} « ${card.title} ».`)
  },
})

export const addCardNoteGlobalTool = globalVariant(addCardNoteTool, {
  project: 'required',
  description:
    "Ajoute une note au fil d'une carte, désignée par `card`. Sert à laisser aux sessions qui la traiteront ce qu'elles ne pourront pas redécouvrir seules : une décision, une contrainte, ce qui a déjà été tenté. Les notes s'ajoutent et ne s'effacent pas ; elles ne remplacent pas la description de la carte.",
  replace: {
    card: listedAs(z.number().describe("Numéro de la carte, tel qu'il s'écrit après le `#`."), { type: 'integer' }).optional(),
  },
  required: ['card'],
  // Refusé avec ses mots plutôt que par le schéma : hors session, pas de carte par défaut.
  handler: (args, ctx) =>
    args.card === undefined
      ? toolText('Le paramètre `card` est requis : le numéro de la carte, sans le `#`.', true)
      : addCardNoteTool.handler(args, ctx),
})
