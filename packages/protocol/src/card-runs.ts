import { z } from 'zod'
import { agentConfigSchema } from './agent-config.js'
import type { ConversationStatus } from './api.js'
import type { AgentKind } from './events.js'

/**
 * Lancer un jalon (#72) : les enfants d'une carte parente partent en sessions
 * parallèles, dans l'ordre que dictent leurs liens « bloque ». C'est le serveur qui
 * pilote, pas une session : l'ordre est du code, il ne coûte aucun jeton.
 */

/** Sessions d'un jalon qui travaillent en même temps, par défaut. */
export const DEFAULT_CARD_RUN_CONCURRENCY = 3

/**
 * Plafond de la concurrence. Les limites de `start_session` (6 lancements par heure,
 * deux niveaux) ne s'appliquent pas au serveur : c'est cette borne qui les remplace.
 */
export const MAX_CARD_RUN_CONCURRENCY = 6

/** Au-delà, l'aperçu avertit que le quota fond d'autant plus vite. */
export const CARD_RUN_QUOTA_WARNING = 3

/**
 * `running` : le serveur lance ce qui est prêt ; `paused` : plus aucun lancement, les
 * sessions en cours continuent ; `stopped` : arrêté par une personne, la file est
 * abandonnée ; `finished` : toutes les cartes sont closes.
 */
export const cardRunStateSchema = z.enum(['running', 'paused', 'stopped', 'finished'])
export type CardRunState = z.infer<typeof cardRunStateSchema>

/**
 * `auto` : le serveur lance les cartes prêtes dans la limite de la concurrence ;
 * `manual` : il ne lance rien, une personne lance les cartes une à une. Dans les deux,
 * il adopte les sessions ouvertes ailleurs, suit les blocages et termine le pilotage,
 * et les cartes livrent dans la branche du jalon.
 */
export const cardRunModeSchema = z.enum(['manual', 'auto'])
export type CardRunMode = z.infer<typeof cardRunModeSchema>

/** Un pilotage qui tourne encore, en marche ou en pause : un seul par parente. */
export const CARD_RUN_ACTIVE_STATES: readonly CardRunState[] = ['running', 'paused']

/**
 * Où en est une carte d'un jalon lancé, telle que le serveur la déduit à chaque tour.
 *
 * - `waiting` : un de ses bloqueurs n'est pas terminé ;
 * - `queued` : prête, elle attend une place (ou la reprise d'un jalon en pause) ;
 * - `launching` : sa session est en cours de création ;
 * - `working` : sa session travaille ;
 * - `reviewing` : sa PR est dans la boucle de revue ;
 * - `merging` : au vert, Solera la fusionne dans la branche du jalon ;
 * - `blocked` : elle attend une personne (voir `CardRunBlockReason`) ; seules les
 *   cartes qui en dépendent l'attendent, et elle libère sa place ;
 * - `done`, `abandoned` : close ;
 * - `failed` : sa session n'a pas pu être lancée.
 */
export const cardRunCardStatusSchema = z.enum([
  'waiting',
  'queued',
  'launching',
  'working',
  'reviewing',
  'merging',
  'blocked',
  'done',
  'abandoned',
  'failed',
])
export type CardRunCardStatus = z.infer<typeof cardRunCardStatusSchema>

/** Ce qui occupe une place du jalon. */
export const CARD_RUN_BUSY_STATUSES: readonly CardRunCardStatus[] = ['launching', 'working', 'reviewing', 'merging']

/**
 * Pourquoi une carte attend une personne.
 *
 * `to_clarify` : « à préciser », la session attend des réponses ; `awaiting_input` : une
 * permission ou une question du CLI ; `error`, `interrupted` : la session s'est arrêtée ;
 * `idle` : au repos sans PR signalée ; `escalated` : la revue a atteint son plafond ;
 * `merge_failed` : la fusion dans la branche du jalon a échoué ; `review_closed` : la
 * revue est close sans fusion.
 */
export const cardRunBlockReasonSchema = z.enum([
  'to_clarify',
  'awaiting_input',
  'error',
  'interrupted',
  'idle',
  'escalated',
  'merge_failed',
  'review_closed',
])
export type CardRunBlockReason = z.infer<typeof cardRunBlockReasonSchema>

/**
 * Ce que l'aperçu dit d'une enfant avant le lancement.
 *
 * `ready` part tout de suite (dans la limite de la concurrence) ; `waiting` attend ses
 * bloqueurs ; `running` a déjà une session au travail, suivie sans être relancée ;
 * `excluded` ne partira pas (`excludedReason`).
 */
export const cardRunPlanStatusSchema = z.enum(['ready', 'waiting', 'running', 'excluded'])
export type CardRunPlanStatus = z.infer<typeof cardRunPlanStatusSchema>

/**
 * `not_accepted` : une carte venue de l'extérieur que personne n'a acceptée ;
 * `closed` : déjà terminée ou abandonnée. Une enfant qui a ses propres sous-cartes n'est
 * pas écartée : sa session les traite.
 */
export const cardRunExcludedReasonSchema = z.enum(['not_accepted', 'closed'])
export type CardRunExcludedReason = z.infer<typeof cardRunExcludedReasonSchema>

export interface CardRunBlockerDto {
  number: number
  title: string
  /** Hors du jalon : elle bloque quand même, et il faudra qu'elle se termine ailleurs. */
  outside: boolean
  abandoned: boolean
}

export interface CardRunPlanCardDto {
  cardId: string
  number: number
  title: string
  /** L'étage du graphe : 0 sans bloqueur dans le jalon, puis un de plus que le plus haut. */
  layer: number
  status: CardRunPlanStatus
  excludedReason: CardRunExcludedReason | null
  /** Les bloqueurs pas encore terminés. */
  blockedBy: CardRunBlockerDto[]
}

export interface CardRunPlanDto {
  cardId: string
  cards: CardRunPlanCardDto[]
  /** Les cartes prises dans un cycle de blocages : le lancement est refusé tant qu'il y en a. */
  cycle: number[]
  /** La branche où les cartes se fusionnent, créée au premier lancement. */
  branch: string
}

export interface CardRunCardDto {
  cardId: string
  number: number
  title: string
  layer: number
  status: CardRunCardStatus
  blockReason: CardRunBlockReason | null
  blockedBy: CardRunBlockerDto[]
  conversationId: string | null
  conversationTitle: string | null
  conversationStatus: ConversationStatus | null
  worktreeName: string | null
  /** Le CLI et la configuration propres à cette carte, ou null pour ceux du jalon. */
  agent: AgentKind | null
  model: string | null
  error: string | null
}

export interface CardRunDto {
  id: string
  cardId: string
  /** Le numéro et le titre de la parente : le bandeau et la frise la nomment (#116). */
  cardNumber: number
  cardTitle: string
  state: CardRunState
  mode: CardRunMode
  concurrency: number
  /** Ses sessions confinées ou non (#146) ; null : le réglage du projet. */
  confined: boolean | null
  agent: AgentKind
  model: string
  branch: string
  /** Les places occupées en ce moment. */
  busy: number
  cards: CardRunCardDto[]
  createdAt: number
  endedAt: number | null
}

/**
 * Les jalons lancés de tous les projets visibles et non archivés, par projet (#240) :
 * les Jalons et l'Aperçu du portefeuille les lisent d'une requête. Un projet sans jalon
 * lancé n'y figure pas.
 */
export interface PortfolioCardRunsDto {
  projects: Record<string, CardRunDto[]>
}

export const startCardRunBodySchema = z.object({
  mode: cardRunModeSchema.default('auto'),
  concurrency: z.number().int().min(1).max(MAX_CARD_RUN_CONCURRENCY).default(DEFAULT_CARD_RUN_CONCURRENCY),
  /**
   * La configuration du jalon, CLI compris (`config.agent`) ; absente, celle qu'une
   * session neuve aurait dans ce projet.
   */
  config: agentConfigSchema.optional(),
  /** Les configurations propres à certaines cartes, par identifiant. */
  cards: z.record(z.string().uuid(), agentConfigSchema).default({}),
  /** Ses sessions confinées ou non (#146) ; null : le réglage du projet. */
  confined: z.boolean().nullable().default(null),
})
export type StartCardRunBody = z.infer<typeof startCardRunBodySchema>

export const updateCardRunBodySchema = z.object({
  state: z.enum(['running', 'paused', 'stopped']).optional(),
  concurrency: z.number().int().min(1).max(MAX_CARD_RUN_CONCURRENCY).optional(),
  /** À la main, plus de lancements, les sessions continuent ; en autonome, ils reprennent. */
  mode: cardRunModeSchema.optional(),
  /** Pour les prochains lancements ; null : le réglage du projet ; omis : inchangé. */
  confined: z.boolean().nullable().optional(),
})
export type UpdateCardRunBody = z.infer<typeof updateCardRunBodySchema>

/**
 * Lancer une carte d'un jalon à la main. Sans pilotage vivant, un pilotage à la main
 * s'ouvre, confiné selon `confined` (null : le réglage du projet) ; un pilotage déjà
 * vivant garde le sien.
 */
export const launchCardRunCardBodySchema = z.object({
  confined: z.boolean().nullable().default(null),
})
export type LaunchCardRunCardBody = z.infer<typeof launchCardRunCardBodySchema>
