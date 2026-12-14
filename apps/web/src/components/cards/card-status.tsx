import { ArrowUpRight, Check, Eye, Play, RotateCcw } from 'lucide-react'
import type { ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import type { AgentKind } from '@solera/protocol'
import { cx } from '@solera/ui'
import { AgentIcon } from '../AgentIcon'
import { leadSession, sheetSessions } from '../../lib/card-sheet'
import type { StatusOf } from '../../lib/card-state'
import { cardNodeHref, type CardNode, type TreeIndex } from '../../lib/card-tree'
import { useMoveCard } from '../../lib/cards'
import { useLiveActivity } from '../../lib/conversation-status'
import { conversationPath } from '../../lib/conversation-route'
import { newSessionHref } from '../../lib/hrefs'
import { useTranslate, type MessageKey } from '../../lib/i18n'
import type { InboxItem } from '../../lib/inbox'
import { activityLine } from '../../lib/session-activity'
import { requestSummary } from '../../lib/session-request-summary'
import type { TaskState } from '../../lib/task-state'

/*
 * L'état d'une carte en une ligne (#352) : la chose la plus importante, et au plus un
 * geste pour la faire avancer. La page projet et la page carte le partagent.
 */

export interface CardAction {
  label: string
  run: () => void
  /** Le détail, en info-bulle. */
  title?: string
  /** L'icône de la pastille ; certaines n'en ont pas. */
  icon?: ReactNode
  /** L'icône seule, dans un nœud du graphe. */
  glyph: ReactNode
}

export interface CardStatus {
  tone: string
  text: ReactNode
  /** Le détail, en info-bulle. */
  title?: string
  action: CardAction | null
}

const ICON = {
  launch: <Play size={11} />,
  resume: <RotateCcw size={11} />,
  see: <Eye size={11} />,
  open: <ArrowUpRight size={11} />,
  validate: <Check size={11} />,
}

/** Ce qu'une demande attend de toi, en trois mots, pour une ligne de carte. */
function shortAsk(item: InboxItem): MessageKey {
  if (item.kind === 'session') {
    if (item.tone === 'broken') return 'cardStatus.short.broken'
    switch (item.request?.kind) {
      case 'permission': return 'cardStatus.short.permission'
      case 'decision': return 'cardStatus.short.decision'
      case 'plan': return 'cardStatus.short.plan'
      default: return 'cardStatus.short.question'
    }
  }
  if (item.kind === 'light') return item.tone === 'review-pr' ? 'cardStatus.short.reviewPr' : 'cardStatus.short.validate'
  return 'cardStatus.short.other'
}

function askKind(item: InboxItem): MessageKey {
  if (item.kind === 'session') {
    if (item.tone === 'broken') return 'cardStatus.kind.broken'
    switch (item.request?.kind) {
      case 'permission': return 'cardStatus.kind.permission'
      case 'decision': return 'cardStatus.kind.decision'
      case 'plan': return 'cardStatus.kind.plan'
      default: return 'cardStatus.kind.question'
    }
  }
  if (item.kind === 'light') return item.tone === 'review-pr' ? 'cardStatus.kind.reviewPr' : 'cardStatus.kind.review'
  return 'cardStatus.kind.other'
}

const PR_STATE: Record<string, MessageKey> = {
  merged: 'cardStatus.pr.merged',
  ready: 'cardStatus.pr.ready',
  failing: 'cardStatus.pr.failing',
}

/** Ce qu'une demande est, en clair, et les gestes qui y répondent là où il faut. */
export function useAskDescribe(index: TreeIndex) {
  const t = useTranslate()
  const navigate = useNavigate()
  const move = useMoveCard()
  return (item: InboxItem): { text: string; actions: CardAction[] } => {
    if (item.kind === 'session') {
      if (item.tone === 'broken') {
        return { text: t('cardStatus.ask.broken', { title: item.title }), actions: [{ label: t('cardStatus.action.openSession'), glyph: ICON.open, run: () => navigate(item.threadPath) }] }
      }
      const kind = askKind(item)
      const what = item.request ? requestSummary(item.request, t) : t('cardStatus.ask.waiting')
      const label = kind === 'cardStatus.kind.permission' ? t('cardStatus.action.allow') : t('cardStatus.action.answer')
      return {
        text: t('cardStatus.ask.session', { title: item.title, kind: t(kind), what }),
        actions: [{ label, icon: kind === 'cardStatus.kind.permission' ? undefined : ICON.open, glyph: ICON.open, run: () => navigate(item.threadPath) }],
      }
    }
    if (item.kind === 'light' && item.tone === 'review-pr') {
      return { text: t('cardStatus.ask.reviewPr', { number: item.number, title: item.title }), actions: [{ label: t('cardStatus.action.reviewPr'), glyph: ICON.open, run: () => window.open(item.to, '_blank') }] }
    }
    if (item.kind === 'light') {
      const node = [...index.byKey.values()].find((entry) => entry.project.id === item.projectId && entry.card?.number === item.number)
      const pr = node?.pr
      const actions: CardAction[] = []
      if (node?.card) actions.push({ label: t('cardStatus.action.validate'), glyph: ICON.validate, run: () => move.mutate({ id: node.card!.id, projectId: node.project.id, column: 'done' }) })
      if (pr && pr.state !== 'merged') actions.push({ label: t('cardStatus.action.seePr'), glyph: ICON.see, run: () => window.open(pr.url, '_blank') })
      if (node) actions.push({ label: t('cardStatus.action.seeCard'), glyph: ICON.see, run: () => navigate(cardNodeHref(node)) })
      const text = pr
        ? t('cardStatus.ask.reviewWithPr', { number: item.number, title: item.title, pr: pr.number, state: t(PR_STATE[pr.state] ?? 'cardStatus.pr.open') })
        : t('cardStatus.ask.review', { number: item.number, title: item.title })
      return { text, actions }
    }
    return { text: t('cardStatus.ask.other'), actions: [] }
  }
}

/** Ce que fait une session en ce moment, d'après le serveur ; rien tant qu'il ne l'a pas dit. */
function LiveActivity({ sessionId, agent }: { sessionId: string; agent: AgentKind }) {
  const activity = useLiveActivity(sessionId)
  const line = activity ? activityLine(activity) : null
  return (
    <span className="inline-flex min-w-0 items-center gap-1">
      <AgentIcon agent={agent} size={11} decorative />
      {line ? <span className="truncate">{line}</span> : null}
    </span>
  )
}

/** La ligne d'état d'une carte : une seule, la plus importante, avec au plus un geste. */
export function useCardStatus(index: TreeIndex, statusOf: StatusOf) {
  const t = useTranslate()
  const navigate = useNavigate()
  const describe = useAskDescribe(index)
  return (node: CardNode): CardStatus => {
    const session = node.card ? leadSession(sheetSessions(node.card), statusOf) : undefined
    const status = session ? statusOf(session) : null
    const openSession = () => session && navigate(conversationPath({ id: session.id, projectId: node.project.id }))
    const openCard = () => navigate(cardNodeHref(node))
    const ask = node.asks[0]
    if (ask) {
      const { text, actions } = describe(ask)
      // Court : ce qu'on attend de toi, en trois mots ; le détail est dans l'info-bulle.
      const own = ask.kind === 'light' ? ask.number === node.card?.number : ask.kind === 'session' ? ask.cardNumber === node.card?.number : true
      const other = own ? null : ask.kind === 'light' ? ask.number : ask.kind === 'session' ? ask.cardNumber : null
      const short = t(shortAsk(ask))
      return { tone: 'text-caution', text: other ? t('cardStatus.shortOf', { number: other, what: short }) : short, title: text, action: actions[0] ? { ...actions[0], title: text } : null }
    }
    if (status === 'error') return { tone: 'text-critical', text: t('cardStatus.sessionError'), action: { label: t('cardStatus.action.open'), icon: ICON.open, glyph: ICON.open, run: openSession } }
    if (status === 'running' && session) {
      return { tone: 'text-accent', text: <LiveActivity sessionId={session.id} agent={session.agent} />, action: { label: t('cardStatus.action.see'), icon: ICON.see, glyph: ICON.see, run: openSession } }
    }
    if (node.state === 'done') return { tone: 'text-positive', text: node.pr?.state === 'merged' ? t('cardStatus.doneMerged', { number: node.pr.number }) : t('cardStatus.done'), action: null }
    if (node.waitingOn.length) return { tone: 'text-ink-faint', text: t('cardStatus.waiting', { cards: node.waitingOn.map((link) => `#${link.number}`).join(', ') }), action: null }
    if (node.pr?.state === 'failing') return { tone: 'text-critical', text: t('cardStatus.prFailing', { number: node.pr.number }), action: { label: t('cardStatus.action.open'), icon: ICON.open, glyph: ICON.open, run: openCard } }
    if (node.pr && node.pr.state !== 'ready' && node.pr.state !== 'merged') {
      return { tone: 'text-ink-soft', text: t(node.pr.state === 'draft' ? 'cardStatus.prDraft' : 'cardStatus.prChecks', { number: node.pr.number }), action: null }
    }
    if (node.pr?.state === 'ready') return { tone: 'text-positive', text: t('cardStatus.prReady', { number: node.pr.number }), action: { label: t('cardStatus.action.see'), icon: ICON.see, glyph: ICON.see, run: openCard } }
    if (node.state === 'review') return { tone: 'text-accent', text: t('cardStatus.review'), action: null }
    if (node.children.length) return { tone: 'text-ink-faint', text: t('cardStatus.children', { done: node.done, total: node.total }), action: null }
    if (node.state === 'todo' && !session) {
      return { tone: 'text-ink-soft', text: t('cardStatus.ready'), action: { label: t('cardStatus.action.launch'), icon: ICON.launch, glyph: ICON.launch, run: () => navigate(newSessionHref(node.project.id, { card: node.card!.id })) } }
    }
    if (session) return { tone: 'text-ink-faint', text: t('cardStatus.idle'), action: { label: t('cardStatus.action.resume'), icon: ICON.resume, glyph: ICON.resume, run: openSession } }
    return { tone: 'text-ink-faint', text: '', action: null }
  }
}

/** Le geste d'une carte : une petite pastille discrète, teintée seulement quand il te revient. */
export function ActionLink({ action, tone, iconOnly = false }: { action: CardAction | null; tone?: string; /** Dans un nœud du graphe : l'icône seule, le libellé en info-bulle. */ iconOnly?: boolean }) {
  if (!action) return null
  const mine = tone === 'text-caution'
  return (
    <button
      type="button"
      title={action.title ?? action.label}
      onClick={(event) => {
        event.stopPropagation()
        action.run()
      }}
      className={cx(
        'inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border text-[11px] font-medium transition',
        iconOnly ? 'size-6 justify-center' : 'px-1.5 py-px',
        mine ? 'border-caution/40 bg-caution/10 text-caution hover:bg-caution/20' : 'border-line bg-surface/60 text-ink-soft hover:border-line-strong hover:text-ink',
      )}
    >
      {iconOnly ? action.glyph : action.icon ?? null}
      {iconOnly ? <span className="sr-only">{action.label}</span> : action.label}
    </button>
  )
}

/** Le bord d'une carte ne se colore que pour ce qui compte : t'attend, travaille, en erreur. */
export function edgeOf(entry: CardNode, statusOf: StatusOf): string {
  if (entry.asks.length) return 'border-l-[3px] border-l-caution'
  const session = entry.card ? leadSession(sheetSessions(entry.card), statusOf) : undefined
  if (session && statusOf(session) === 'error') return 'border-l-[3px] border-l-critical'
  const byState: Record<TaskState, string> = {
    done: 'border-l-positive', review: 'border-l-accent/60', in_progress: 'border-l-accent', clarify: 'border-l-caution', todo: 'border-l-line-strong',
  }
  return `border-l-[3px] ${byState[entry.state]}`
}
