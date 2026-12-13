import type { CardBranchPrDto, CardDto, CardRunDto } from '@solera/protocol'
import { isOpen, loadedStatus, type StatusOf } from './card-state'
import type { MessageKey, MessageParams } from './i18n'
import { requestSummary, type SessionRequest } from './session-request-summary'
import { pluralOf } from './i18n'

/*
 * Le modèle des jalons (#188, spec jalons MAT-1..12) : où en est chaque jalon d'un projet
 * entre l'idée et la livraison, pourquoi, et ce qu'il attend. Pur, sans React ni réseau :
 * `useMilestones` (`lib/milestones`) lui passe les cartes, les pilotages actifs, les
 * demandes ouvertes et les statuts vivants.
 *
 * Rien ne stocke la maturité : elle se déduit, à chaque lecture, de ce qui existe.
 */

/** Les étapes, dans l'ordre du parcours (MAT-1). `split` se lit « À régler ». */
export const MATURITIES = ['idea', 'refine', 'split', 'ready', 'launched', 'delivered'] as const
export type Maturity = (typeof MATURITIES)[number]

/** Une carte mère de premier niveau : sans parente, avec des enfants. Le drapeau « jalon » est retiré (#449). */
export function isMilestone(card: Pick<CardDto, 'parent' | 'children'>): boolean {
  return card.parent === null && card.children.length > 0
}

/**
 * Les cartes prises dans une boucle de blocages internes au jeu (MAT-4) : celles qui en
 * dépendent sans y être n'en font pas partie, ni un bloqueur hors du jeu.
 */
export function cycleOf<T extends Pick<CardDto, 'id' | 'blockedBy'>>(cards: readonly T[]): T[] {
  const byId = new Map(cards.map((card) => [card.id, card]))
  const state = new Map<string, 'visiting' | 'done'>()
  const inCycle = new Set<string>()
  const stack: string[] = []
  const visit = (card: T) => {
    state.set(card.id, 'visiting')
    stack.push(card.id)
    for (const blocker of card.blockedBy) {
      const next = byId.get(blocker.id)
      if (!next) continue
      const seen = state.get(next.id)
      if (seen === 'visiting') for (const id of stack.slice(stack.indexOf(next.id))) inCycle.add(id)
      else if (!seen) visit(next)
    }
    stack.pop()
    state.set(card.id, 'done')
  }
  for (const card of cards) if (!state.has(card.id)) visit(card)
  return cards.filter((card) => inCycle.has(card.id))
}

/** Une enfant qu'une session attend, et la demande qu'elle pose quand on la connaît. */
export interface AwaitingCard {
  card: CardDto
  conversationId: string
  request: SessionRequest | null
}

/** Un jalon lu par le modèle (MAT-5), idée comprise. */
export interface MilestoneEntry {
  card: CardDto
  /** Ses enfants directes. */
  children: CardDto[]
  /** Les enfants faites. */
  done: number
  maturity: Maturity
  /** Le pilotage en marche ou en pause, `null` sinon. */
  run: CardRunDto | null
  launchedAt: number | null
  paused: boolean
  /**
   * La PR du jalon vers la branche par défaut, pas encore fusionnée : ouverte, ou fermée
   * sur la forge (`closedAt`), et alors à rouvrir plutôt qu'à fusionner.
   */
  pr: CardBranchPrDto | null
  /** Les questions ouvertes de la session d'affinage. */
  questions: { conversationId: string; requestId: string; items: { id: string; text: string }[] } | null
  /** Le brouillon de découpage qui attend sa validation. */
  draft: { conversationId: string; requestId: string; count: number } | null
  /**
   * La session d'affinage, au statut vivant : `working` elle travaille, `waiting` elle
   * attend une réponse (une question qu'on sait lire est dans `questions`), `null` au repos
   * ou absente.
   */
  refining: 'working' | 'waiting' | null
  toClarify: CardDto[]
  notAccepted: CardDto[]
  cycle: CardDto[]
  /** Ouvertes, sans bloqueur ouvert : elles peuvent partir tout de suite. */
  startable: CardDto[]
  /** Créées après le début du pilotage : le périmètre qui grossit. */
  addedSinceLaunch: CardDto[]
  /** Les enfants qu'une session attend : le repère ambre (MAT-11). */
  awaiting: AwaitingCard[]
}

export interface MilestonesInput {
  cards: readonly CardDto[]
  /** Les pilotages actifs du projet (`useActiveMilestones`). */
  runs: readonly CardRunDto[]
  /** Les demandes ouvertes, par conversation (`useSessionRequests`). */
  requests: ReadonlyMap<string, SessionRequest>
  statusOf?: StatusOf
}

const byNumber = (a: CardDto, b: CardDto) => a.number - b.number

/**
 * Tous les jalons et idées d'un projet, analysés : les datés d'abord, du plus proche au
 * plus lointain, puis par numéro. Un jalon abandonné n'en est plus un — ses enfants
 * abandonnées en font une parente abandonnée, pas un jalon livré.
 */
export function horizonOf({ cards, runs, requests, statusOf = loadedStatus }: MilestonesInput): MilestoneEntry[] {
  const children = new Map<string, CardDto[]>()
  for (const card of cards) {
    if (card.parent === null) continue
    const bucket = children.get(card.parent.id)
    if (bucket) bucket.push(card)
    else children.set(card.parent.id, [card])
  }
  const active = new Map(
    runs.filter((run) => run.state === 'running' || run.state === 'paused').map((run) => [run.cardId, run]),
  )
  return cards
    // Une idée close n'attend plus rien ; un jalon clos par ses enfants, lui, est livré.
    .filter((card) => isMilestone(card) && card.column !== 'abandoned' && (isOpen(card) || card.children.length > 0))
    .sort((a, b) => (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity) || byNumber(a, b))
    .map((card) =>
      analyseMilestone(card, (children.get(card.id) ?? []).sort(byNumber), active.get(card.id) ?? null, requests, statusOf),
    )
}

/** La règle de maturité (MAT-2), dans son ordre : la première qui s'applique l'emporte. */
export function analyseMilestone(
  card: CardDto,
  children: CardDto[],
  run: CardRunDto | null,
  requests: ReadonlyMap<string, SessionRequest>,
  statusOf: StatusOf = loadedStatus,
): MilestoneEntry {
  const open = children.filter(isOpen)
  const refinement = card.refinement
  const request = refinement ? requests.get(refinement.conversationId) : undefined
  const questions =
    refinement && request?.kind === 'question' && request.event.questions.length > 0
      ? {
          conversationId: refinement.conversationId,
          requestId: request.requestId,
          items: request.event.questions.map((question) => ({ id: question.id, text: question.question })),
        }
      : null
  const draft =
    refinement?.draft ? { conversationId: refinement.conversationId, requestId: refinement.draft.requestId, count: refinement.draft.count } : null
  const refinementStatus = refinement ? statusOf({ id: refinement.conversationId, status: refinement.status }) : null
  const refining = refinementStatus === 'running' ? 'working' : refinementStatus === 'awaiting_input' ? 'waiting' : null

  const pr = card.branchPr && card.branchPr.mergedAt === null ? card.branchPr : null
  const toClarify = open.filter((entry) => entry.toClarifySince !== null)
  const notAccepted = open.filter((entry) => entry.acceptedAt === null)
  const cycle = cycleOf(open)
  const startable = open.filter((entry) => !entry.blockedBy.some(isOpen))
  const launchedAt = run?.createdAt ?? null
  const addedSinceLaunch = launchedAt === null ? [] : children.filter((entry) => entry.createdAt > launchedAt)
  const awaiting = open.flatMap((child): AwaitingCard[] => {
    // Le même prédicat qu'`awaitsMe`, dont on garde ici la session.
    const session = child.conversations.find((conversation) => !conversation.archivedAt && statusOf(conversation) === 'awaiting_input')
    return session ? [{ card: child, conversationId: session.id, request: requests.get(session.id) ?? null }] : []
  })

  const asking = questions !== null || draft !== null
  let maturity: Maturity
  if (run || pr) maturity = 'launched'
  else if (children.length === 0) maturity = asking || refining !== null ? 'refine' : 'idea'
  else if (open.length === 0) maturity = 'delivered'
  else if (asking) maturity = 'refine'
  else if (toClarify.length || notAccepted.length || cycle.length || startable.length === 0) maturity = 'split'
  else maturity = 'ready'

  return {
    card,
    children,
    done: children.filter((entry) => entry.column === 'done').length,
    maturity,
    run,
    launchedAt,
    paused: run?.state === 'paused',
    pr,
    questions,
    draft,
    refining,
    toClarify,
    notAccepted,
    cycle,
    startable,
    addedSinceLaunch,
    awaiting,
  }
}

/* ------------------------------------------------------------------ prochaine action */

/**
 * Ce que l'étape appelle (MAT-6), en données : `nextActionText` en fait des phrases.
 * `refining` (l'affinage travaille, rien n'attend encore) et `openRefine` (il attend,
 * mais pas une question qu'on sache lire ici : une permission) ne sont pas dans le
 * prototype, qui n'avait pas de session vivante sans question.
 */
export type NextAction =
  | { kind: 'refine' }
  | { kind: 'validateDraft'; count: number }
  | { kind: 'answer'; count: number }
  | { kind: 'refining' }
  | { kind: 'openRefine' }
  | { kind: 'settle'; toClarify: number[]; notAccepted: number[]; cycle: number[] }
  | { kind: 'undoCycle'; cycle: number[] }
  | { kind: 'reviewDeps' }
  | { kind: 'launch'; count: number }
  | { kind: 'merge'; pr: CardBranchPrDto }
  | { kind: 'prClosed'; pr: CardBranchPrDto }
  | { kind: 'answerBlock'; card: number; request: SessionRequest | null }
  | { kind: 'follow'; done: number; total: number; added: number; paused: boolean }
  | { kind: 'review'; count: number }

/**
 * L'étage d'une carte dans le jeu (VAG-3) : 0 sans bloqueur dedans, sinon un de plus que
 * le plus haut de ses bloqueurs. Un cycle est coupé là où le parcours le referme, pour
 * que chaque carte ait sa colonne : son arête qui remonte le montre.
 */
export function layersOf<T extends Pick<CardDto, 'id' | 'blockedBy'>>(cards: readonly T[]): Map<string, number> {
  const byId = new Map(cards.map((card) => [card.id, card]))
  const layers = new Map<string, number>()
  const visiting = new Set<string>()
  const visit = (card: T): number => {
    const known = layers.get(card.id)
    if (known !== undefined) return known
    if (visiting.has(card.id)) return 0
    visiting.add(card.id)
    const blockers = card.blockedBy.flatMap((blocker) => byId.get(blocker.id) ?? [])
    const layer = blockers.length === 0 ? 0 : 1 + Math.max(...blockers.map(visit))
    visiting.delete(card.id)
    layers.set(card.id, layer)
    return layer
  }
  for (const card of cards) visit(card)
  // Coupé, un cycle peut laisser un étage vide (la carte qui le referme compte 0 pour
  // celle qui l'attend) : les étages se resserrent, dans le même ordre.
  const rank = new Map([...new Set(layers.values())].sort((a, b) => a - b).map((layer, index) => [layer, index]))
  return new Map([...layers].map(([id, layer]) => [id, rank.get(layer)!]))
}

/**
 * Les vagues d'un jalon (VAG-3, VAG-4) : une liste par étage, de gauche à droite, sans
 * les abandonnées ; dans une vague, ce qui reste à faire en haut, puis par numéro.
 */
export function wavesOf(cards: readonly CardDto[]): CardDto[][] {
  const shown = cards.filter((card) => card.column !== 'abandoned')
  const layers = layersOf(shown)
  const waves: CardDto[][] = []
  for (const card of shown) (waves[layers.get(card.id)!] ??= []).push(card)
  return waves.map((wave) => wave.sort((a, b) => Number(isOpen(b)) - Number(isOpen(a)) || byNumber(a, b)))
}

/** Où en est une vague (VAG-5) : terminée, ou ses ouvertes et en combien de passes. */
export function waveProgress(
  wave: readonly CardDto[],
  concurrency: number,
): { kind: 'finished' } | { kind: 'open'; open: number; passes: number } {
  const open = wave.filter(isOpen).length
  return open === 0 ? { kind: 'finished' } : { kind: 'open', open, passes: Math.ceil(open / Math.max(1, concurrency)) }
}

/* ------------------------------------------------------------------ en mots */

type Translate = (key: MessageKey, params?: MessageParams) => string

const listed = (cards: readonly number[]) => cards.map((number) => `#${number}`).join(', ')

/** La prochaine action en un libellé de bouton et une ligne de détail. */
export function nextActionText(action: NextAction, t: Translate): { label: string; detail: string } {
  const label = t(`milestones.next.${action.kind}.label`)
  switch (action.kind) {
    case 'refine':
    case 'refining':
    case 'openRefine':
    case 'reviewDeps':
      return { label, detail: t(`milestones.next.${action.kind}.detail`) }
    case 'validateDraft':
    case 'answer':
    case 'launch':
    case 'review':
      return { label, detail: t(`milestones.next.${action.kind}.detail.${pluralOf(action.count)}`, { count: action.count }) }
    case 'settle': {
      const parts = [
        action.toClarify.length ? t(`milestones.next.settle.toClarify.${pluralOf(action.toClarify.length)}`, { count: action.toClarify.length }) : null,
        action.notAccepted.length ? t('milestones.next.settle.notAccepted', { count: action.notAccepted.length }) : null,
        action.cycle.length ? t('milestones.next.settle.cycle', { cards: listed(action.cycle) }) : null,
      ]
      return { label, detail: parts.filter(Boolean).join(' · ') }
    }
    case 'undoCycle':
      return { label, detail: t('milestones.next.settle.cycle', { cards: listed(action.cycle) }) }
    case 'merge':
    case 'prClosed':
      return { label, detail: t(`milestones.next.${action.kind}.detail`, { number: action.pr.number }) }
    case 'answerBlock':
      return {
        label,
        detail: action.request
          ? t('milestones.next.answerBlock.detail', { question: requestSummary(action.request, t) })
          : t('milestones.next.answerBlock.unknown', { number: action.card }),
      }
    case 'follow': {
      const parts = [t('milestones.next.follow.detail', { done: action.done, total: action.total })]
      if (action.added) parts.push(t('milestones.next.follow.added', { count: action.added }))
      if (action.paused) parts.push(t('milestones.next.follow.paused'))
      return { label, detail: parts.join(' · ') }
    }
  }
}
