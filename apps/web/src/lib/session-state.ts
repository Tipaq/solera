import type { ConversationStatus } from '@solera/protocol'

/*
 * L'état d'une session, un seul vocabulaire pour toutes les vues (#342, #288). Chaque vue
 * en prend la part qui la concerne : la colonne ajoute le non-lu (`threadState`),
 * `/sessions` et l'Activité ajoutent « à relire » d'après la carte, et tout ce qui n'est
 * ni vivant ni à relire est au repos. Le mot, le point et le ton de chaque état sont dans
 * `components/sessions/SessionState.tsx`, et nulle part ailleurs.
 */

/** Ce que dit le statut vivant d'une session : en panne, elle t'attend, elle travaille. */
export type LiveState = 'broken' | 'awaiting' | 'working'

export type SessionState = LiveState | 'unread' | 'review' | 'done'

/**
 * L'état vivant, ou `null` au repos.
 *
 * Une interruption est une panne : le bouton *Arrêter* ne pose pas ce statut — il rend
 * le fil au repos —, seuls le posent un daemon qui redémarre en plein tour et un tir
 * planifié abattu parce qu'il débordait. L'agent a été coupé sans qu'on le lui demande, et
 * son travail est à reprendre. Elle garde son mot, « interrompue », là où une ligne écrit
 * l'état (`sessionWord`).
 *
 * `busy` : un travail de fond ouvert, en plus du statut.
 */
export function liveState(input: { status: ConversationStatus; busy?: boolean }): LiveState | null {
  if (input.status === 'error' || input.status === 'interrupted') return 'broken'
  if (input.status === 'awaiting_input') return 'awaiting'
  if (input.status === 'running' || input.busy) return 'working'
  return null
}

/** L'état d'une session d'après son seul statut : vivant, sinon au repos. */
export function statusState(status: ConversationStatus): LiveState | 'done' {
  return liveState({ status }) ?? 'done'
}
