import type { CardConversationDto, CardDto, ConversationStatus } from '@solera/protocol'
import type { StatusOf } from './card-state'

/*
 * Les sessions d'une carte (#199, #343), lues sans React.
 */

/** Les sessions de la carte qui comptent : les archivées n'y sont pas, la plus récente vient d'abord. */
export function sheetSessions(card: Pick<CardDto, 'conversations'>): CardConversationDto[] {
  return card.conversations.filter((entry) => entry.archivedAt === null).sort((a, b) => b.createdAt - a.createdAt)
}

/** Ce qui réclame le plus d'abord : t'attend, puis en erreur, puis tourne. */
const ACTIVITY: Partial<Record<ConversationStatus, number>> = { awaiting_input: 0, error: 1, running: 2 }

/**
 * La session qu'« Ouvrir la session » ouvre : la plus active, sinon la plus récente.
 * `sessions` est dans l'ordre de `sheetSessions`, la plus récente d'abord. Une session
 * qui découpe la carte n'en est jamais la principale (#474).
 */
export function leadSession(sessions: CardConversationDto[], statusOf: StatusOf): CardConversationDto | undefined {
  const work = sessions.filter((entry) => !entry.split)
  let lead: CardConversationDto | undefined
  let rank = Number.POSITIVE_INFINITY
  for (const entry of work) {
    const own = ACTIVITY[statusOf(entry)] ?? Number.POSITIVE_INFINITY
    if (own < rank) {
      lead = entry
      rank = own
    }
  }
  return lead ?? work[0]
}
