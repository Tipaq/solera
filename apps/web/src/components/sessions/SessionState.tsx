import type { ConversationStatus } from '@solera/protocol'
import { cx, type StatusTone } from '@solera/ui'
import { useTranslate, type MessageKey } from '../../lib/i18n'
import type { SessionState } from '../../lib/session-state'

/**
 * Le mot, le point et le ton de chaque état d'une session : la seule table (#342). Toute
 * vue qui montre l'état d'une session passe par elle, en point (`SessionStateDot`), en
 * mot (`SessionStateWord`) ou en ton (`sessionTone`, pour `PanelStatusIcon`).
 *
 * Deux choix de Tim, le 2026-12-03 : « à relire » est vert, comme une carte « à vérifier »
 * (le travail est fini, il attend d'être relu) ; une session interrompue est rouge, comme
 * une erreur, mais garde son mot.
 */
const LOOK: Record<SessionState, { word: MessageKey; tone: StatusTone; dot: string; text: string }> = {
  working: { word: 'sessionState.working', tone: 'accent', dot: 'bg-accent', text: 'text-accent' },
  awaiting: { word: 'sessionState.awaiting', tone: 'caution', dot: 'bg-caution', text: 'text-caution' },
  broken: { word: 'sessionState.broken', tone: 'critical', dot: 'bg-critical', text: 'text-critical' },
  // Le non-lu n'est pas un ton d'alerte : il prend l'encre, et `PanelStatusIcon` le tait.
  unread: { word: 'sessionState.unread', tone: 'neutral', dot: 'bg-ink', text: 'text-ink' },
  review: { word: 'sessionState.review', tone: 'positive', dot: 'bg-positive', text: 'text-positive' },
  done: { word: 'sessionState.done', tone: 'neutral', dot: 'bg-line-strong', text: 'text-ink-faint' },
}

/** Le mot d'un état ; `status` le précise pour une session interrompue. */
export function sessionWord(state: SessionState, status?: ConversationStatus | null): MessageKey {
  return status === 'interrupted' ? 'sessionState.interrupted' : LOOK[state].word
}

/** Le ton d'un état, pour le point d'un `PanelStatusIcon` ; rien au repos. */
export function sessionTone(state: SessionState): StatusTone | undefined {
  return state === 'done' || state === 'unread' ? undefined : LOOK[state].tone
}

/** Vrai pour l'état qui bat : seul ce qui travaille vraiment clignote. */
export function sessionPulses(state: SessionState): boolean {
  return state === 'working'
}

/**
 * L'état en un point. Nommé par défaut pour un lecteur d'écran ; `labelled` à faux quand
 * la ligne dit déjà l'état autrement, pour qu'il ne l'entende pas deux fois.
 */
export function SessionStateDot({
  state,
  status,
  labelled = true,
  size = 'sm',
  still = false,
  className,
}: {
  state: SessionState
  status?: ConversationStatus | null
  labelled?: boolean
  /** `md` posé en exposant sur une icône d'agent. */
  size?: 'sm' | 'md'
  /** Ne bat pas, même en travail : un en-tête de colonne nomme l'état, il ne le vit pas. */
  still?: boolean
  className?: string
}) {
  const t = useTranslate()
  const label = t(sessionWord(state, status))
  return (
    <span
      aria-hidden={labelled ? undefined : true}
      aria-label={labelled ? label : undefined}
      role={labelled ? 'img' : undefined}
      title={label}
      className={cx('block shrink-0 rounded-full', size === 'sm' ? 'size-1.5' : 'size-2', LOOK[state].dot, !still && sessionPulses(state) && 'motion-safe:animate-pulse', className)}
    />
  )
}

/** L'état en mot, à sa couleur. */
export function SessionStateWord({ state, status, className }: { state: SessionState; status?: ConversationStatus | null; className?: string }) {
  const t = useTranslate()
  return <span className={cx(LOOK[state].text, className)}>{t(sessionWord(state, status))}</span>
}
