import { eq } from 'drizzle-orm'
import { z } from 'zod4'
import { cards, conversations } from '@solera/db'
import { MAX_DRAFT_CARDS, cardColumnSchema, type CardColumn } from '@solera/protocol'
import { globalVariant } from '../mcp/global.js'
import { performRequest } from '../mcp/requests.js'
import { defineTool, grantedFamilies, listedAs, projectSession, toolText, type McpToolContext, type McpToolResult } from '../mcp/tools.js'
import { AGENT_CARD_COLUMNS, AGENT_CARD_TARGETS, MAX_CARD_CHANGES } from '../sessions/agent-requests.js'
import { MAX_PRECISION_CHARS, MAX_SUBTASKS, planPrecision, planSubtaskEdit, SUBTASK_LABEL_MAX } from '../sessions/card-gestures.js'
import { Refusal } from '../sessions/refusal.js'

/**
 * Les outils MCP qui écrivent sur le board, servis par le serveur (ADR 0004). Les bornes
 * dites à l'agent sont celles que le service applique.
 *
 * Un outil par geste (#366) : `update_cards` applique ce que la session fait seule et
 * dépose le reste en demande, `create_card` promeut aussi une sous-tâche. La demande de
 * `update_cards` et `propose_cards` attendent un clic : elles restent une ligne
 * d'`agent_requests`. Le reste écrit tout de suite, sans ligne.
 */

const CREATE_CARD_DESCRIPTION =
  "Ouvre une carte dans la colonne « à faire » du board de ce projet, complète d'un coup : sa parente, son échéance, ses sous-tâches et ses liens « bloque ». Sert à noter un travail qui sort du sujet de cette conversation, pour qu'il ne se perde pas — un bug croisé en route, une dette repérée, une suite que l'utilisateur a évoquée —, et à découper un chantier : une carte enfant de la tienne (`parent`) pour une étape qui mérite sa propre session. C'est le geste par défaut pour ce que tu découvres seul ; ne lance une session (start_session) que si l'utilisateur l'a demandé. Appelle list_cards avant, pour ne pas doubler une carte qui existe. Une sous-tâche cochable est un petit pas de la même session ; une carte enfant, un travail à part."

const PROMOTE_DESCRIPTION =
  " Avec `from_subtask`, promeut une sous-tâche de ta carte, devenue trop grosse pour cette session, en carte sœur sous la même parente : la ligne devient `- [ ] #N libellé`, et sa case se cochera seule quand #N sera terminée. La nouvelle carte bloque alors la tienne, sauf avec `blocks: []`. Pour un petit pas, garde la case : une carte coûte une session."

export const createCardTool = defineTool({
  name: 'create_card',
  description: `${CREATE_CARD_DESCRIPTION}${PROMOTE_DESCRIPTION}`,
  family: 'soleraMcp',
  offered: projectSession,
  schema: z.object({
    title: z
      .string()
      .describe("Titre court, à la manière d'un ticket : ce qu'il faut faire, pas ce qu'on a vu. Avec `from_subtask`, le libellé par défaut.")
      .optional(),
    from_subtask: z
      .string()
      .describe('Le libellé d’une sous-tâche de ta carte, tel que read_card le montre, à promouvoir en carte. Seuls `title` et `blocks: []` l’accompagnent.')
      .optional(),
    description: z
      .string()
      .describe(
        "Description en markdown, compréhensible sans ce fil : symptôme, fichiers et lignes en cause, comment reproduire, piste de correction si tu en as une. `#12` cite une autre carte.",
      )
      .optional(),
    parent: z.number().int().describe('Numéro de la carte parente, dont celle-ci est une partie. Une carte ouverte seulement.').optional(),
    due: z
      .string()
      .describe("Échéance, au format AAAA-MM-JJ. Seulement si l'utilisateur en a donné une, ou si la parente en a une que celle-ci doit tenir.")
      .optional(),
    subtasks: z
      .array(z.string())
      .describe(`Sous-tâches cochables, une ligne chacune, ${MAX_SUBTASKS} au plus. Ajoutées en fin de description.`)
      .optional(),
    blocks: z
      .array(z.number().int())
      .describe('Numéros des cartes que celle-ci empêche d’avancer : elles ne s’ouvrent pas avant elle.')
      .optional(),
    blocked_by: z.array(z.number().int()).describe('Numéros des cartes qui doivent être finies avant celle-ci.').optional(),
  }),
  handler: (args, ctx) => {
    const { from_subtask: subtask, title, ...rest } = args
    if (subtask === undefined) {
      if (!title?.trim()) return toolText('Le paramètre `title` est requis.', true)
      return performRequest(ctx, 'create_card', { title, ...rest })
    }
    if (ctx.caller.kind !== 'session') return toolText('`from_subtask` promeut une sous-tâche de la carte de ta session : sans session, pas de carte à toi.', true)
    if (!subtask.trim()) return toolText('Le paramètre `from_subtask` est le libellé de la sous-tâche.', true)
    const { blocks, ...others } = rest
    if (Object.values(others).some((value) => value !== undefined)) {
      return toolText('Avec `from_subtask`, seuls `title` et `blocks: []` sont permis : la carte promue prend la parente de la tienne.', true)
    }
    if (blocks !== undefined && blocks.length > 0) {
      return toolText('Avec `from_subtask`, la nouvelle carte bloque la tienne ; `blocks: []` pour qu’elle ne bloque rien.', true)
    }
    return performRequest(ctx, 'promote_subtask', { subtask, ...(title !== undefined ? { title } : {}), blocks: blocks === undefined })
  },
})

export const linkCardTool = defineTool({
  name: 'link_card',
  description:
    "Rattache cette conversation à une carte du board, quand elle a été lancée sans carte et qu'une carte décrit bien son travail : l'utilisateur te le dit, ou list_cards en montre une dont c'est exactement le sujet. La carte passe en « en cours » si elle était « à faire », et ses notes et update_cards deviennent les tiens. Seulement si la conversation n'a pas de carte : en changer se fait dans l'interface. Dans le doute, demande plutôt que de choisir.",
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
      .describe('Numéro de la carte de départ ; pour `duplicate_of`, la copie. Par défaut, la carte de cette conversation.')
      .optional(),
    remove: z.boolean().describe('Vrai pour retirer le lien au lieu de le poser.').optional(),
  }),
  handler: (args, ctx) => performRequest(ctx, 'relate_cards', args),
})

export const proposeCardsTool = defineTool({
  name: 'propose_cards',
  description:
    "Propose un découpage en cartes, **sans rien créer** : un brouillon — une parente et des cartes enfants, avec leurs descriptions, sous-tâches et dépendances — s'affiche dans cette conversation comme un bloc que l'utilisateur corrige (renommer, retirer une carte ou un lien) puis valide d'un clic. C'est ce clic qui crée tout, et tu reçois alors un message avec les numéros. Sert quand l'utilisateur te dicte un chantier à découper, ou qu'une carte se révèle trop grosse pour une seule session. Avant : list_cards et read_card sur les cartes proches, pour ne pas doubler ce qui existe (cite-les dans `related` plutôt que de les recréer), et lis le code concerné. Pour une correction demandée dans le fil, redépose un brouillon **entier** : il remplace celui qui attendait. Ne crée pas ces cartes toi-même avec create_card.",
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
    milestone: z
      .object({
        title: z.string().describe('Le nom du jalon.'),
        description: z.string().describe('Ce que le jalon vise, en markdown : la cible, ce qui est décidé, ce qui reste ouvert.').optional(),
        due: z.string().describe("Échéance au format AAAA-MM-JJ, seulement si l'utilisateur en a donné une.").optional(),
      })
      .describe('Une parente neuve, créée avec les cartes : le jalon du chantier. À la place de `parent`.')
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
            .describe("Description en markdown, compréhensible sans ce fil : le besoin, ce qui est décidé, les fichiers concernés. `#12` cite une carte.")
            .optional(),
          subtasks: z.array(z.string()).describe('Sous-tâches cochables, une ligne chacune.').optional(),
          after: z.array(z.string()).describe('Clés des cartes du brouillon qui doivent être finies avant celle-ci (liens « bloque »).').optional(),
          blocked_by: z.array(z.number().int()).describe('Numéros des cartes existantes qui doivent être finies avant celle-ci.').optional(),
          related: z
            .array(z.number().int())
            .describe('Numéros des cartes existantes proches, qui seront liées à celle-ci (« liée à »).')
            .optional(),
        }),
      )
      .describe(
        `Les cartes, de 1 à ${MAX_DRAFT_CARDS}, dans l'ordre où elles se liront. Une carte est un travail d'une session : une PR. Les petits pas vont en sous-tâches.`,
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
  subtasks?: { check?: string[]; uncheck?: string[]; add?: string[] }
  append_description?: string
  reason?: string
}

/** Ce qu'une ligne demande qui attend un clic, sous la forme de la demande de rangement. */
type FiledChange = Omit<CardUpdate, 'subtasks' | 'append_description'> & { card: number; reason: string; add_subtasks?: string[] }

/** Un geste que la session fait seule sur sa carte, sous la forme que le service attend. */
type OwnGesture =
  | { kind: 'move_card'; payload: { column: string; reason?: string } }
  | { kind: 'edit_subtasks'; payload: { check?: string[]; uncheck?: string[]; add?: string[] } }
  | { kind: 'append_card_description'; payload: { text: string } }

/**
 * La carte de la conversation : son numéro, sa colonne, qui dit si elle se range seule, et
 * de quoi valider les gestes sur sa description (`planSubtaskEdit`, `planPrecision`).
 */
type OwnCard = { number: number; column: CardColumn; description: string; sessionTitle: string }

function ownCardOf(ctx: McpToolContext): OwnCard | null {
  if (ctx.caller.kind !== 'session') return null
  return (
    ctx.app.db
      .select({ number: cards.number, column: cards.column, description: cards.description, sessionTitle: conversations.title })
      .from(conversations)
      .innerJoin(cards, eq(cards.id, conversations.cardId))
      .where(eq(conversations.id, ctx.caller.grant.conversationId))
      .get() ?? null
  )
}

/**
 * Sépare une ligne en ce que la session fait seule et ce qui se propose. Seule : sur sa
 * carte, la colonne quand ni l'arrivée ni le départ ne sont des verdicts, les sous-tâches
 * et les précisions. Le reste attend le clic d'une personne. Rend un refus en texte.
 */
function splitUpdate(change: CardUpdate, own: OwnCard | null): { gestures: OwnGesture[]; filed: FiledChange | null } | string {
  const number = change.card ?? own?.number
  if (number === undefined) {
    return "Cette conversation n'est rattachée à aucune carte : donne `card`, ou rattache-la avec link_card si une carte décrit ton travail."
  }
  const mine = own !== null && number === own.number
  const gestures: OwnGesture[] = []
  const filed: Partial<FiledChange> = {}
  const reason = change.reason?.trim() ?? ''

  if (change.column !== undefined && !UPDATE_COLUMNS.includes(change.column)) {
    return `Colonne inconnue pour #${number} : ${UPDATE_COLUMNS.join(', ')}.`
  }
  const agentTarget = (AGENT_CARD_TARGETS as readonly string[]).includes(change.column ?? '')
  if (change.column !== undefined) {
    if (mine && change.close !== true && agentTarget && AGENT_CARD_COLUMNS.includes(own.column)) {
      gestures.push({ kind: 'move_card', payload: { column: change.column, ...(reason ? { reason } : {}) } })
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
  const { check, uncheck, add } = change.subtasks ?? {}
  if (mine) {
    if (check?.length || uncheck?.length || add?.length) {
      gestures.push({ kind: 'edit_subtasks', payload: { check, uncheck, add } })
    }
    if (change.append_description !== undefined) {
      if (!change.append_description.trim()) return 'Le champ `append_description` est vide.'
      gestures.push({ kind: 'append_card_description', payload: { text: change.append_description } })
    }
  } else {
    if (check?.length || uncheck?.length) return `Cocher ou décocher ne se fait que sur ta carte, et #${number} ne l'est pas : propose plutôt une sous-tâche avec \`subtasks.add\`.`
    if (change.append_description !== undefined) return `La description ne se complète que sur ta carte, et #${number} ne l'est pas : laisse plutôt une note avec add_card_note.`
    if (add?.length) filed.add_subtasks = add
  }

  if (gestures.length === 0 && Object.keys(filed).length === 0) {
    return `Rien à changer pour #${number} : donne au moins un de column, close, parent, due, blocks, unblocks, subtasks, append_description.`
  }
  if (Object.keys(filed).length === 0) return { gestures, filed: null }
  if (!reason) {
    return `Le champ \`reason\` est requis pour #${number} : ce changement attend le clic d'une personne. Dis ce que tu as constaté, en une phrase. Une demande sans raison n'est pas une proposition.`
  }
  return { gestures, filed: { ...filed, card: number, reason } }
}

export const updateCardsTool = defineTool({
  name: 'update_cards',
  description:
    "Change une ou plusieurs cartes du board : leur colonne, leur parente, leur échéance, leurs liens « bloque », leurs sous-tâches, ou complète la description de la tienne. Un seul geste, et Solera décide : ce que tu peux faire seul s'applique tout de suite, le reste devient une demande qui attend le clic du propriétaire du projet, et la réponse dit lequel. **Sur ta carte**, et sans demander : la ranger en à faire (todo), à préciser (to_clarify), en cours (in_progress) ou à vérifier (review), quand ton travail change d'étape — « à préciser » quand elle ne dit pas assez pour écrire du code et que tu poses tes questions (laisse-les aussi en note avec add_card_note), « en cours » quand tu reprends, « à vérifier » quand une personne doit relire (une PR ouverte, par exemple) ; cocher, décocher ou ajouter des sous-tâches (`subtasks`), au fur et à mesure, c'est la barre d'avancement que l'utilisateur voit ; compléter sa description (`append_description`) quand le cahier des charges a bougé en route, en fin, dans une section « Précisions », sans toucher au texte d'origine — pas pour un compte rendu, c'est le rôle de add_card_note. **Ce qui attend un clic** : terminé et abandonné, qui sont des verdicts, la parente, l'échéance, les blocages, et tout changement sur une autre carte, où l'on peut seulement proposer d'ajouter des sous-tâches. Quand le travail d'une carte est fini et opérationnel — sa PR fusionnée et le résultat vérifié —, propose de la **clore** avec `close: true` : le clic la range en terminé, archive toutes ses conversations, la tienne comprise, retire ses worktrees et supprime ses branches fusionnées, sans rien forcer là où du travail n'est pas poussé. Une carte dont la PR n'est pas fusionnée est refusée. Une carte parente se clôt une fois sa PR vers la branche par défaut fusionnée ; si des enfants restent ouvertes, la clôture les abandonne : ne le propose que si l'on t'a dit qu'elles ne se feront pas. Une raison écrite est obligatoire pour ce qui attend un clic. Une seule demande en attente à la fois, et un seul clic accorde la liste entière : groupe ce qui se décide ensemble. L'issue d'une demande t'arrive en message à ton prochain tour, sans te relancer.",
  family: 'soleraMcp',
  offered: projectSession,
  schema: z.object({
    changes: z
      .array(
        z.object({
          card: z
            .number()
            .int()
            .describe("Numéro de la carte, tel qu'il s'écrit après le `#`. Par défaut, la carte de cette conversation.")
            .optional(),
          // Annoncée fermée, et refusée par `splitUpdate` avec ses propres mots.
          column: listedAs(
            z.string().describe('Colonne visée : todo, to_clarify (à préciser, ta carte seulement), in_progress, review, done ou abandoned. Avec `close`, done (par défaut) ou abandoned.'),
            { enum: [...UPDATE_COLUMNS] },
          ).optional(),
          close: z
            .boolean()
            .describe(
              "Proposer de clore la carte : la ranger en terminé si elle n'y est pas, archiver toutes ses conversations, retirer ses worktrees et supprimer ses branches dont la PR est fusionnée.",
            )
            .optional(),
          parent: z.number().int().describe('Numéro de la nouvelle parente, ou 0 pour la détacher de la sienne.').optional(),
          due: z.string().describe("Nouvelle échéance au format AAAA-MM-JJ, ou une chaîne vide pour l'enlever.").optional(),
          blocks: z.array(z.number().int()).describe('Cartes que celle-ci devra bloquer.').optional(),
          unblocks: z.array(z.number().int()).describe("Cartes qu'elle cessera de bloquer.").optional(),
          subtasks: z
            .object({
              check: z.array(z.string()).describe('Libellés à cocher, tels que read_card les montre. Ta carte seulement.').optional(),
              uncheck: z.array(z.string()).describe('Libellés à décocher. Ta carte seulement.').optional(),
              add: z
                .array(z.string())
                .describe(
                  `Sous-tâches à ajouter, non cochées, une ligne chacune, ${MAX_SUBTASKS} au plus et ${SUBTASK_LABEL_MAX} caractères chacune. Sur une autre carte, proposées.`,
                )
                .optional(),
            })
            .describe('Les sous-tâches, les cases `- [ ]` de la description.')
            .optional(),
          append_description: z
            .string()
            .describe(`Ce qu'il faut ajouter à la description de ta carte, en markdown, ${MAX_PRECISION_CHARS} caractères au plus. Écrit pour être lu sans ce fil.`)
            .optional(),
          reason: z
            .string()
            .describe(
              "Pourquoi, en une phrase : ce que tu as constaté, pas ce que tu en conclus. Obligatoire pour ce qui attend un clic, c'est elle que l'utilisateur lit avant de cliquer ; facultative pour ranger ta carte, et ajoutée à la note (« PR #34 ouverte »).",
            )
            .optional(),
        }),
      )
      .describe(`Les changements, de 1 à ${MAX_CARD_CHANGES} cartes.`),
  }),
  handler: async (args, ctx) => {
    const { changes } = args
    if (changes.length === 0) return toolText('Le paramètre `changes` est requis : au moins une carte, et ce qu’il faut y changer.', true)
    if (changes.length > MAX_CARD_CHANGES) {
      return toolText(`Trop de cartes à la fois (${changes.length}, ${MAX_CARD_CHANGES} au plus). Garde ce qui se décide ensemble.`, true)
    }
    const own = ownCardOf(ctx)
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
      const split = splitUpdate(change, own)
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
        `Cette session ne peut pas proposer de changement sur ${cardsFiled} (terminé, abandonné, parente, échéance, blocages, ou une autre carte que la sienne) : ce droit est coupé dans ses réglages. Rien n'a été changé.`,
        true,
      )
    }
    if (own) {
      const draft = { number: own.number, description: own.description }
      try {
        for (const gesture of gestures) {
          if (gesture.kind === 'edit_subtasks') draft.description = planSubtaskEdit(draft, gesture.payload).description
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
    for (const gesture of gestures) {
      const result = await performRequest(ctx, gesture.kind, gesture.payload)
      if (result.isError) {
        // Ne reste ici qu'une course : une personne qui édite la carte au même moment.
        const rest = gestures.length > 1 ? ['Le reste de ta carte n’a pas été changé.'] : []
        return toolText([...lines, resultText(result), ...rest].join('\n'), true)
      }
      lines.push(resultText(result))
    }
    return toolText(lines.join('\n'))
  },
})

const resultText = (result: McpToolResult) => result.content.map((part) => (part.type === 'text' ? part.text : '')).join('')

export const CARD_TOOLS = [updateCardsTool, createCardTool, linkCardTool, relateCardsTool, proposeCardsTool]

/** Au nom du compte : la carte a cet auteur, sans note de provenance (`createCardFor`). */
export const createCardGlobalTool = globalVariant(createCardTool, { project: 'required', description: CREATE_CARD_DESCRIPTION, drop: ['from_subtask'] })
