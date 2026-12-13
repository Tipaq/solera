import { ChevronRight, Plus } from 'lucide-react'
import { useState } from 'react'
import { Link } from 'react-router-dom'
import { Button, EmptyLine, cx } from '@solera/ui'
import { sheetSessions } from '../../lib/card-sheet'
import type { StatusOf } from '../../lib/card-state'
import type { CardNode, TreeIndex } from '../../lib/card-tree'
import { useLiveActivity } from '../../lib/conversation-status'
import { conversationPath } from '../../lib/conversation-route'
import { shortAgo } from '../../lib/dates'
import { formatTokens } from '../../lib/format'
import { useTranslate, type MessageKey } from '../../lib/i18n'
import { activityLine } from '../../lib/session-activity'
import { useAskDescribe } from './card-status'
import { SessionLauncher } from './SessionLauncher'

/** Les jetons et la dernière activité d'une session, lus dans la liste des conversations. */
export type SessionUsage = ReadonlyMap<string, { tokens: number; createdAt: number; updatedAt: number }>

const STATE: Record<string, { label: MessageKey; tone: string }> = {
  awaiting_input: { label: 'cardPage.session.awaiting', tone: 'bg-caution/15 text-caution' },
  running: { label: 'cardPage.session.running', tone: 'bg-accent/15 text-accent' },
  error: { label: 'cardPage.session.error', tone: 'bg-critical/12 text-critical' },
}
const RESTING = { label: 'cardPage.session.idle', tone: 'bg-surface-high text-ink-faint' } as const

/** Ce que fait la session en ce moment, d'après le serveur ; rien hors d'un tour. */
function Activity({ sessionId }: { sessionId: string }) {
  const activity = useLiveActivity(sessionId)
  const line = activity ? activityLine(activity) : null
  return line ? <span className="hidden max-w-[14rem] truncate text-xs text-accent md:inline">{line}</span> : null
}

/**
 * Les sessions d'une carte (#352) : une ligne chacune, la question qu'elle te pose
 * dessous, et « Nouvelle session », qui ouvre le lanceur sur place avec ses départs.
 */
export function CardSessions({ node, index, statusOf, usage }: { node: CardNode; index: TreeIndex; statusOf: StatusOf; usage: SessionUsage }) {
  const t = useTranslate()
  const describeAsk = useAskDescribe(index)
  const [launching, setLaunching] = useState(false)
  const card = node.card!
  const sessions = sheetSessions(card)
  const parentCard = node.children.length > 0
  const askBySession = new Map(
    node.asks.flatMap((item) => (item.kind === 'session' && item.cardNumber === card.number ? [[item.conversationId, item] as const] : [])),
  )
  return (
    <section className="flex flex-col gap-1.5">
      <div className="flex items-center gap-2">
        <h2 className="flex-1 text-base font-semibold text-ink">{t('cardPage.sessions.title')} {sessions.length > 1 ? <span className="font-normal text-ink-faint tabular-nums">{sessions.length}</span> : null}</h2>
        {/* Une seule façon de lancer : sur une carte qui a des sous-cartes, la session est
            de fait sa session principale, il n'y a rien à choisir. */}
        {launching ? null : <Button size="sm" variant="secondary" icon={<Plus size={14} />} onClick={() => setLaunching(true)}>{t('cardPage.sessions.new')}</Button>}
      </div>
      {launching ? (
        <SessionLauncher
          project={node.project}
          target={{ cardId: card.id, title: card.title, card: { number: card.number, title: card.title }, worktreeId: card.conversations.findLast((entry) => entry.worktreeId)?.worktreeId ?? null }}
          placeholder={t('cardPage.sessions.placeholder', { number: card.number })}
          presets={[
            ...(parentCard ? [{ label: t('cardPage.preset.orchestrate'), text: t('cardPage.preset.orchestrateText', { number: card.number }) }] : []),
            { label: t('cardPage.preset.prepare'), text: t('cardPage.preset.prepareText', { number: card.number }) },
            ...(parentCard ? [] : [{ label: t('cardPage.preset.realize'), text: t('cardPage.preset.realizeText', { number: card.number }) }]),
          ]}
          onCancel={() => setLaunching(false)}
        />
      ) : null}
      {sessions.length ? (
        <ul className="flex flex-col gap-1.5">
          {sessions.map((session) => {
            const state = statusOf(session)
            const used = usage.get(session.id)
            const look = STATE[state] ?? RESTING
            const ask = askBySession.get(session.id)
            return (
              <li key={session.id}>
                <Link
                  to={conversationPath({ id: session.id, projectId: node.project.id })}
                  title={t('cardPage.session.open')}
                  className="group/session flex min-w-0 items-center gap-3 rounded-lg border border-line bg-canvas px-3 py-2 transition hover:bg-accent-wash/50"
                >
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-sm font-medium text-ink">{session.title}</span>
                    {ask ? <span className="truncate text-xs text-caution">{describeAsk(ask).text}</span> : null}
                  </span>
                  <span className={cx('shrink-0 rounded px-1.5 py-px text-xs font-medium', look.tone)}>{t(look.label)}</span>
                  {state === 'running' ? <Activity sessionId={session.id} /> : null}
                  {used ? (
                    <span className="hidden shrink-0 text-xs tabular-nums text-ink-faint sm:inline">
                      {t('cardPage.session.usage', { tokens: formatTokens(used.tokens, { style: 'compact' }), ago: shortAgo(used.updatedAt) })}
                    </span>
                  ) : null}
                  <ChevronRight size={15} className="shrink-0 text-ink-faint group-hover/session:text-accent" />
                </Link>
              </li>
            )
          })}
        </ul>
      ) : launching ? null : <EmptyLine className="px-0">{t('cardPage.sessions.none')}</EmptyLine>}
    </section>
  )
}
