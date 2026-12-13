import type { CardColumn } from '@solera/protocol'
import type { CardState } from '../../lib/card-state'
import { translate, type MessageKey } from '../../lib/i18n'

const LABELS: Record<CardColumn, MessageKey> = {
  todo: 'board.column.todo',
  in_progress: 'board.column.inProgress',
  review: 'board.column.review',
  done: 'board.column.done',
  abandoned: 'board.column.abandoned',
}

/**
 * Recalculé à l'appel plutôt que figé au chargement du module : une constante
 * composée une fois resterait dans la langue de départ après un changement.
 */
export function columnLabel(column: CardColumn): string {
  return translate(LABELS[column])
}

/** Le point d'un état de carte. À faire et abandonnée, tous deux neutres, ne se confondent pas. */
export const CARD_DOT: Record<CardState, string> = {
  todo: 'bg-ink-faint',
  blocked: 'bg-caution',
  running: 'bg-accent',
  review: 'bg-positive',
  done: 'bg-positive',
  abandoned: 'bg-line-strong',
}

/** L'état d'une colonne, sans le blocage, que seuls les liens disent (`cardState`). */
const COLUMN_STATE: Record<CardColumn, CardState> = {
  todo: 'todo',
  in_progress: 'running',
  review: 'review',
  done: 'done',
  abandoned: 'abandoned',
}

export function columnDot(column: CardColumn): string {
  return CARD_DOT[COLUMN_STATE[column]]
}
