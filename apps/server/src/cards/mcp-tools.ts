import { and, eq } from 'drizzle-orm'
import { z } from 'zod4'
import { cards, conversations } from '@solera/db'
import { MAX_DRAFT_CARDS, cardColumnSchema, type CardColumn } from '@solera/protocol'
import { globalVariant } from '../mcp/global.js'
import { performRequest } from '../mcp/requests.js'
import { STEP_TO_COLUMNS, stepRefusal } from './steps.js'
import { defineTool, grantedFamilies, listedAs, projectSession, toolText, type McpTool, type McpToolContext, type McpToolResult } from '../mcp/tools.js'
import { AGENT_CARD_COLUMNS, AGENT_CARD_TARGETS, MAX_CARD_CHANGES } from '../sessions/agent-requests.js'
import { MAX_PRECISION_CHARS, PREPARING_TARGETS, ownCardIdOf, planPrecision, planRewrite } from '../sessions/card-gestures.js'
import { Refusal } from '../sessions/refusal.js'
import { addCardNoteTool } from './note-mcp-tools.js'

/**
 * Les outils MCP qui écrivent sur le board, servis par le serveur (ADR 0004). Les bornes
 * dites à l'agent sont celles que le service applique.
 *
 * Un outil par geste (#366) : `update_cards` applique ce que la session fait seule et
 * dépose le reste en demande. La demande de
 * `update_cards` et `propose_cards` attendent un clic : elles restent une ligne
 * d'`agent_requests`. Le reste écrit tout de suite, sans ligne.
 */

const CREATE_CARD_DESCRIPTION =
  "Ouvre une carte dans la colonne « à faire » des cartes de ce projet, complète d'un coup : sa parente, son échéance et ses liens « bloque ». Sert à noter un travail qui sort du sujet de cette session, pour qu'il ne se perde pas — un bug croisé en route, une dette repérée, une suite que l'utilisateur a évoquée —, et à découper un chantier : une étape de ta carte est une carte enfant (`parent`), qu'une session dédiée prendra si elle le mérite, ou que tu termineras toi-même sinon. C'est le geste par défaut pour ce que tu découvres seul ; ne lance une session (start_session) que si l'utilisateur l'a demandé, ou pour une étape de ta carte qui la mérite. Appelle list_cards avant, pour ne pas doubler une carte qui existe."

export const createCardTool = defineTool({
  name: 'create_card',
  description: CREATE_CARD_DESCRIPTION,
  family: 'soleraMcp',
  offered: projectSession,
  schema: z.object({
    title: z.string().describe("Titre court, à la manière d'un ticket : ce qu'il faut faire, pas ce qu'on a vu."),
    description: z
      .string()
      .describe(
        "Description en markdown, compréhensible sans cette session : symptôme, fichiers et lignes en cause, comment reproduire, piste de correction si tu en as une. `#12` cite une autre carte.",
      )
      .optional(),
    parent: z.number().int().describe('Numéro de la carte parente, dont celle-ci est une partie. Une carte ouverte seulement.').optional(),
    due: z
      .string()
      .describe("Échéance, au format AAAA-MM-JJ. Seulement si l'utilisateur en a donné une, ou si la parente en a une que celle-ci doit tenir.")
      .optional(),
    blocks: z
      .array(z.number().int())
      .describe('Numéros des cartes que celle-ci empêche d’avancer : elles ne s’ouvrent pas avant elle.')
      .optional(),
    blocked_by: z.array(z.number().int()).describe('Numéros des cartes qui doivent être finies avant celle-ci.').optional(),
  }),
  handler: (args, ctx) => {
    if (!args.title.trim()) return toolText('Le paramètre `title` est requis.', true)
    return performRequest(ctx, 'create_card', args)
  },
})

export const linkCardTool = defineTool({
  name: 'link_card',
  description:
    "Rattache cette session à une carte du projet, quand elle a été lancée sans carte et qu'une carte décrit bien son travail : l'utilisateur te le dit, ou list_cards en montre une dont c'est exactement le sujet. La carte passe en « en cours » si elle était « à faire », et ses notes et update_cards deviennent les tiens. Seulement si la session n'a pas de carte : en changer se fait dans l'interface. Dans le doute, demande plutôt que de choisir.",
  family: 'soleraMcp',
  offered: projectSession,
  schema: z.object({
    card: z.number().int().describe("Numéro de la carte, tel qu'il s'écrit après le `#`."),
  }),
  handler: (args, ctx) => performRequest(ctx, 'link_card', args),
})

export const relateCardsTool = defineTool({
  name: 'relate_cards',
  description:
    "Pose ou retire un lien informatif entre deux cartes du projet : `related` (« liée à », dans les deux sens) quand l'une éclaire l'autre — même sujet vu d'un autre angle, une décision prise dans l'une qui touche l'autre ; `duplicate_of` (« doublon de ») quand `card` demande la même chose que `target`, l'originale. Ces liens ne changent ni l'ordre du travail ni la colonne : tu les poses seul, sur n'importe quelle carte, et une note sur `card` le dit. Pas pour dire qu'une carte attend une autre : c'est un lien « bloque », que tu proposes avec update_cards. Un doublon n'est pas clos par ce lien : la fiche propose à l'utilisateur de l'abandonner.",
  family: 'soleraMcp',
  offered: projectSession,
  schema: z.object({
    kind: z.enum(['related', 'duplicate_of']).describe('`related` pour « liée à », `duplicate_of` pour « doublon de ».'),
    target: z.number().int().describe("Numéro de l'autre carte ; pour `duplicate_of`, l'originale."),
    card: z
      .number()
      .int()
      .describe('Numéro de la carte de départ ; pour `duplicate_of`, la copie. Par défaut, la carte de cette session.')
      .optional(),
    remove: z.boolean().describe('Vrai pour retirer le lien au lieu de le poser.').optional(),
  }),
  handler: (args, ctx) => performRequest(ctx, 'relate_cards', args),
})

export const proposeCardsTool = defineTool({
  name: 'propose_cards',
  description:
    "Propose un découpage en cartes, **sans rien créer** : un brouillon — une parente et des cartes enfants, avec leurs descriptions et dépendances — s'affiche dans cette session comme un bloc que l'utilisateur corrige (renommer, retirer une carte ou un lien) puis valide d'un clic. C'est ce clic qui crée tout, et tu reçois alors un message avec les numéros. Sert quand l'utilisateur te dicte un chantier à découper, ou qu'une carte se révèle trop grosse pour une seule session. Avant : list_cards et read_card sur les cartes proches, pour ne pas doubler ce qui existe (cite-les dans `related` plutôt que de les recréer), et lis le code concerné. Pour une correction demandée dans la session, redépose un brouillon **entier** : il remplace celui qui attendait. Ne crée pas ces cartes toi-même avec create_card.",
  family: 'proposeCards',
  offered: projectSession,
  schema: z.object({
    parent: z
      .number()
      .int()
      .describe(
        "Numéro d'une carte existante, ouverte, sous laquelle ranger les cartes. Par défaut, la carte d'où le découpage est parti, s'il y en a une ; 0 pour aucune parente.",
      )
      .optional(),
    new_parent: z
      .object({
        title: z.string().describe('Le titre de la carte parente.'),
        description: z.string().describe('Ce que le chantier vise, en markdown : la cible, ce qui est décidé, ce qui reste ouvert.').optional(),
        due: z.string().describe("Échéance au format AAAA-MM-JJ, seulement si l'utilisateur en a donné une.").optional(),
      })
      .describe('Une carte parente neuve, créée avec les cartes, pour un chantier qui n’a pas encore de carte. À la place de `parent`.')
      .optional(),
    cards: z
      .array(
        z.object({
          key: z
            .string()
            .describe(
              'Une clé courte et unique dans le brouillon (« a », « api », « 2 »), par laquelle les autres cartes la citent dans `after`. Par défaut, sa position à partir de 1.',
            )
            .optional(),
          title: z.string().describe("Titre court, à la manière d'un ticket : ce qu'il faut faire."),
          description: z
            .string()
            .describe("Description en markdown, compréhensible sans cette session : le besoin, ce qui est décidé, les fichiers concernés. `#12` cite une carte.")
            .optional(),
          after: z.array(z.string()).describe('Clés des cartes du brouillon qui doivent être finies avant celle-ci (liens « bloque »).').optional(),
          blocked_by: z.array(z.number().int()).describe('Numéros des cartes existantes qui doivent être finies avant celle-ci.').optional(),
          related: z
            .array(z.number().int())
            .describe('Numéros des cartes existantes proches, qui seront liées à celle-ci (« liée à »).')
            .optional(),
        }),
      )
      .describe(
        `Les cartes, de 1 à ${MAX_DRAFT_CARDS}, dans l'ordre où elles se liront. Une carte est une étape : une session et une PR si elle le mérite, un petit pas que la session de la parente fait elle-même sinon.`,
      ),
  }),
  handler: (args, ctx) => {
    // Revalidé par le service, qui seul résout les numéros de carte et les clés.
    if (args.cards.length === 0) {
      return toolText('Le paramètre `cards` est requis : au moins une carte, avec son `title`.', true)
    }
    if (args.cards.length > MAX_DRAFT_CARDS) {
      return toolText(`Trop de cartes dans un brouillon (${args.cards.length}, ${MAX_DRAFT_CARDS} au plus).`, true)
    }
    return performRequest(ctx, 'propose_cards', args)
  },
})

/** Les colonnes que `update_cards` accepte : celles du board, et « à préciser ». */
const UPDATE_COLUMNS: readonly string[] = [...cardColumnSchema.options, 'to_clarify']

type CardUpdate = {
  card?: number
  column?: string
  close?: boolean
  parent?: number
  due?: string
  blocks?: number[]
  unblocks?: number[]
  append_description?: string
  title?: string
  description?: string
  reason?: string
}

/** Ce qu'une ligne demande qui attend un clic, sous la forme de la demande de rangement. */
type FiledChange = Omit<CardUpdate, 'append_description' | 'title' | 'description'> & { card: number; reason: string }

/** Un geste que la session fait seule sur sa carte, sous la forme que le service attend. */
type OwnGesture =
  | { kind: 'move_card'; payload: { column: string; reason?: string } }
  | { kind: 'append_card_description'; payload: { text: string } }
  | { kind: 'rewrite_card'; payload: { title?: string; description?: string } }
  | { kind: 'move_step_card'; payload: { card: number; column: string; reason?: string } }

/**
 * La carte de la conversation : son numéro, sa colonne, qui dit si elle se range seule, et
 * de quoi valider les précisions de sa description (`planPrecision`).
 */
type OwnCard = {
  id: string
  projectId: string
  number: number
  column: CardColumn
  title: string
  description: string
  toClarifySince: number | null
  sessionTitle: string
  /** Une session de découpage, qui prépare cette carte sans la traiter (#453). */
  preparing: boolean
}

function ownCardOf(ctx: McpToolContext): OwnCard | null {
  if (ctx.caller.kind !== 'session') return null
  const session = ctx.app.db
    .select({ cardId: conversations.cardId, splitCardId: conversations.splitCardId, purpose: conversations.purpose, title: conversations.title })
    .from(conversations)
    .where(eq(conversations.id, ctx.caller.grant.conversationId))
    .get()
  const id = session ? ownCardIdOf(session) : null
  if (!session || !id) return null
  const card = ctx.app.db
    .select({
      id: cards.id,
      projectId: cards.projectId,
      number: cards.number,
      column: cards.column,
      title: cards.title,
      description: cards.description,
      toClarifySince: cards.toClarifySince,
    })
    .from(cards)
    .where(eq(cards.id, id))
    .get()
  return card ? { ...card, sessionTitle: session.title, preparing: session.cardId === null } : null
}

/**
 * Vrai si la session range seule la carte `number` vers `to` (`cards/steps.ts`) : une
 * descendante de sa carte que personne d'autre ne traite.
 */
type IsStep = (number: number, to: CardColumn) => boolean

function stepLookup(ctx: McpToolContext, own: OwnCard | null): IsStep {
  return (number, to) => {
    // Préparer une carte n'est pas la traiter : ses étapes restent à la session qui la prendra.
    if (!own || own.preparing || ctx.caller.kind !== 'session') return false
    const requester = { id: ctx.caller.grant.conversationId, cardId: own.id }
    const card = ctx.app.db.select().from(cards).where(and(eq(cards.projectId, own.projectId), eq(cards.number, number))).get()
    return card !== undefined && stepRefusal(ctx.app.db, requester, card, to) === null
  }
}

/**
 * Sépare une ligne en ce que la session fait seule et ce qui se propose. Seule : sur sa
 * carte, la colonne quand ni l'arrivée ni le départ ne sont des verdicts, et les
 * précisions ; sur une étape de sa carte sans session à elle, la colonne jusqu'à
 * « terminé » (#451). Le reste attend le clic d'une personne. Rend un refus en texte.
 */
function splitUpdate(change: CardUpdate, own: OwnCard | null, isStep: IsStep): { gestures: OwnGesture[]; filed: FiledChange | null } | string {
  const number = change.card ?? own?.number
  if (number === undefined) {
    return "Cette session n'est rattachée à aucune carte : donne `card`, ou rattache-la avec link_card si une carte décrit ton travail."
  }
  const mine = own !== null && number === own.number
  const gestures: OwnGesture[] = []
  const filed: Partial<FiledChange> = {}
  const reason = change.reason?.trim() ?? ''

  if (change.column !== undefined && !UPDATE_COLUMNS.includes(change.column)) {
    return `Colonne inconnue pour #${number} : ${UPDATE_COLUMNS.join(', ')}.`
  }
  // Avant la colonne : une carte qu'on sort de « à préciser » ne se réécrit plus.
  if (change.title !== undefined || change.description !== undefined) {
    if (!mine) return `Le titre et la description ne se réécrivent que sur ta carte, et #${number} ne l'est pas.`
    if (change.append_description !== undefined) return 'Donne `description` (tout le texte) ou `append_description` (un ajout), pas les deux.'
    gestures.push({
      kind: 'rewrite_card',
      payload: { ...(change.title !== undefined ? { title: change.title } : {}), ...(change.description !== undefined ? { description: change.description } : {}) },
    })
  }
  const agentTarget = (AGENT_CARD_TARGETS as readonly string[]).includes(change.column ?? '')
  if (change.column !== undefined) {
    if (mine && change.close !== true && agentTarget && AGENT_CARD_COLUMNS.includes(own.column) && (!own.preparing || PREPARING_TARGETS.includes(change.column))) {
      gestures.push({ kind: 'move_card', payload: { column: change.column, ...(reason ? { reason } : {}) } })
    } else if (!mine && change.close !== true && (STEP_TO_COLUMNS as readonly string[]).includes(change.column) && isStep(number, change.column as CardColumn)) {
      gestures.push({ kind: 'move_step_card', payload: { card: number, column: change.column, ...(reason ? { reason } : {}) } })
    } else if (change.column === 'to_clarify') {
      return mine
        ? `La carte #${number} est en terminé ou abandonné : elle n'est plus à préciser. Pour l'en sortir, demande une autre colonne.`
        : `« À préciser » se pose seulement sur ta carte, et #${number} ne l'est pas.`
    } else {
      filed.column = change.column
    }
  }
  for (const key of ['close', 'parent', 'due', 'blocks', 'unblocks'] as const) {
    if (change[key] !== undefined) Object.assign(filed, { [key]: change[key] })
  }
  if (change.append_description !== undefined) {
    if (!mine) return `La description ne se complète que sur ta carte, et #${number} ne l'est pas : laisse plutôt une note avec add_card_note.`
    if (!change.append_description.trim()) return 'Le champ `append_description` est vide.'
    gestures.push({ kind: 'append_card_description', payload: { text: change.append_description } })
  }

  if (gestures.length === 0 && Object.keys(filed).length === 0) {
    return `Rien à changer pour #${number} : donne au moins un de column, close, parent, due, blocks, unblocks, title, description, append_description.`
  }
  if (Object.keys(filed).length === 0) return { gestures, filed: null }
  if (!reason) {
    return `Le champ \`reason\` est requis pour #${number} : ce changement attend le clic d'une personne. Dis ce que tu as constaté, en une phrase. Une demande sans raison n'est pas une proposition.`
  }
  return { gestures, filed: { ...filed, card: number, reason } }
}

const updateItemSchema = z.object({
  card: z
    .number()
    .int()
    .describe("Numéro de la carte, tel qu'il s'écrit après le `#`. Par défaut, la carte de cette session.")
    .optional(),
  // Annoncée fermée, et refusée par `splitUpdate` avec ses propres mots.
  column: listedAs(
    z.string().describe('Colonne visée : todo, to_clarify (à préciser, ta carte seulement), in_progress, review, done ou abandoned. Avec `close`, done (par défaut) ou abandoned.'),
    { enum: [...UPDATE_COLUMNS] },
  ).optional(),
  close: z
    .boolean()
    .describe(
      "Proposer de clore la carte : la ranger en terminé si elle n'y est pas, archiver toutes ses sessions, retirer ses worktrees et supprimer ses branches dont la PR est fusionnée.",
    )
    .optional(),
  parent: z.number().int().describe('Numéro de la nouvelle parente, ou 0 pour la détacher de la sienne.').optional(),
  due: z.string().describe("Nouvelle échéance au format AAAA-MM-JJ, ou une chaîne vide pour l'enlever.").optional(),
  blocks: z.array(z.number().int()).describe('Cartes que celle-ci devra bloquer.').optional(),
  unblocks: z.array(z.number().int()).describe("Cartes qu'elle cessera de bloquer.").optional(),
  title: z
    .string()
    .describe('Nouveau titre de ta carte, tant qu’elle est « à préciser » : pendant sa préparation.')
    .optional(),
  description: z
    .string()
    .describe(
      'Nouvelle description entière de ta carte, en markdown, tant qu’elle est « à préciser » : pendant sa préparation. L’ancien texte reste dans une note.',
    )
    .optional(),
  append_description: z
    .string()
    .describe(`Ce qu'il faut ajouter à la description de ta carte, en markdown, ${MAX_PRECISION_CHARS} caractères au plus. Écrit pour être lu sans cette session.`)
    .optional(),
  reason: z
    .string()
    .describe(
      "Pourquoi, en une phrase : ce que tu as constaté, pas ce que tu en conclus. Obligatoire pour ce qui attend un clic, c'est elle que l'utilisateur lit avant de cliquer ; facultative pour ranger ta carte, et ajoutée à la note (« PR #34 ouverte »).",
    )
    .optional(),
})

export const updateCardsTool = defineTool({
  name: 'update_cards',
  description:
    "Change une ou plusieurs cartes du projet : leur colonne, leur parente, leur échéance, leurs liens « bloque », ou le titre et la description de la tienne. Un seul geste, et Solera décide : ce que tu peux faire seul s'applique tout de suite, le reste devient une demande qui attend le clic du propriétaire du projet, et la réponse dit lequel. **Sur ta carte**, et sans demander : la ranger en à faire (todo), à préciser (to_clarify), en cours (in_progress) ou à vérifier (review), quand ton travail change d'étape — « à préciser » quand elle ne dit pas assez pour écrire du code et que tu poses tes questions (laisse-les aussi en note avec add_card_note), « en cours » quand tu reprends, « à vérifier » quand une personne doit relire (une PR ouverte, par exemple) ; compléter sa description (`append_description`) quand le cahier des charges a bougé en route, en fin, dans une section « Précisions », sans toucher au texte d'origine — pas pour un compte rendu, c'est le rôle de add_card_note. Tant qu'elle est « à préciser », le temps de la préparer avec l'utilisateur, tu peux aussi réécrire son titre (`title`) et sa description entière (`description`) : l'ancien texte reste dans une note sur la carte, et c'est elle qui permet de revenir en arrière. Une session de découpage range ainsi la carte qu'elle prépare, en « à préciser » ou en « à faire ». **Sur une étape de ta carte** (une sous-carte, à n'importe quelle profondeur) qui n'a ni session à elle ni sous-cartes, et sans demander : la ranger en todo, in_progress, review ou **done** — c'est ainsi que tu termines une petite étape que tu as faite toi-même, sans lui ouvrir de session. **Ce qui attend un clic** : terminé et abandonné, qui sont des verdicts, la parente, l'échéance, les blocages, et tout changement sur une autre carte que la tienne ou que ces étapes. Quand le travail d'une carte est fini et opérationnel — sa PR fusionnée et le résultat vérifié —, propose de la **clore** avec `close: true` : le clic la range en terminé, archive toutes ses sessions, la tienne comprise, retire ses worktrees et supprime ses branches fusionnées, sans rien forcer là où du travail n'est pas poussé. Une carte dont la PR n'est pas fusionnée est refusée. Une carte parente se clôt une fois sa PR vers la branche par défaut fusionnée ; si des enfants restent ouvertes, la clôture les abandonne : ne le propose que si l'on t'a dit qu'elles ne se feront pas. Groupe ce qui se décide ensemble : un seul clic accorde la liste entière. L'issue d'une demande t'arrive en message à ton prochain tour, sans te relancer.",
  family: 'soleraMcp',
  offered: projectSession,
  schema: z.object({
    changes: z.array(updateItemSchema).describe(`Les changements, de 1 à ${MAX_CARD_CHANGES} cartes.`),
  }),
  handler: (args, ctx) => applyUpdates(args.changes, ctx),
})

async function applyUpdates(changes: CardUpdate[], ctx: McpToolContext): Promise<McpToolResult> {
  {
    if (changes.length === 0) return toolText('Le paramètre `changes` est requis : au moins une carte, et ce qu’il faut y changer.', true)
    if (changes.length > MAX_CARD_CHANGES) {
      return toolText(`Trop de cartes à la fois (${changes.length}, ${MAX_CARD_CHANGES} au plus). Garde ce qui se décide ensemble.`, true)
    }
    const own = ownCardOf(ctx)
    const isStep = stepLookup(ctx, own)
    const gestures: OwnGesture[] = []
    const filed: FiledChange[] = []
    const seen = new Set<number>()
    for (const change of changes) {
      // Deux lignes sur la même carte feraient deux changements appliqués l'un après
      // l'autre, ou contradictoires dans la même demande.
      const number = change.card ?? own?.number
      if (number !== undefined) {
        if (seen.has(number)) return toolText(`La carte #${number} apparaît deux fois : regroupe ses changements sur une seule ligne.`, true)
        seen.add(number)
      }
      const split = splitUpdate(change, own, isStep)
      if (typeof split === 'string') return toolText(split, true)
      gestures.push(...split.gestures)
      if (split.filed) filed.push(split.filed)
    }
    // Tout se valide avant d'écrire, pour ne jamais laisser la liste appliquée à moitié :
    // le droit de proposer, puis les gestes sur la description de sa carte, rejoués à
    // blanc. La demande se dépose ensuite, avant les gestes : elle ne change rien tant
    // qu'on n'a pas cliqué, et ses propres refus (une demande qui attend déjà, une
    // clôture sans PR fusionnée…) arrêtent tout.
    if (filed.length > 0 && !grantedFamilies(ctx.caller, ctx.app).has('cardFiling')) {
      const cardsFiled = filed.map((change) => `#${change.card}`).join(', ')
      return toolText(
        `Cette session ne peut pas proposer de changement sur ${cardsFiled} (terminé, abandonné, parente, échéance, blocages, ou une autre carte que la sienne) : ce droit est coupé dans ses paramètres. Rien n'a été changé.`,
        true,
      )
    }
    if (own) {
      const draft = { ...own }
      try {
        for (const gesture of gestures) {
          if (gesture.kind === 'rewrite_card') Object.assign(draft, planRewrite(draft, gesture.payload))
          if (gesture.kind === 'append_card_description') draft.description = planPrecision(draft, own.sessionTitle, gesture.payload).description
        }
      } catch (error) {
        if (error instanceof Refusal) {
          const more = filed.length > 0 || gestures.length > 1
          return toolText(more ? `${error.message} Rien n'a été changé.` : error.message, true)
        }
        throw error
      }
    }

    const lines: string[] = []
    if (filed.length > 0) {
      const result = await performRequest(ctx, 'request_card_change', { changes: filed })
      if (result.isError) return toolText(`${resultText(result)}${gestures.length > 0 ? ' Rien n’a été changé.' : ''}`, true)
      lines.push(resultText(result))
    }
    for (const [done, gesture] of gestures.entries()) {
      const result = await performRequest(ctx, gesture.kind, gesture.payload)
      if (result.isError) {
        // Ne reste ici qu'une course : une personne qui édite la carte, ou l'étape, au même
        // moment. Les gestes déjà faits le restent ; ceux d'après ne sont pas tentés.
        const rest = gestures.length > done + 1 ? ['La suite de la liste n’a pas été appliquée.'] : []
        return toolText([...lines, resultText(result), ...rest].join('\n'), true)
      }
      lines.push(resultText(result))
    }
    return toolText(lines.join('\n'))
  }
}

const resultText = (result: McpToolResult) => result.content.map((part) => (part.type === 'text' ? part.text : '')).join('')

/**
 * `write_cards` (#769) : l'outil d'écriture unique des cartes. Une liste de changements
 * typés, chacun passant par le geste qui existait déjà, avec ses droits et ses plafonds :
 * le code les applique, la description ne les répète pas. Les anciens outils restent
 * appelables, sans être annoncés, le temps que les clients migrent.
 */
const withType = <T extends string, S extends z.ZodObject>(type: T, schema: S) => z.object({ type: z.literal(type), ...schema.shape })

const writeItemSchema = z.discriminatedUnion('type', [
  withType('create', createCardTool.schema).describe('Ouvre une carte « à faire », avec parente, échéance et blocages.'),
  withType('update', updateItemSchema).describe('Range, clôt, déplace ou réécrit une carte : ce que tu fais seul s’applique, le reste attend un clic.'),
  withType('note', addCardNoteTool.schema).describe('Ajoute une note au fil d’une carte.'),
  withType('relate', relateCardsTool.schema).describe('Pose ou retire un lien « liée à » ou « doublon de ».'),
  withType('take', linkCardTool.schema).describe('Rattache cette session, lancée sans carte, à la carte qui décrit son travail.'),
  withType('draft', proposeCardsTool.schema).describe('Un brouillon de découpage « à valider » : rien n’est créé avant le clic.'),
])

type WriteItem = z.output<typeof writeItemSchema>

export const writeCardsTool = defineTool({
  name: 'write_cards',
  description:
    "Écrit sur les cartes du projet, en une liste de changements typés (`type`) : `create` ouvre une carte « à faire » (pour ce qui sort du sujet de la session, ou une étape de ta carte en `parent`) ; `update` range, clôt, change la parente, l'échéance ou les blocages, ou réécrit ta carte ; `note` laisse à la session suivante ce qu'elle ne redécouvrira pas seule ; `relate` pose un lien « liée à » ou « doublon de » ; `take` rattache la session à la carte qui décrit son travail ; `draft` propose un découpage en cartes que l'utilisateur valide d'un clic. Chaque ligne de la réponse dit si le changement est appliqué ou en attente de clic (verdicts, parente, échéance, blocages, cartes des autres). `reason` dit pourquoi, et devient la note de la carte. Lis d'abord avec list_cards et read_card, pour ne pas doubler une carte.",
  family: 'soleraMcp',
  offered: projectSession,
  schema: z.object({
    changes: z.array(writeItemSchema).describe(`Les changements, de 1 à ${MAX_CARD_CHANGES}, appliqués dans l'ordre.`),
  }),
  handler: async ({ changes }, ctx) => {
    if (changes.length === 0) return toolText('Le paramètre `changes` est requis : au moins un changement, avec son `type`.', true)
    if (changes.length > MAX_CARD_CHANGES) {
      return toolText(`Trop de changements à la fois (${changes.length}, ${MAX_CARD_CHANGES} au plus).`, true)
    }
    // Des lignes `update` qui se suivent se jugent ensemble : une seule demande de clic les
    // couvre, et « deux fois la même carte » se voit sur la série. Une autre ligne entre
    // deux `update` les sépare : l'ordre de la liste est tenu.
    const lines: string[] = []
    let failed = false
    let batchEnd = -1
    for (const [index, change] of changes.entries()) {
      if (index < batchEnd) continue
      const label = `${index + 1}. ${change.type}`
      const { type, ...args } = change
      let result: McpToolResult
      if (type === 'update') {
        let end = index
        while (changes[end + 1]?.type === 'update') end++
        batchEnd = end + 1
        const batch = changes.slice(index, batchEnd) as Extract<WriteItem, { type: 'update' }>[]
        result = await applyUpdates(batch.map(({ type: _, ...rest }) => rest), ctx)
      } else if (type === 'create') result = await createCardTool.handler(args as never, ctx)
      else if (type === 'note') result = await addCardNoteTool.handler(args as never, ctx)
      else if (type === 'relate') result = await relateCardsTool.handler(args as never, ctx)
      else if (type === 'take') result = await linkCardTool.handler(args as never, ctx)
      else if (!grantedFamilies(ctx.caller, ctx.app).has('proposeCards')) {
        result = toolText('Cette session ne peut pas proposer de découpage : ce droit est coupé dans ses paramètres.', true)
      } else result = await proposeCardsTool.handler(args as never, ctx)
      lines.push(`${label} : ${resultText(result)}`)
      if (result.isError) {
        failed = true
        if ((type === 'update' ? batchEnd : index + 1) < changes.length) lines.push('Les changements suivants n’ont pas été appliqués.')
        break
      }
    }
    return toolText(lines.join('\n'), failed)
  },
})

/** Un ancien outil, appelable sans être annoncé : `write_cards` le remplace. */
export const asLegacy = <S extends z.ZodObject>(tool: McpTool<S>): McpTool<S> => ({ ...tool, legacy: true })

export const CARD_TOOLS = [writeCardsTool, updateCardsTool, createCardTool, linkCardTool, relateCardsTool, proposeCardsTool].map((tool) =>
  tool === writeCardsTool ? tool : asLegacy(tool as McpTool),
)

/** Au nom du compte : la carte a cet auteur, sans note de provenance (`createCardFor`). */
export const createCardGlobalTool = globalVariant(createCardTool, { project: 'required', description: CREATE_CARD_DESCRIPTION })
