import { ArrowUpRight, Compass } from 'lucide-react'
import { useMemo } from 'react'
import { Link } from 'react-router-dom'
import type { CardDto, ConversationDto } from '@solera/protocol'
import { cx } from '@solera/ui'
import { AgentIcon } from '../AgentIcon'
import { leadSession, sheetSessions } from '../../lib/card-sheet'
import { useCards } from '../../lib/cards'
import { conversationPath } from '../../lib/conversation-route'
import { useLiveCardStatuses } from '../../lib/milestones'

/*
 * PROTOTYPE JETABLE (#352) : en tête d'une conversation, où elle se situe dans l'arbre
 * des tâches, et le passage d'un clic entre une session et la pilote de sa parente. La
 * « pilote » est ici la session la plus active de la carte parente : il n'y a pas encore
 * de pilote officielle.
 */

const DOT: Record<string, string> = { running: 'bg-accent animate-pulse', awaiting_input: 'bg-caution', error: 'bg-critical' }

export function TaskContextBar({ conversation }: { conversation: ConversationDto | undefined }) {
  const projectId = conversation?.projectId ?? undefined
  const { data: cards } = useCards(projectId)
  const statusOf = useLiveCardStatuses(cards)
  const byId = useMemo(() => new Map((cards ?? []).map((card) => [card.id, card])), [cards])
  if (!conversation || !projectId || !conversation.card) return null
  const card = byId.get(conversation.card.id)
  if (!card) return null
  const parent = card.parent ? byId.get(card.parent.id) : undefined
  const children = card.children.map((link) => byId.get(link.id)).filter((child): child is CardDto => child !== undefined && child.column !== 'abandoned')

  const sessionChip = (target: CardDto, label?: string) => {
    const lead = leadSession(sheetSessions(target), statusOf)
    const status = lead ? statusOf(lead) : null
    const body = (
      <>
        {lead ? <AgentIcon agent={lead.agent} size={11} decorative /> : null}
        <span className="truncate">{label ?? `#${target.number} ${target.title}`}</span>
        {status && DOT[status] ? <span className={cx('size-1.5 shrink-0 rounded-full', DOT[status])} /> : null}
      </>
    )
    const className = 'inline-flex max-w-[16rem] min-w-0 items-center gap-1.5 rounded-full border border-line px-2 py-0.5 text-xs'
    if (!lead) return <span key={target.id} className={cx(className, 'text-ink-faint')} title="Aucune session">{body}</span>
    if (lead.id === conversation.id) return <span key={target.id} className={cx(className, 'border-accent bg-accent-wash text-ink')}>{body}</span>
    return (
      <Link key={target.id} to={conversationPath({ id: lead.id, projectId })} className={cx(className, 'text-ink-soft hover:border-line-strong hover:text-ink')}>
        {body}
      </Link>
    )
  }

  const pilotCard = children.length > 0 ? card : parent
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-line bg-surface/50 px-3 py-1.5 text-xs">
      <Compass size={13} className="shrink-0 text-ink-faint" />
      {pilotCard ? (
        <>
          <span className="text-ink-faint">Pilote</span>
          {sessionChip(pilotCard, `#${pilotCard.number} ${pilotCard.title}`)}
          <span className="text-ink-faint">· ses tâches</span>
          {(pilotCard === card ? children : parent!.children.map((link) => byId.get(link.id)).filter((child): child is CardDto => child !== undefined && child.column !== 'abandoned'))
            .slice(0, 8)
            .map((child) => sessionChip(child))}
        </>
      ) : (
        <span className="text-ink-faint">#{card.number} n’a ni parente ni enfants</span>
      )}
      <span className="flex-1" />
      <Link to={`/projects/prototype?variant=B&sel=${card.id}`} className="inline-flex items-center gap-1 text-ink-soft hover:text-ink">
        Voir dans Travail <ArrowUpRight size={12} />
      </Link>
    </div>
  )
}
