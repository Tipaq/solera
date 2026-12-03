import { Link } from 'react-router-dom'
import type { TreeSession } from '../../lib/code-model'
import { conversationPath } from '../../lib/conversation-route'
import { useTranslate } from '../../lib/i18n'
import { AgentIcon } from '../AgentIcon'
import { SessionStateDot, sessionWord } from '../sessions/SessionState'

/** Les sessions vivantes d'un arbre : l'agent, avec le point de son état en exposant. */
export function SessionStack({ projectId, sessions, max = 3 }: { projectId: string; sessions: TreeSession[]; max?: number }) {
  const t = useTranslate()
  if (sessions.length === 0) return null
  return (
    <span className="inline-flex items-center gap-1">
      {sessions.slice(0, max).map((session) => (
        <Link
          key={session.id}
          to={conversationPath({ id: session.id, projectId })}
          title={t('code.session.title', { title: session.title, state: t(sessionWord(session.tone, session.status)) })}
          onClick={(event) => event.stopPropagation()}
          className="relative inline-flex size-6 items-center justify-center rounded-full bg-surface-high hover:bg-line"
        >
          <AgentIcon agent={session.agent} size={13} decorative />
          <SessionStateDot state={session.tone} labelled={false} size="md" className="absolute -top-0.5 -right-0.5 ring-2 ring-canvas" />
        </Link>
      ))}
      {sessions.length > max ? <span className="text-meta text-ink-faint">{t('code.sessions.more', { count: sessions.length - max })}</span> : null}
    </span>
  )
}
