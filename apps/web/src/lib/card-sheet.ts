import type { CardConversationDto, CardDto, CardNoteDto, ConversationStatus } from '@solera/protocol'
import type { StatusOf } from './card-state'

/*
 * La fiche d'une carte (#199, #343) : ce que les pages ouvrent par-dessus elles, sans
 * quitter la page. Ici, ce qui se décide sans React — l'adresse, les sessions de la
 * carte, la case « C'est un jalon ».
 */

/** L'état de la fiche est dans l'adresse : un lien partagé la rouvre. */
export const CARD_SHEET_PARAM = 'fiche'

/** Le numéro de la carte dont la fiche est ouverte, ou `null`. `param` lit une autre clé : un ancien `?carte=`. */
export function sheetNumber(params: URLSearchParams, param = CARD_SHEET_PARAM): number | null {
  const raw = params.get(param)
  if (!raw || !/^\d+$/.test(raw)) return null
  const number = Number(raw)
  return Number.isSafeInteger(number) && number > 0 ? number : null
}

/** Ouvre la fiche de `number`, ou la ferme avec `null`, sans toucher aux autres paramètres. */
export function withSheet(params: URLSearchParams, number: number | null): URLSearchParams {
  const next = new URLSearchParams(params)
  if (number === null) next.delete(CARD_SHEET_PARAM)
  else next.set(CARD_SHEET_PARAM, String(number))
  return next
}

/**
 * La fiche **au portefeuille**, où les cartes de plusieurs projets se côtoient : le
 * numéro n'y suffit plus, `?fiche=<projet>:<N>` dit aussi d'où sort la carte.
 */
export interface PortfolioSheet {
  projectId: string
  number: number
}

/** La carte dont la fiche est ouverte au portefeuille, ou `null`. */
export function portfolioSheet(params: URLSearchParams): PortfolioSheet | null {
  const raw = params.get(CARD_SHEET_PARAM)
  const match = raw ? /^(.+):(\d+)$/.exec(raw) : null
  if (!match) return null
  const number = Number(match[2])
  return Number.isSafeInteger(number) && number > 0 ? { projectId: match[1]!, number } : null
}

/** Ouvre au portefeuille la fiche de `sheet`, ou la ferme avec `null`, sans toucher aux autres paramètres. */
export function withPortfolioSheet(params: URLSearchParams, sheet: PortfolioSheet | null): URLSearchParams {
  const next = new URLSearchParams(params)
  if (sheet === null) next.delete(CARD_SHEET_PARAM)
  else next.set(CARD_SHEET_PARAM, `${sheet.projectId}:${sheet.number}`)
  return next
}

/** Les sessions de la carte qui comptent : les archivées n'y sont pas, la plus récente vient d'abord. */
export function sheetSessions(card: Pick<CardDto, 'conversations'>): CardConversationDto[] {
  return card.conversations.filter((entry) => entry.archivedAt === null).sort((a, b) => b.createdAt - a.createdAt)
}

/** Ce qui réclame le plus d'abord : t'attend, puis en erreur, puis tourne. */
const ACTIVITY: Partial<Record<ConversationStatus, number>> = { awaiting_input: 0, error: 1, running: 2 }

/**
 * La session qu'« Ouvrir la session » ouvre : la plus active, sinon la plus récente.
 * `sessions` est dans l'ordre de `sheetSessions`, la plus récente d'abord.
 */
export function leadSession(sessions: CardConversationDto[], statusOf: StatusOf): CardConversationDto | undefined {
  let lead: CardConversationDto | undefined
  let rank = Number.POSITIVE_INFINITY
  for (const entry of sessions) {
    const own = ACTIVITY[statusOf(entry)] ?? Number.POSITIVE_INFINITY
    if (own < rank) {
      lead = entry
      rank = own
    }
  }
  return lead ?? sessions[0]
}

/**
 * La case « C'est un jalon » (FLG-1). Le serveur tient la règle — un jalon n'a jamais de
 * parente, et une carte qui a des enfants en est un d'office — et refuse en 409 ce qui
 * la contredit ; la case ne fait que ne pas le proposer.
 */
export interface MilestoneFlagState {
  checked: boolean
  disabled: boolean
  /** Pourquoi la case est ce qu'elle est : l'infobulle le dit. */
  reason: 'children' | 'parent' | 'free'
}

export function milestoneFlag(card: Pick<CardDto, 'parent' | 'children' | 'milestone'>): MilestoneFlagState {
  if (card.children.length > 0) return { checked: true, disabled: true, reason: 'children' }
  if (card.parent !== null) return { checked: false, disabled: true, reason: 'parent' }
  return { checked: card.milestone, disabled: false, reason: 'free' }
}

/** Les notes récentes d'une carte, les plus récentes d'abord, et combien elle en a. */
export function recentNotes(notes: CardNoteDto[] | undefined, count = 3): { shown: CardNoteDto[]; total: number } {
  const all = notes ?? []
  return { shown: [...all].sort((a, b) => b.createdAt - a.createdAt).slice(0, count), total: all.length }
}
