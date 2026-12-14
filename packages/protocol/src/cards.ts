import { z } from 'zod'
// `import type` et non `import { type … }` : avec `verbatimModuleSyntax`, la seconde
// forme laisse un import à l'exécution, et `events.ts` importe maintenant d'ici le
// schéma de colonne pour ses événements de rangement de carte. Le cycle qui en
// résulterait mettrait `cardColumnSchema` en zone morte au chargement.
import type { ConversationStatus } from './api.js'
import type { AgentKind } from './events.js'
import type { CardIssueDto } from './issues.js'
import type { CardRefinementDto } from './refinement.js'

/**
 * Colonne du board, c'est-à-dire la position choisie d'une carte dans le workflow.
 *
 * Délibérément pas nommée `status` : ce mot désigne l'état d'exécution d'une
 * conversation, et confondre les deux est le piège central de ce chantier. Une carte
 * porte trois axes orthogonaux — la colonne, qui se décide ; l'activité, qui s'observe
 * sur les conversations rattachées et n'est jamais persistée ici ; l'état de merge, qui
 * se lit dans git. Seul le premier est un champ de la table.
 *
 * La liste est fermée : les colonnes personnalisables rendraient l'état illisible pour
 * les dérivations et pour les outils qui liront le board.
 */
export const cardColumnSchema = z.enum(['todo', 'in_progress', 'review', 'done', 'abandoned'])
export type CardColumn = z.infer<typeof cardColumnSchema>

/** Ordre d'affichage des colonnes, du backlog vers les sorties. */
export const CARD_COLUMNS: readonly CardColumn[] = [
  'todo',
  'in_progress',
  'review',
  'done',
  'abandoned',
]

/**
 * Colonnes de sortie, repliées par défaut sur le board : sans quoi un projet ancien
 * finit dominé par son cimetière.
 */
export const CARD_CLOSED_COLUMNS: readonly CardColumn[] = ['done', 'abandoned']

const TITLE_MAX = 200
const DESCRIPTION_MAX = 20_000

export const createCardBodySchema = z.object({
  title: z.string().min(1).max(TITLE_MAX),
  description: z.string().max(DESCRIPTION_MAX).default(''),
  column: cardColumnSchema.default('todo'),
  /** La parente, pour découper une carte : lui ajouter un enfant. */
  parentId: z.string().uuid().optional(),
  /** L'échéance, en minuit local du jour : une carte se crée datée d'un seul appel. */
  dueAt: z.number().int().nullable().optional(),
})

export const updateCardBodySchema = z
  .object({
    title: z.string().min(1).max(TITLE_MAX),
    description: z.string().max(DESCRIPTION_MAX),
    column: cardColumnSchema,
    /**
     * Échéance, ou `null` pour l'enlever. Nullable et non optionnelle : « pas de date »
     * est un choix qui s'écrit, alors que l'absence de clé veut dire « n'y touche pas ».
     */
    dueAt: z.number().int().nullable(),
    /** Carte parente à laquelle celle-ci se rattache, ou `null` pour l'en détacher. */
    parentId: z.string().uuid().nullable(),
    /**
     * Pose ou lève l'état « à préciser ». Le poser ramène la carte dans « à faire » :
     * c'est un état de cette colonne, pas une colonne de plus.
     */
    toClarify: z.boolean(),
    /** Épingle la carte en tête des listes, ou la désépingle. */
    pinned: z.boolean(),
  })
  .partial()

/**
 * Accepte une carte venue de l'extérieur. Avec `parentId`, c'est le geste
 * « Rattacher à une carte » : elle est acceptée et rangée sous cette parente d'un coup.
 */
export const acceptCardBodySchema = z.object({
  parentId: z.string().uuid().optional(),
})

/**
 * La colonne d'une carte parente, déduite de celles de ses enfants.
 *
 * « En cours » dès qu'un enfant a commencé, terminé compris : le travail est entamé.
 * « À faire » tant qu'aucun n'a bougé. Jamais « terminé » : quand tous les enfants
 * sont fermés, le passage est proposé (`parentCloseProposed`), et c'est une personne
 * qui ferme. Jamais « en relecture » non plus : une parente ne se relit pas, ce sont
 * ses enfants qui ont des PR.
 *
 * Ne s'applique qu'à une parente encore ouverte ; une fois fermée, elle ne se rouvre
 * pas seule parce qu'un enfant a bougé. Le serveur ne l'impose pas non plus à une mère
 * « à vérifier », ni ne fait retomber en « à faire » une mère qui a sa propre session
 * (`syncParentColumn`, `apps/server/src/cards/tree.ts`).
 */
export function deriveParentColumn(children: readonly CardColumn[]): CardColumn {
  return children.some((column) => column !== 'todo' && column !== 'abandoned') ? 'in_progress' : 'todo'
}

/** Tous les enfants sont fermés, au moins un livré, et la parente pas encore close. */
export function parentCloseProposed(card: { column: CardColumn; children: readonly { column: CardColumn }[] }): boolean {
  return (
    !CARD_CLOSED_COLUMNS.includes(card.column) &&
    card.children.length > 0 &&
    card.children.every((child) => CARD_CLOSED_COLUMNS.includes(child.column)) &&
    card.children.some((child) => child.column === 'done')
  )
}

/**
 * Pose ou retire un lien « bloque » entre deux cartes du même projet.
 *
 * Posé à la main et donc affirmé, à l'inverse des références `#12` que l'enregistrement
 * d'une description réécrit : les deux ne vivent pas dans la même table, et une
 * correction de phrase ne doit pas effacer un blocage que quelqu'un a constaté.
 */
export const cardBlockBodySchema = z.object({
  /** La carte que celle-ci empêche d'avancer. */
  blockedId: z.string().uuid(),
})

/**
 * Les liens informatifs entre cartes (#109) : ils ne changent ni l'ordre du travail ni
 * la colonne. `related` se lit des deux bouts ; `duplicate_of` va de la copie vers
 * l'originale.
 */
export const CARD_RELATION_KINDS = ['related', 'duplicate_of'] as const
export const cardRelationKindSchema = z.enum(CARD_RELATION_KINDS)
export type CardRelationKind = z.infer<typeof cardRelationKindSchema>

/**
 * Pose un lien informatif depuis la carte de l'URL. Pour `duplicate_of`, remplace
 * l'originale déjà posée : une copie n'en a qu'une, et le sélecteur de la fiche la
 * change d'un geste, comme la parente.
 */
export const cardRelationBodySchema = z.object({
  kind: cardRelationKindSchema,
  targetId: z.string().uuid(),
})

/** Une carte vue depuis une autre : de quoi rendre une puce `#12` sans second appel. */
export interface CardLinkDto {
  id: string
  number: number
  title: string
  column: CardColumn
}

/**
 * La PR d'une branche de parente vers la branche par défaut, que Solera ouvre quand les
 * enfants sont closes (#68). Un jalon reste « Lancé » tant que `mergedAt` est nul.
 */
export interface CardBranchPrDto {
  number: number
  url: string
  /** La branche qu'elle vise ; `null` tant que Solera ne l'a pas relevée sur la forge. */
  base: string | null
  /** Fusionnée depuis Solera ou vue fusionnée sur la forge ; `null` tant qu'elle ne l'est pas. */
  mergedAt: number | null
  /** Vue fermée sans fusion sur la forge (#198) ; `null` ouverte, ou rouverte depuis. */
  closedAt: number | null
}

/**
 * Une conversation rattachée, telle que la carte a besoin de la montrer.
 *
 * `status` est l'état au chargement, comme partout ailleurs : le flux de statuts du
 * WebSocket a le dernier mot côté client.
 */
export interface CardConversationDto {
  id: string
  title: string
  agent: AgentKind
  status: ConversationStatus
  costUsd: number
  worktreeId: string | null
  worktreeName: string | null
  archivedAt: number | null
  createdAt: number
  /**
   * Une session qui découpe la carte (`splitCardId`) sans la traiter (#474) : listée
   * parmi ses sessions, elle ne compte ni pour son état ni pour la session qu'ouvre un
   * clic sur la carte.
   */
  split: boolean
}

const NOTE_MAX = 8_000

export const createCardNoteBodySchema = z.object({
  body: z.string().min(1).max(NOTE_MAX),
})

/**
 * Une note du fil d'une carte : ce qu'une session a fait, trouvé ou décidé.
 *
 * Ajoutée, jamais réécrite, et distincte de la description : celle-ci est l'énoncé du
 * travail, tenu par une personne ; les notes en sont l'historique, écrit surtout par
 * les agents.
 */
export interface CardNoteDto {
  id: string
  body: string
  createdAt: number
  /**
   * Qui l'a écrite. Une note d'agent porte sa conversation, pour qu'on puisse aller
   * lire le travail dont elle rend compte ; `null` quand la conversation a été
   * supprimée depuis, la note lui survivant.
   */
  author:
    | { kind: 'agent'; agent: AgentKind; conversationId: string | null; conversationTitle: string }
    | { kind: 'user'; name: string }
}

export interface CardDto {
  id: string
  projectId: string
  /** Numéro court, unique dans le projet, tel qu'il s'écrit après le `#`. */
  number: number
  title: string
  description: string
  column: CardColumn
  position: number
  /** Échéance choisie, `null` tant que personne n'en a posé — et c'est la norme. */
  dueAt: number | null
  /** La carte parente. */
  parent: CardLinkDto | null
  /**
   * Les enfants directs, par numéro. Une carte qui en a sert de regroupement : le
   * kanban ne la montre pas, et sa colonne se déduit d'eux (`deriveParentColumn`).
   */
  children: CardLinkDto[]
  /**
   * La branche où les enfants se fusionnent (#68), créée au premier besoin ; `null` pour
   * une carte qui n'en a pas encore.
   */
  branch: string | null
  /** La PR de cette branche vers la branche par défaut, une fois ouverte (#187). */
  branchPr: CardBranchPrDto | null
  /**
   * La session de découpage de la carte (#184) — la conversation `split` non archivée la
   * plus récente qui la découpe —, ou `null` tant qu'aucune n'a été lancée.
   */
  refinement: CardRefinementDto | null
  /** `null` : venue de l'extérieur et pas encore acceptée. Elle ne lance pas de session. */
  acceptedAt: number | null
  /** « À préciser » depuis cette date, ou `null`. Ne se pose qu'en « à faire ». */
  toClarifySince: number | null
  /** Épinglée : en tête des listes, avant le rang dans la colonne. */
  pinned: boolean
  createdBy: string
  createdByName: string
  createdAt: number
  updatedAt: number
  /**
   * Depuis quand la carte est dans sa colonne, d'après `card_moves` ; sa création
   * quand elle n'a jamais bougé. C'est ce qui dit « terminée cette semaine » —
   * `updatedAt`, qu'une retouche de titre réécrit, ne le dit pas.
   *
   * Une carte fermée avant `card_moves` (migration 0037, 2026-10-15) n'a pas de
   * mouvement et date donc de sa création. C'est une borne basse, qui ne se trompe que
   * par omission : on ne ferme pas une carte avant qu'elle existe, donc aucune ne passe
   * pour récente à tort. On n'invente pas pour autant de mouvements à rebours — la
   * table ne garde que des faits datés.
   */
  columnSince: number
  conversations: CardConversationDto[]
  /** Les notes ne voyagent pas avec la liste : le board n'en affiche que le compte. */
  attachmentCount: number
  noteCount: number
  /** Cartes que la description de celle-ci mentionne. */
  references: CardLinkDto[]
  /** Cartes dont la description mentionne celle-ci. */
  referencedBy: CardLinkDto[]
  /** Cartes que celle-ci empêche d'avancer, par un lien posé à la main. */
  blocks: CardLinkDto[]
  /** Cartes qui empêchent celle-ci d'avancer. */
  blockedBy: CardLinkDto[]
  /** Cartes liées à celle-ci, dans un sens ou dans l'autre : un lien informatif. */
  related: CardLinkDto[]
  /** L'originale dont celle-ci est un doublon. */
  duplicateOf: CardLinkDto | null
  /** Les cartes qui se déclarent doublons de celle-ci. */
  duplicates: CardLinkDto[]
  /** L'issue dont la carte vient, quand elle a été absorbée d'un outil externe (#84). */
  issue: CardIssueDto | null
}

/**
 * Le `#` doit ouvrir un mot, comme le `@` des fichiers : sans cette contrainte, une
 * couleur hexadécimale ou une ancre d'URL passerait pour une référence.
 */
const CARD_REFERENCE = /(?:^|[^\w#])#(\d+)\b/g

/**
 * Numéros de cartes cités dans un texte, dédupliqués et dans l'ordre d'apparition.
 *
 * Partagé par le serveur, qui en tire les backlinks à l'enregistrement, et par le web,
 * qui en tire les puces cliquables. Deux analyseurs finiraient par diverger, et une
 * référence rendue d'un côté sans exister de l'autre est pire que pas de référence.
 */
export function parseCardReferences(text: string): number[] {
  const found: number[] = []
  for (const number of cardMentions(text)) {
    if (!found.includes(number)) found.push(number)
  }
  return found
}

/**
 * Chaque citation `#12` d'un texte, dans l'ordre et **sans** dédoublonner.
 *
 * Pour qui compte combien de fois une carte revient — la vue *Projet* en tire la carte
 * qu'une session semble traiter. Le même analyseur que `parseCardReferences`, pour la
 * même raison : deux analyseurs finiraient par diverger.
 */
export function cardMentions(text: string): number[] {
  return cardReferenceRanges(text).map((range) => range.number)
}

/**
 * Chaque `#n` d'un texte, avec sa place : début du `#` et fin du numéro. Sert au rendu,
 * qui remplace la référence par un lien sans toucher au caractère qui la précède. Les
 * deux fonctions au-dessus en dérivent : un seul analyseur.
 */
export function cardReferenceRanges(text: string): { start: number; end: number; number: number }[] {
  const ranges: { start: number; end: number; number: number }[] = []
  for (const match of text.matchAll(CARD_REFERENCE)) {
    const number = Number(match[1])
    if (!Number.isSafeInteger(number) || number <= 0) continue
    const end = match.index + match[0].length
    ranges.push({ start: end - (match[1] ?? '').length - 1, end, number })
  }
  return ranges
}

/**
 * La section où un agent complète la description de sa carte (#66).
 *
 * Un agent ajoute et ne réécrit pas : ce qui précède est la consigne d'une personne, et
 * un compte rendu de session l'effacerait. Une section à part, en fin de texte, garde
 * les deux lisibles d'un coup d'œil ; chaque ajout y est daté et signé, et doublé d'une
 * note sur la carte, qui en est l'historique.
 */
export const CARD_PRECISIONS_HEADING = '## Précisions'

/** Ouverture ou fermeture d'un bloc de code clôturé. */
const CODE_FENCE = /^\s*(?:```|~~~)/

/** Un titre de premier ou de second niveau, qui ferme la section en cours. */
const SECTION_BREAK = /^#{1,2}\s/

/**
 * Ajoute un bloc en fin de section, en la créant à la fin du texte si elle n'existe pas.
 *
 * La section court jusqu'au titre suivant de même niveau ou plus haut : si une personne
 * a écrit sous elle, l'ajout reste dans la section et ne se mêle pas à son texte.
 */
export function appendToSection(text: string, heading: string, block: string): string {
  const lines = text.split('\n')
  let start = -1
  let end = lines.length
  let inCode = false
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (CODE_FENCE.test(line)) {
      inCode = !inCode
      continue
    }
    if (inCode) continue
    if (start === -1) {
      if (line.trim() === heading) start = i
    } else if (SECTION_BREAK.test(line)) {
      end = i
      break
    }
  }

  if (start === -1) {
    const head = text.trimEnd()
    return `${head}${head ? '\n\n' : ''}${heading}\n\n${block}`
  }
  const before = lines.slice(0, start).join('\n')
  const section = lines.slice(start, end).join('\n').trimEnd()
  const after = lines.slice(end).join('\n')
  return `${start > 0 ? `${before}\n` : ''}${section}\n\n${block}${after ? `\n\n${after}` : ''}`
}

/**
 * Ajoute une précision datée et signée à la section `CARD_PRECISIONS_HEADING`.
 *
 * `day` est écrit tel quel (`2026-10-24`) : la description se lit hors de l'interface,
 * dans un dépôt ou par un agent, et une date relative y vieillirait mal.
 */
export function appendCardPrecision(text: string, entry: { day: string; author: string; body: string }): string {
  return appendToSection(text, CARD_PRECISIONS_HEADING, `**${entry.day} · ${entry.author}**\n\n${entry.body.trim()}`)
}

/**
 * Nom de branche proposé pour la première session d'une carte.
 *
 * Le numéro passe devant pour que la branche se relie à sa carte au premier coup d'œil
 * dans `git branch`, où le titre seul ne dit pas d'où il vient.
 */
export function cardBranchName(number: number, title: string): string {
  return branchName('feat', number, title)
}

/**
 * Nom de la branche d'une carte parente (#68) : celle où ses enfants se fusionnent, et
 * qui part vers la branche par défaut quand elles sont toutes terminées. Un préfixe à
 * part, pour qu'elle ne se confonde pas dans `git branch` avec la branche d'une session.
 */
export function parentBranchName(number: number, title: string): string {
  return branchName('parent', number, title)
}

/**
 * Le numéro de carte que porte un nom de branche fait par `cardBranchName` ou
 * `parentBranchName` : `feat/153-titre` → 153. Une déduction, que le serveur ne retient
 * que si le projet a une carte de ce numéro (#168).
 */
export function cardNumberOfBranch(name: string): number | null {
  const match = /\/(\d+)(?:-|$)/.exec(name)
  return match ? Number(match[1]) : null
}

function branchName(prefix: string, number: number, title: string): string {
  const slug = title
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '')
  return slug.length > 0 ? `${prefix}/${number}-${slug}` : `${prefix}/${number}`
}

/**
 * Une carte telle que la palette l'affiche, tous projets confondus.
 *
 * Distincte de `CardDto` : la palette n'a besoin que de quoi écrire une ligne et y
 * mener. Les sessions, les notes et les backlinks d'une carte pèsent quatre requêtes
 * chacun, et personne ne les lit dans une liste de résultats.
 */
export interface CardSearchEntryDto {
  id: string
  projectId: string
  number: number
  title: string
  column: CardColumn
  updatedAt: number
}

export interface CardSearchDto {
  cards: CardSearchEntryDto[]
}
