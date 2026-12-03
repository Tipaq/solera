import { z } from 'zod4'
import { MAX_DRAFT_CARDS, cardColumnSchema } from '@solera/protocol'
import { performRequest } from '../mcp/requests.js'
import { defineTool, toolText, type McpCaller } from '../mcp/tools.js'
import { AGENT_CARD_TARGETS, MAX_CARD_CHANGES } from '../sessions/agent-requests.js'
import { MAX_PRECISION_CHARS, MAX_SUBTASKS } from '../sessions/card-gestures.js'

/**
 * Les outils MCP qui écrivent sur le board, servis par le serveur (ADR 0004). Noms,
 * paramètres et textes sont ceux de l'ancien `solera-mcp.mjs`, et les bornes dites à
 * l'agent sont celles que le service applique.
 *
 * `request_card_change` et `propose_cards` attendent un clic : leur demande reste une
 * ligne d'`agent_requests`. Les autres écrivent tout de suite, sans ligne.
 */

/** Une carte appartient à un projet : un fil libre n'a aucun board. */
const inProject = (caller: McpCaller) => caller.kind === 'session' && caller.grant.scope.projectId !== null

/**
 * Une liste de valeurs annoncée dans le schéma, mais vérifiée par le handler ou le
 * service : une valeur hors liste reçoit le texte qui dit quoi faire (« terminé se
 * demande avec request_card_change »), et non le refus générique des arguments.
 */
function announcedEnum(values: readonly string[], description: string) {
  return z.string().meta({ description, enum: [...values] })
}

export const createCardTool = defineTool({
  name: 'create_card',
  description:
    "Ouvre une carte dans la colonne « à faire » du board de ce projet, complète d'un coup : sa parente, son échéance, ses sous-tâches et ses liens « bloque ». Sert à noter un travail qui sort du sujet de cette conversation, pour qu'il ne se perde pas — un bug croisé en route, une dette repérée, une suite que l'utilisateur a évoquée —, et à découper un chantier : une carte enfant de la tienne (`parent`) pour une étape qui mérite sa propre session. C'est le geste par défaut pour ce que tu découvres seul ; ne lance une session (start_session) que si l'utilisateur l'a demandé. Appelle list_cards avant, pour ne pas doubler une carte qui existe. Une sous-tâche cochable est un petit pas de la même session ; une carte enfant, un travail à part.",
  family: 'soleraMcp',
  offered: inProject,
  schema: z.object({
    title: z.string().describe("Titre court, à la manière d'un ticket : ce qu'il faut faire, pas ce qu'on a vu."),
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
    if (!args.title.trim()) return toolText('Le paramètre `title` est requis.', true)
    return performRequest(ctx, 'create_card', args)
  },
})

export const moveCardTool = defineTool({
  name: 'move_card',
  description:
    "Range la carte de cette conversation, sans demander : à faire (todo), à préciser (to_clarify), en cours (in_progress) ou à vérifier (review). Fais-le de toi-même quand ton travail change d'étape — « à préciser » quand la carte ne dit pas assez pour écrire du code et que tu poses tes questions (laisse-les aussi en note avec add_card_note), « en cours » quand tu reprends, « à vérifier » quand tu as fini et qu'une personne doit relire (une PR ouverte, par exemple). « À préciser » n'est pas une colonne mais un état de « à faire » : la carte y retourne, et en ressort quand tu la passes en cours. Seulement ta carte : « terminé » et « abandonné » sont des verdicts qu'une personne pose, et une carte qui y est ne bouge plus. Pour ceux-là, ou pour la carte d'une autre session, propose le changement avec request_card_change. Le déplacement laisse une note sur la carte, signée de cette session.",
  family: 'soleraMcp',
  offered: inProject,
  schema: z.object({
    column: announcedEnum(
      AGENT_CARD_TARGETS,
      'Où la ranger : todo (à faire), to_clarify (à préciser), in_progress (en cours) ou review (à vérifier).',
    ),
    reason: z.string().describe("Pourquoi, en une phrase, ajoutée à la note : « PR #34 ouverte », par exemple. Facultatif.").optional(),
  }),
  handler: (args, ctx) => performRequest(ctx, 'move_card', args),
})

export const appendCardDescriptionTool = defineTool({
  name: 'append_card_description',
  description:
    "Complète la description de la carte de cette conversation, sans réécrire ce qui précède : ton texte part en fin, dans une section « Précisions », daté et signé de cette session, et une note sur la carte le dit. Sert quand le cahier des charges a bougé en route — une réponse de l'utilisateur qui tranche une question, une contrainte découverte qui change ce qui est attendu — et que la session suivante doit le lire dans la description plutôt que de le chercher dans les notes. Pas pour un compte rendu de ce que tu as fait : c'est le rôle de add_card_note. Le texte d'origine appartient à qui l'a écrit, et tu n'y touches pas.",
  family: 'soleraMcp',
  offered: inProject,
  schema: z.object({
    text: z.string().describe(`Ce qu'il faut ajouter, en markdown, ${MAX_PRECISION_CHARS} caractères au plus. Écrit pour être lu sans ce fil.`),
  }),
  handler: (args, ctx) => {
    if (!args.text.trim()) return toolText('Le paramètre `text` est requis.', true)
    return performRequest(ctx, 'append_card_description', args)
  },
})

export const editSubtasksTool = defineTool({
  name: 'edit_subtasks',
  description:
    "Coche, décoche ou ajoute des sous-tâches — les cases `- [ ]` de la description — sur la carte de cette conversation. Coche au fur et à mesure que tu les termines : c'est la barre d'avancement que l'utilisateur voit sur le board. Désigne-les par leur libellé, tel que read_card le montre. Les ajouts vont sous la dernière case, ou dans une section « Sous-tâches » s'il n'y en a pas, et une note sur la carte le dit.",
  family: 'soleraMcp',
  offered: inProject,
  schema: z.object({
    check: z.array(z.string()).describe('Libellés des sous-tâches à cocher.').optional(),
    uncheck: z.array(z.string()).describe('Libellés des sous-tâches à décocher.').optional(),
    add: z.array(z.string()).describe('Sous-tâches à ajouter, non cochées, une ligne chacune.').optional(),
  }),
  handler: (args, ctx) => performRequest(ctx, 'edit_subtasks', args),
})

export const promoteSubtaskTool = defineTool({
  name: 'promote_subtask',
  description:
    "Promeut une sous-tâche de la carte de cette conversation en carte à part entière, quand elle se révèle trop grosse pour cette session : une carte sœur, sous la même parente, que start_session pourra confier à une autre session. La ligne devient `- [ ] #N libellé`, et sa case se cochera seule quand #N sera terminée. Par défaut, la nouvelle carte bloque la tienne, puisque ta carte attendait cette sous-tâche ; `blocks: false` si ce n'est pas le cas. Pour un petit pas, garde la case : une carte coûte une session.",
  family: 'soleraMcp',
  offered: inProject,
  schema: z.object({
    subtask: z.string().describe('Le libellé de la sous-tâche, tel que read_card le montre.'),
    title: z.string().describe('Le titre de la nouvelle carte, quand le libellé n’en fait pas un bon. Par défaut, le libellé.').optional(),
    blocks: z.boolean().describe('Vrai par défaut : la nouvelle carte bloque la tienne.').optional(),
  }),
  handler: (args, ctx) => {
    if (!args.subtask.trim()) return toolText('Le paramètre `subtask` est le libellé de la sous-tâche.', true)
    return performRequest(ctx, 'promote_subtask', args)
  },
})

export const linkCardTool = defineTool({
  name: 'link_card',
  description:
    "Rattache cette conversation à une carte du board, quand elle a été lancée sans carte et qu'une carte décrit bien son travail : l'utilisateur te le dit, ou list_cards en montre une dont c'est exactement le sujet. La carte passe en « en cours » si elle était « à faire », et ses notes, move_card et append_card_description deviennent les tiens. Seulement si la conversation n'a pas de carte : en changer se fait dans l'interface. Dans le doute, demande plutôt que de choisir.",
  family: 'soleraMcp',
  offered: inProject,
  schema: z.object({
    card: z.number().int().describe("Numéro de la carte, tel qu'il s'écrit après le `#`."),
  }),
  handler: (args, ctx) => performRequest(ctx, 'link_card', args),
})

export const relateCardsTool = defineTool({
  name: 'relate_cards',
  description:
    "Pose ou retire un lien informatif entre deux cartes du projet : `related` (« liée à », dans les deux sens) quand l'une éclaire l'autre — même sujet vu d'un autre angle, une décision prise dans l'une qui touche l'autre ; `duplicate_of` (« doublon de ») quand `card` demande la même chose que `target`, l'originale. Ces liens ne changent ni l'ordre du travail ni la colonne : tu les poses seul, sur n'importe quelle carte, et une note sur `card` le dit. Pas pour dire qu'une carte attend une autre : c'est un lien « bloque », que tu proposes avec request_card_change. Un doublon n'est pas clos par ce lien : la fiche propose à l'utilisateur de l'abandonner.",
  family: 'soleraMcp',
  offered: inProject,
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
  offered: inProject,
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

export const requestCardChangeTool = defineTool({
  name: 'request_card_change',
  description:
    "Propose de changer une ou plusieurs cartes du board : leur colonne, leur parente, leur échéance, leurs liens « bloque », ou de leur ajouter des sous-tâches. **Ne change rien** : dépose une demande qui apparaît dans cette conversation et attend un clic du propriétaire du projet — c'est lui qui range son board, jamais toi. Sert pour ce que tu ne fais pas seul : passer une carte en terminé ou abandonné (une PR fusionnée et publiée, un chantier qu'une décision a rendu sans objet), toucher à la carte d'une autre session, ou changer l'échéance, la parente ou les blocages d'une carte qui existe déjà. Toutes les colonnes sont permises. Quand le travail d'une carte est fini et opérationnel — sa PR fusionnée et le résultat vérifié —, propose de la **clore** avec `close: true` : le clic la range en terminé, archive toutes ses conversations, la tienne comprise, retire ses worktrees et supprime ses branches fusionnées, sans rien forcer là où du travail n'est pas poussé. Dis dans la raison ce que tu as vérifié. Une carte dont la PR n'est pas fusionnée est refusée. Une carte parente se clôt une fois sa PR vers la branche par défaut fusionnée ; si des enfants restent ouvertes, la clôture les abandonne et la demande les nomme : ne le propose que si l'on t'a dit qu'elles ne se feront pas. Une raison écrite est obligatoire par carte. Une seule demande en attente à la fois, et un seul clic accorde la liste entière : groupe ce qui se décide ensemble plutôt que de déposer carte par carte. L'issue t'arrive en message à ton prochain tour, sans te relancer.",
  family: 'cardFiling',
  offered: inProject,
  schema: z.object({
    changes: z
      .array(
        z.object({
          card: z.number().int().describe("Numéro de la carte, tel qu'il s'écrit après le `#`."),
          column: announcedEnum(cardColumnSchema.options, 'Colonne visée. Avec `close`, done (par défaut) ou abandoned.').optional(),
          close: z
            .boolean()
            .describe(
              "Clore la carte : la ranger en terminé si elle n'y est pas, archiver toutes ses conversations, retirer ses worktrees et supprimer ses branches dont la PR est fusionnée.",
            )
            .optional(),
          parent: z.number().int().describe('Numéro de la nouvelle parente, ou 0 pour la détacher de la sienne.').optional(),
          due: z.string().describe("Nouvelle échéance au format AAAA-MM-JJ, ou une chaîne vide pour l'enlever.").optional(),
          blocks: z.array(z.number().int()).describe('Cartes que celle-ci devra bloquer.').optional(),
          unblocks: z.array(z.number().int()).describe("Cartes qu'elle cessera de bloquer.").optional(),
          add_subtasks: z
            .array(z.string())
            .describe(
              `Sous-tâches à ajouter à la carte, une ligne chacune, ${MAX_SUBTASKS} au plus et 300 caractères chacune. Ajoutées sous ses sous-tâches existantes ; une qu'elle porte déjà est refusée.`,
            )
            .optional(),
          reason: z
            .string()
            .describe(
              "Pourquoi, en une phrase : ce que tu as constaté qui justifie le changement, pas ce que tu en conclus. C'est elle que l'utilisateur lit avant de cliquer, et une demande sans raison écrite est refusée.",
            ),
        }),
      )
      .describe(
        `Les changements proposés, de 1 à ${MAX_CARD_CHANGES} cartes. Chacun porte au moins un de column, close, parent, due, blocks, unblocks, add_subtasks.`,
      ),
  }),
  handler: (args, ctx) => {
    // Revalidé par le service, qui seul a la base pour autorité. La raison est le seul
    // champ qu'on refuse sans regarder la carte : sans elle, ce n'est pas une proposition.
    const { changes } = args
    if (changes.length === 0) {
      return toolText('Le paramètre `changes` est requis : au moins un {card, reason} et ce qu’il faut changer.', true)
    }
    if (changes.length > MAX_CARD_CHANGES) {
      return toolText(`Trop de cartes dans une demande (${changes.length}, ${MAX_CARD_CHANGES} au plus). Garde ce qui se décide ensemble.`, true)
    }
    const columns: readonly string[] = cardColumnSchema.options
    for (const change of changes) {
      if (change.column !== undefined && !columns.includes(change.column)) {
        return toolText(`Colonne inconnue pour #${change.card} : ${columns.join(', ')}.`, true)
      }
      if (!change.reason.trim()) {
        return toolText(
          `Le champ \`reason\` est requis pour #${change.card} : dis ce que tu as constaté, en une phrase. Une demande sans raison n'est pas une proposition.`,
          true,
        )
      }
    }
    return performRequest(ctx, 'request_card_change', args)
  },
})

export const CARD_TOOLS = [
  moveCardTool,
  createCardTool,
  appendCardDescriptionTool,
  editSubtasksTool,
  promoteSubtaskTool,
  linkCardTool,
  relateCardsTool,
  proposeCardsTool,
  requestCardChangeTool,
]
