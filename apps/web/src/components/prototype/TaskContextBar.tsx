import { ArrowUpRight, Compass } from 'lucide-react'
import { useMemo } from 'react'
import { Link } from 'react-router-dom'
import type { CardDto, ConversationDto } from '@solera/protocol'
import { leadSession, sheetSessions } from '../../lib/card-sheet'
import { useCards } from '../../lib/cards'
import { conversationPath } from '../../lib/conversation-route'
import { useLiveCardStatuses } from '../../lib/milestones'

/*
 * PROTOTYPE JETABLE (#352) : en tête d'une conversation, une seule ligne qui dit où elle
 * se situe — la carte parente, la session qui la pilote s'il y en a une — avec le
 * passage d'un clic vers l'une et l'autre. Une session ne se dit pilote que si elle est
 * la session de la carte qui a des enfants.
 */

export function TaskContextBar({ conversation }: { conversation: ConversationDto | undefined }) {
  const projectId = conversation?.projectId ?? undefined
  const { data: cards } = useCards(projectId)
  const statusOf = useLiveCardStatuses(cards)
  const byId = useMemo(() => new Map((cards ?? []).map((card) => [card.id, card])), [cards])
  if (!conversation || !projectId || !conversation.card) return null
  const card = byId.get(conversation.card.id)
  if (!card) return null
  const parent = card.parent ? byId.get(card.parent.id) : undefined
  const openChildren = (of: CardDto) => of.children.map((link) => byId.get(link.id)).filter((child) => child && child.column !== 'abandoned' && child.column !== 'done').length

  // Cette session pilote-t-elle ? Seulement si sa carte a des enfants.
  const pilots = card.children.length > 0
  const owner = pilots ? card : parent
  if (!owner) return null
  const lead = leadSession(sheetSessions(owner), statusOf)
  const view = `/cartes/${projectId}/${owner.number}`

  return (
    <div className="flex min-w-0 items-center gap-2 border-b border-line bg-surface/50 px-3 py-1.5 text-xs text-ink-soft">
      <Compass size={13} className="shrink-0 text-ink-faint" />
      {pilots ? (
        <span className="truncate">Cette session pilote <b className="font-medium text-ink">#{card.number}</b> · {openChildren(card)} sous-cartes ouvertes</span>
      ) : (
        <>
          <span className="shrink-0">Dans</span>
          <Link to={view} className="truncate font-medium text-ink hover:underline">#{owner.number} {owner.title}</Link>
          <span className="shrink-0 text-ink-faint">·</span>
          {lead ? (
            <Link to={conversationPath({ id: lead.id, projectId })} className="shrink-0 hover:text-ink">pilote → ouvrir</Link>
          ) : (
            <span className="shrink-0 text-ink-faint">sans pilote</span>
          )}
        </>
      )}
      <span className="flex-1" />
      <Link to={view} className="inline-flex shrink-0 items-center gap-1 hover:text-ink">
        Vue de la carte <ArrowUpRight size={12} />
      </Link>
    </div>
  )
}
