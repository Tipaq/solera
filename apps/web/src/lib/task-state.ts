import type { MessageKey } from './i18n'

/**
 * L'état d'une carte dans l'arbre des cartes (#352) : celui d'une feuille vient de sa
 * colonne et de ses sessions, celui d'une mère de ses descendantes.
 */
export type TaskState = 'todo' | 'clarify' | 'in_progress' | 'review' | 'done'

/** Ce que montrent la barre d'avancement et ses voisins, pour une carte ou un projet. */
export interface TaskProgress {
  state: TaskState
  /** Feuilles terminées sur feuilles, ou sous-cartes terminées sur sous-cartes. */
  done: number
  total: number
  byState: Record<TaskState, number>
  /** Une carte sans sous-carte : sa barre est d'un seul tenant. */
  leaf: boolean
}

/** Le segment d'un état dans la barre d'avancement, et son point devant un compte. */
export const STATE_BAR: Record<TaskState, string> = {
  done: 'bg-positive', review: 'bg-accent/50', in_progress: 'bg-accent', clarify: 'bg-caution', todo: 'bg-line-strong',
}

/** L'encre du mot d'un état. */
export const STATE_TEXT: Record<TaskState, string> = {
  done: 'text-positive', review: 'text-accent', in_progress: 'text-accent', clarify: 'text-caution', todo: 'text-ink-faint',
}

export const STATE_LABEL: Record<TaskState, MessageKey> = {
  todo: 'cards.state.todo',
  clarify: 'cards.state.clarify',
  in_progress: 'cards.state.inProgress',
  review: 'cards.state.review',
  done: 'cards.state.done',
}
