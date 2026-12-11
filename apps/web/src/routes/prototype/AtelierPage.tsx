import { Bot, ChevronDown, ChevronRight, CornerDownRight, MessageSquare } from 'lucide-react'
import { useEffect, useMemo, useState, type MouseEvent, type ReactNode } from 'react'
import { useSearchParams } from 'react-router-dom'
import type { AgentKind, CardConversationDto, ConversationStatus } from '@solera/protocol'
import { EmptyLine, SegmentedControl, cx } from '@solera/ui'
import { AgentIcon } from '../../components/AgentIcon'
import { CardDetail } from '../../components/board/CardDetail'
import { WaveGraph } from '../../components/milestones/WaveGraph'
import { PrBadge } from '../../components/project/PrBadge'
import { CardRefContext } from '../../lib/card-refs'
import { leadSession, sheetSessions } from '../../lib/card-sheet'
import type { StatusOf } from '../../lib/card-state'
import { useAllCards } from '../../lib/cards'
import { useTranslate } from '../../lib/i18n'
import type { InboxItem } from '../../lib/inbox'
import { useLiveCardStatuses } from '../../lib/milestones'
import { usePortfolioLive } from '../../lib/portfolio'
import { ancestorsOf, buildTaskTree, fakeActivity, fakePilot, indexTree, type TaskNode } from '../../lib/prototype/task-tree'
import { usePortfolioPullRequests } from '../../lib/pull-requests'
import { requestSummary } from '../../lib/session-request-summary'
import { useInbox } from '../../lib/use-inbox'
import { ConversationPage } from '../ConversationPage'
import { CountLabel, DueText, Factice, NodeName, StackBar, StateChip, STATE_BAR } from './TravailPrototypePage'

/*
 * PROTOTYPE JETABLE (#352), v4 — l'écran unique, sans onglets : naviguer entre les cartes,
 * les sous-cartes, leurs sessions et leurs sous-agents, et parler à chacune sans quitter
 * l'écran (la vraie conversation est intégrée). Une carte seule et une carte qui a des
 * cartes s'affichent pareil. Quatre variantes, `?variant=A..D`, ← → ou la barre du bas.
 */

const VARIANTS = { A: 'Explorateur', B: 'Graphe au centre', C: 'Colonnes', D: 'Ce qui bouge' } as const
type Variant = keyof typeof VARIANTS

interface SessionRef {
  id: string
  projectId: string
  title: string
  agent: AgentKind
  status: ConversationStatus
  /** La carte qui la porte, ou null pour une session sans carte. */
  nodeKey: string | null
}

type Sel = { kind: 'node'; key: string } | { kind: 'session'; session: SessionRef }

interface Ctx {
  tick: number
  statusOf: StatusOf
  sel: Sel | null
  select: (sel: Sel) => void
  askText: (item: InboxItem) => string
  index: ReturnType<typeof indexTree>
}

const STATUS_DOT: Partial<Record<ConversationStatus, string>> = {
  running: 'bg-accent animate-pulse',
  awaiting_input: 'bg-caution',
  error: 'bg-critical',
}
const STATUS_WORD: Partial<Record<ConversationStatus, string>> = { running: 'travaille', awaiting_input: 't’attend', error: 'en erreur' }

function sessionsOf(node: TaskNode, statusOf: StatusOf): SessionRef[] {
  if (!node.card) return []
  return sheetSessions(node.card).map((entry: CardConversationDto) => ({
    id: entry.id, projectId: node.project.id, title: entry.title, agent: entry.agent, status: statusOf(entry), nodeKey: node.key,
  }))
}

function leadOf(node: TaskNode, statusOf: StatusOf): SessionRef | null {
  if (!node.card) return null
  const lead = leadSession(sheetSessions(node.card), statusOf)
  return lead ? { id: lead.id, projectId: node.project.id, title: lead.title, agent: lead.agent, status: statusOf(lead), nodeKey: node.key } : null
}

/** FACTICE : les sous-agents d'une session ne sont lus aujourd'hui qu'en ouvrant son fil. */
function fakeSubAgents(session: SessionRef, tick: number): { name: string; running: boolean; what: string }[] {
  if (session.status !== 'running') return []
  let seed = 0
  for (const char of session.id) seed = (seed * 31 + char.charCodeAt(0)) | 0
  const count = Math.abs(seed) % 3
  return Array.from({ length: count }, (_, i) => ({
    name: ['Explore', 'general-purpose', 'Plan'][(Math.abs(seed) + i) % 3]!,
    running: i === 0,
    what: fakeActivity(`${session.id}-${i}`, tick),
  }))
}

const sameSel = (a: Sel | null, b: Sel) =>
  a !== null && a.kind === b.kind && (a.kind === 'node' ? a.key === (b as { key: string }).key : a.session.id === (b as { session: SessionRef }).session.id)

export function AtelierPage() {
  const t = useTranslate()
  const [params, setParams] = useSearchParams()
  const raw = params.get('variant')
  const variant: Variant = raw && raw in VARIANTS ? (raw as Variant) : 'A'
  const setVariant = (next: Variant) => {
    const copy = new URLSearchParams(params)
    copy.set('variant', next)
    setParams(copy, { replace: true })
  }

  const { projects, live } = usePortfolioLive()
  const { cards } = useAllCards(projects)
  const statusOf = useLiveCardStatuses(cards)
  const inbox = useInbox({ portfolio: true })
  const { data: prs } = usePortfolioPullRequests(true)
  const [tick, setTick] = useState(0)
  useEffect(() => {
    const id = window.setInterval(() => setTick((value) => value + 1), 20_000)
    return () => window.clearInterval(id)
  }, [])
  const pullRequests = useMemo(
    () => Object.fromEntries(Object.entries(prs?.projects ?? {}).map(([id, list]) => [id, list.available ? list.pullRequests : []])),
    [prs],
  )
  const roots = useMemo(
    () => buildTaskTree({ projects, cards, inbox, statusOf, pullRequests, showDone: false }),
    [projects, cards, inbox, statusOf, pullRequests],
  )
  const index = useMemo(() => indexTree(roots), [roots])

  /** Les sessions sans carte qui comptent : celles qui tournent ou t'attendent, puis les plus récentes. */
  const loose = useMemo(() => {
    const out = new Map<string, SessionRef[]>()
    for (const entry of live) {
      const { conversation } = entry
      if (conversation.card || !conversation.projectId || conversation.archivedAt) continue
      const list = out.get(conversation.projectId) ?? []
      list.push({ id: conversation.id, projectId: conversation.projectId, title: conversation.title, agent: conversation.agent, status: entry.status, nodeKey: null })
      out.set(conversation.projectId, list)
    }
    for (const [id, list] of out) {
      const busy = list.filter((entry) => entry.status === 'running' || entry.status === 'awaiting_input')
      out.set(id, busy.length ? busy : list.slice(0, 3))
    }
    return out
  }, [live])

  const [sel, setSel] = useState<Sel | null>(null)
  const ctx: Ctx = {
    tick, statusOf, sel, select: setSel, index,
    askText: (item) => {
      if (item.kind === 'session') return item.request ? requestSummary(item.request, t) : item.tone === 'broken' ? 'en erreur' : 'attend ta réponse'
      if (item.kind === 'light') return item.tone === 'review-pr' ? `PR #${item.number} à relire` : `#${item.number} à vérifier`
      return 'à traiter'
    },
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1">
        {variant === 'A' ? <Explorer roots={roots} loose={loose} ctx={ctx} /> : null}
        {variant === 'B' ? <GraphCenter roots={roots} ctx={ctx} /> : null}
        {variant === 'C' ? <Columns roots={roots} loose={loose} ctx={ctx} /> : null}
        {variant === 'D' ? <Moving roots={roots} inbox={inbox} live={live.map((entry) => entry)} ctx={ctx} /> : null}
      </div>
      <Switcher variant={variant} onChange={setVariant} />
    </div>
  )
}

/* ------------------------------------------------------------------ la vue d'un nœud, commune */

type Mode = 'conversation' | 'graph' | 'sheet'

function NodeView({ sel, ctx }: { sel: Sel | null; ctx: Ctx }) {
  if (!sel) return <EmptyLine className="px-6 py-8">Choisis une carte, une session ou un sous-agent.</EmptyLine>
  const node = sel.kind === 'node' ? ctx.index.byKey.get(sel.key) : sel.session.nodeKey ? ctx.index.byKey.get(sel.session.nodeKey) : undefined
  const session = sel.kind === 'session' ? sel.session : node ? leadOf(node, ctx.statusOf) : null
  return <NodeViewInner key={sel.kind === 'node' ? sel.key : sel.session.id} node={node ?? null} session={session} explicitSession={sel.kind === 'session'} ctx={ctx} />
}

function NodeViewInner({ node, session, explicitSession, ctx }: { node: TaskNode | null; session: SessionRef | null; explicitSession: boolean; ctx: Ctx }) {
  const hasChildren = Boolean(node && node.children.length > 0)
  const initial: Mode = explicitSession ? 'conversation' : hasChildren ? 'graph' : session ? 'conversation' : 'sheet'
  const [mode, setMode] = useState<Mode>(initial)
  const segments: { value: Mode; label: string }[] = [
    ...(session ? [{ value: 'conversation' as Mode, label: hasChildren && !explicitSession ? 'Pilote' : 'Conversation' }] : []),
    ...(hasChildren ? [{ value: 'graph' as Mode, label: 'Graphe' }] : []),
    ...(node?.card ? [{ value: 'sheet' as Mode, label: 'Fiche' }] : []),
  ]
  const trail = node ? ancestorsOf(node.key, ctx.index.parentOf) : []
  const pilot = node ? fakePilot(node, ctx.tick) : null

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="border-b border-line px-4 py-2">
        <div className="flex flex-wrap gap-1 text-xs text-ink-faint">
          {trail.map((entry) => (
            <button key={entry.key} type="button" onClick={() => ctx.select({ kind: 'node', key: entry.key })} className="hover:text-ink">{entry.title} ›</button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {node ? <NodeName node={node} strong /> : <span className="font-medium text-ink">{session?.title}</span>}
          {node ? <StateChip state={node.state} /> : null}
          {node?.pr ? <PrBadge pr={node.pr} linked /> : null}
          {node ? <DueText node={node} /> : null}
          {node && node.asks.length ? <span className="rounded bg-caution/15 px-1.5 py-px text-meta font-medium text-caution">{node.asks.length} t’attend</span> : null}
          <span className="flex-1" />
          {segments.length > 1 ? <SegmentedControl<Mode> label="Vue" value={mode} onChange={setMode} segments={segments} /> : null}
        </div>
        {node ? (
          <div className="mt-1.5 flex flex-wrap items-center gap-3 text-xs text-ink-soft">
            <span className="flex w-48 items-center gap-2"><StackBar node={node} className="flex-1" /><CountLabel node={node} /></span>
            {session ? (
              <button type="button" onClick={() => ctx.select({ kind: 'session', session })} className="flex min-w-0 items-center gap-1.5 hover:text-ink">
                <AgentIcon agent={session.agent} size={11} decorative />
                <span className="text-ink-faint">{hasChildren ? 'pilote' : 'session'}</span>
                <span className="max-w-[16rem] truncate">{session.title}</span>
                {STATUS_DOT[session.status] ? <span className={cx('size-1.5 rounded-full', STATUS_DOT[session.status])} /> : null}
              </button>
            ) : hasChildren && pilot ? (
              <span className="flex items-center gap-1">pilote : {pilot} <Factice /></span>
            ) : (
              <span className="text-ink-faint">aucune session</span>
            )}
            {node.costUsd ? <span className="tabular-nums text-ink-faint">{node.costUsd.toFixed(2)} $</span> : null}
          </div>
        ) : null}
      </header>
      <div className="flex min-h-0 flex-1 flex-col">
        {mode === 'conversation' && session ? <ConversationPage conversationId={session.id} /> : null}
        {mode === 'graph' && node ? <NodeGraph node={node} ctx={ctx} /> : null}
        {mode === 'sheet' && node?.card ? (
          <div className="min-h-0 flex-1 overflow-auto pb-24">
            <CardRefContext.Provider value={node.project.id}>
              <CardDetail
                card={node.card}
                projectId={node.project.id}
                onSelectCard={(number) => {
                  const found = [...ctx.index.byKey.values()].find((entry) => entry.project.id === node.project.id && entry.card?.number === number)
                  if (found) ctx.select({ kind: 'node', key: found.key })
                }}
              />
            </CardRefContext.Provider>
          </div>
        ) : null}
      </div>
    </div>
  )
}

/** Le graphe des vagues d'un nœud ; un clic choisit l'enfant au lieu de quitter l'écran. */
function NodeGraph({ node, ctx, onZoom }: { node: TaskNode; ctx: Ctx; onZoom?: (child: TaskNode) => void }) {
  const childCards = node.children.flatMap((child) => (child.card ? [child.card] : []))
  const childOf = (event: MouseEvent) => {
    const link = (event.target as HTMLElement).closest('a')
    if (!link) return null
    event.preventDefault()
    event.stopPropagation()
    const match = /#(\d+)/.exec(link.textContent ?? '')
    return match ? node.children.find((entry) => entry.card?.number === Number(match[1])) ?? null : null
  }
  if (childCards.length === 0) return <EmptyLine className="px-4 py-4">Pas de sous-carte ouverte.</EmptyLine>
  return (
    <div
      className="min-h-0 flex-1 overflow-auto p-3"
      onClickCapture={(event) => {
        const child = childOf(event)
        if (child) ctx.select({ kind: 'node', key: child.key })
      }}
      onDoubleClickCapture={(event) => {
        const child = childOf(event)
        if (child && onZoom && child.children.length) onZoom(child)
      }}
    >
      <WaveGraph projectId={node.project.id} cards={childCards} concurrency={3} launchedAt={null} statusOf={ctx.statusOf} />
    </div>
  )
}

/* ------------------------------------------------------------------ lignes communes */

function SessionLine({ session, depth, ctx }: { session: SessionRef; depth: number; ctx: Ctx }) {
  const active = ctx.sel?.kind === 'session' && ctx.sel.session.id === session.id
  const subs = fakeSubAgents(session, ctx.tick)
  return (
    <>
      <button
        type="button"
        onClick={() => ctx.select({ kind: 'session', session })}
        className={cx('flex w-full min-w-0 items-center gap-1.5 rounded py-1 pr-2 text-left text-xs hover:bg-surface-high/60', active && 'bg-accent-wash')}
        style={{ paddingLeft: `${depth * 14 + 10}px` }}
      >
        <MessageSquare size={11} className="shrink-0 text-ink-faint" />
        <AgentIcon agent={session.agent} size={11} decorative />
        <span className="truncate text-ink-soft">{session.title}</span>
        {STATUS_DOT[session.status] ? <span className={cx('ml-auto size-1.5 shrink-0 rounded-full', STATUS_DOT[session.status])} title={STATUS_WORD[session.status]} /> : null}
      </button>
      {subs.map((sub, i) => (
        <button
          key={i}
          type="button"
          onClick={() => ctx.select({ kind: 'session', session })}
          className="flex w-full min-w-0 items-center gap-1.5 py-0.5 pr-2 text-left text-[11px] text-ink-faint hover:text-ink"
          style={{ paddingLeft: `${depth * 14 + 26}px` }}
        >
          <CornerDownRight size={10} className="shrink-0" />
          <Bot size={11} className="shrink-0" />
          <span className="shrink-0">{sub.name}</span>
          <span className="truncate">{sub.what}</span>
          {sub.running ? <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-accent" /> : null}
          {i === 0 ? <Factice /> : null}
        </button>
      ))}
    </>
  )
}

function CardLine({ node, depth, open, onToggle, ctx, aside }: { node: TaskNode; depth: number; open?: boolean; onToggle?: () => void; ctx: Ctx; aside?: ReactNode }) {
  const active = sameSel(ctx.sel, { kind: 'node', key: node.key })
  const expandable = Boolean(onToggle)
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => ctx.select({ kind: 'node', key: node.key })}
      className={cx('flex min-w-0 cursor-pointer items-center gap-1.5 rounded py-1 pr-2 text-sm hover:bg-surface-high/60', active && 'bg-accent-wash', !node.card && 'mt-2 font-semibold')}
      style={{ paddingLeft: `${depth * 14 + 2}px` }}
    >
      <button
        type="button"
        aria-label={open ? 'Replier' : 'Déplier'}
        onClick={(event) => {
          event.stopPropagation()
          onToggle?.()
        }}
        className={cx('flex size-4 shrink-0 items-center justify-center text-ink-faint', !expandable && 'invisible')}
      >
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
      </button>
      <span className={cx('size-2 shrink-0 rounded-full', STATE_BAR[node.state])} />
      <span className="min-w-0 flex-1 truncate">{node.card ? node.title : node.project.name}</span>
      {node.asks.length ? <span className="shrink-0 rounded-full bg-caution px-1.5 text-meta font-semibold text-canvas">{node.asks.length}</span> : null}
      {aside ?? <span className="shrink-0 text-[11px] tabular-nums text-ink-faint">{node.total ? `${node.done}/${node.total}` : ''}</span>}
    </div>
  )
}

/* ------------------------------------------------------------------ A : explorateur */

function Explorer({ roots, loose, ctx }: { roots: TaskNode[]; loose: Map<string, SessionRef[]>; ctx: Ctx }) {
  const [closed, setClosed] = useState<Set<string>>(new Set())
  const toggle = (key: string) =>
    setClosed((current) => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  const walk = (node: TaskNode, depth: number): ReactNode => {
    const sessions = sessionsOf(node, ctx.statusOf)
    const expandable = node.children.length > 0 || sessions.length > 0 || (!node.card && (loose.get(node.project.id)?.length ?? 0) > 0)
    const open = expandable && !closed.has(node.key) && (depth < 1 || node.asks.length > 0 || node.live.length > 0)
    return (
      <div key={node.key}>
        <CardLine node={node} depth={depth} open={open} onToggle={expandable ? () => toggle(node.key) : undefined} ctx={ctx} />
        {open ? (
          <>
            {sessions.map((session) => <SessionLine key={session.id} session={session} depth={depth + 1} ctx={ctx} />)}
            {node.children.map((child) => walk(child, depth + 1))}
            {!node.card && loose.get(node.project.id)?.length ? (
              <>
                <div className="py-0.5 text-[10px] tracking-wide text-ink-faint uppercase" style={{ paddingLeft: `${(depth + 1) * 14 + 10}px` }}>sans carte</div>
                {loose.get(node.project.id)!.map((session) => <SessionLine key={session.id} session={session} depth={depth + 1} ctx={ctx} />)}
              </>
            ) : null}
          </>
        ) : null}
      </div>
    )
  }
  return (
    <div className="grid h-full min-h-0 grid-cols-[20rem_minmax(0,1fr)]">
      <nav className="min-h-0 overflow-auto border-r border-line p-2 pb-24">{roots.map((root) => walk(root, 0))}</nav>
      <main className="min-h-0"><NodeView sel={ctx.sel} ctx={ctx} /></main>
    </div>
  )
}

/* ------------------------------------------------------------------ B : le graphe au centre */

function GraphCenter({ roots, ctx }: { roots: TaskNode[]; ctx: Ctx }) {
  const [focusKey, setFocusKey] = useState<string | null>(null)
  const focus = (focusKey && ctx.index.byKey.get(focusKey)) || roots[0]
  if (!focus) return <EmptyLine className="px-4 py-4">Rien à montrer.</EmptyLine>
  const trail = [...ancestorsOf(focus.key, ctx.index.parentOf), focus]
  const zoom = (node: TaskNode) => {
    setFocusKey(node.key)
    ctx.select({ kind: 'node', key: node.key })
  }
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-wrap items-center gap-1 border-b border-line px-4 py-2 text-sm">
        {roots.length > 1 && !focus.card ? (
          roots.map((root) => (
            <button key={root.key} type="button" onClick={() => zoom(root)} className={cx('rounded px-2 py-0.5', root.key === focus.key ? 'bg-accent-wash font-medium' : 'text-ink-soft hover:text-ink')}>{root.project.name}</button>
          ))
        ) : null}
        {focus.card ? trail.map((node, i) => (
          <button key={node.key} type="button" onClick={() => zoom(node)} className={cx('hover:text-ink', i === trail.length - 1 ? 'font-medium text-ink' : 'text-ink-soft')}>
            {node.card ? `#${node.card.number} ${node.title}` : node.project.name}{i < trail.length - 1 ? ' ›' : ''}
          </button>
        )) : null}
        <span className="flex-1" />
        <span className="text-xs text-ink-faint">clic : choisir · double-clic : entrer dedans</span>
      </div>
      <div className="h-[45%] min-h-0 border-b border-line">
        {focus.card ? (
          <NodeGraph node={focus} ctx={ctx} onZoom={zoom} />
        ) : (
          <div className="grid h-full auto-rows-min grid-cols-[repeat(auto-fill,minmax(16rem,1fr))] gap-2 overflow-auto p-3">
            {focus.children.map((child) => (
              <button
                key={child.key}
                type="button"
                onClick={() => ctx.select({ kind: 'node', key: child.key })}
                onDoubleClick={() => child.children.length && zoom(child)}
                className={cx('flex min-w-0 flex-col gap-1 rounded-xl border bg-surface px-3 py-2 text-left hover:border-accent', sameSel(ctx.sel, { kind: 'node', key: child.key }) ? 'border-accent' : 'border-line')}
              >
                <span className="flex min-w-0 items-center gap-2"><NodeName node={child} strong />{child.asks.length ? <span className="rounded-full bg-caution px-1.5 text-meta font-semibold text-canvas">{child.asks.length}</span> : null}</span>
                <span className="flex items-center gap-2"><StackBar node={child} className="flex-1" /><CountLabel node={child} /></span>
                <span className="text-xs text-ink-faint">{child.children.length ? `${child.children.length} sous-cartes · double-clic pour entrer` : 'carte seule'}</span>
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="min-h-0 flex-1"><NodeView sel={ctx.sel ?? (focus.card ? { kind: 'node', key: focus.key } : null)} ctx={ctx} /></div>
    </div>
  )
}

/* ------------------------------------------------------------------ C : colonnes */

function Columns({ roots, loose, ctx }: { roots: TaskNode[]; loose: Map<string, SessionRef[]>; ctx: Ctx }) {
  const [path, setPath] = useState<string[]>(() => (roots[0] ? [roots[0].key] : []))
  const columns: { title: string; nodes: TaskNode[]; selected?: string }[] = [{ title: 'Projets', nodes: roots, selected: path[0] }]
  for (let i = 0; i < path.length; i++) {
    const node = ctx.index.byKey.get(path[i]!)
    if (!node || node.children.length === 0) break
    columns.push({ title: node.card ? node.title : node.project.name, nodes: node.children, selected: path[i + 1] })
  }
  const last = path.length ? ctx.index.byKey.get(path[path.length - 1]!) : undefined
  const sessions = last ? (last.card ? sessionsOf(last, ctx.statusOf) : loose.get(last.project.id) ?? []) : []
  const pick = (depth: number, node: TaskNode) => {
    setPath([...path.slice(0, depth), node.key])
    ctx.select({ kind: 'node', key: node.key })
  }
  return (
    <div className="flex h-full min-h-0">
      <div className="flex shrink-0 overflow-x-auto">
        {columns.map((column, depth) => (
          <div key={depth} className="w-56 shrink-0 overflow-auto border-r border-line pb-24">
            <div className="sticky top-0 truncate border-b border-line bg-canvas px-3 py-2 text-meta font-medium tracking-wide text-ink-faint uppercase">{column.title}</div>
            {column.nodes.map((node) => (
              <CardLine key={node.key} node={node} depth={0} ctx={{ ...ctx, select: () => pick(depth, node) }} aside={node.children.length ? <ChevronRight size={13} className="shrink-0 text-ink-faint" /> : undefined} />
            ))}
          </div>
        ))}
        <div className="w-60 shrink-0 overflow-auto border-r border-line pb-24">
          <div className="sticky top-0 border-b border-line bg-canvas px-3 py-2 text-meta font-medium tracking-wide text-ink-faint uppercase">{last?.card ? 'Ses sessions' : 'Sessions sans carte'}</div>
          {sessions.length ? sessions.map((session) => <SessionLine key={session.id} session={session} depth={0} ctx={ctx} />) : <EmptyLine className="px-3 py-2">Aucune.</EmptyLine>}
        </div>
      </div>
      <main className="min-w-[28rem] flex-1"><NodeView sel={ctx.sel} ctx={ctx} /></main>
    </div>
  )
}

/* ------------------------------------------------------------------ D : ce qui bouge */

function Moving({ roots, inbox, live, ctx }: { roots: TaskNode[]; inbox: InboxItem[]; live: ReturnType<typeof usePortfolioLive>['live']; ctx: Ctx }) {
  const cardKeyOf = (projectId: string | null, number: number | null) =>
    [...ctx.index.byKey.values()].find((node) => node.project.id === projectId && node.card?.number === number)?.key ?? null
  const working = live.filter((entry) => entry.status === 'running')
  const parents: TaskNode[] = []
  const walk = (nodes: TaskNode[]) => nodes.forEach((node) => {
    if (node.card && node.children.length) parents.push(node)
    walk(node.children)
  })
  walk(roots)
  const h = 'px-3 pt-3 pb-1 text-meta font-medium tracking-wide text-ink-faint uppercase'
  return (
    <div className="grid h-full min-h-0 grid-cols-[22rem_minmax(0,1fr)]">
      <aside className="min-h-0 overflow-auto border-r border-line pb-24">
        <div className={h}>T’attend · {inbox.length}</div>
        {inbox.map((item) => {
          if (item.kind !== 'session' && item.kind !== 'light') return null
          const key = cardKeyOf(item.projectId, item.kind === 'session' ? item.cardNumber : item.number)
          const onClick = () => {
            if (item.kind === 'session') ctx.select({ kind: 'session', session: { id: item.conversationId, projectId: item.projectId ?? '', title: item.title, agent: item.agent, status: 'awaiting_input', nodeKey: key } })
            else if (key) ctx.select({ kind: 'node', key })
          }
          return (
            <button key={item.key} type="button" onClick={onClick} className="flex w-full min-w-0 flex-col gap-0.5 border-b border-line/50 px-3 py-2 text-left hover:bg-surface-high/50">
              <span className="truncate text-sm text-ink">{item.title}</span>
              <span className="truncate text-xs text-caution">{ctx.askText(item)}</span>
            </button>
          )
        })}
        <div className={h}>Travaille · {working.length}</div>
        {working.map((entry) => {
          const key = entry.conversation.card ? cardKeyOf(entry.conversation.projectId, entry.conversation.card.number) : null
          const session: SessionRef = { id: entry.conversation.id, projectId: entry.conversation.projectId ?? '', title: entry.conversation.title, agent: entry.conversation.agent, status: entry.status, nodeKey: key }
          return (
            <button key={entry.conversation.id} type="button" onClick={() => ctx.select({ kind: 'session', session })} className="flex w-full min-w-0 flex-col gap-0.5 border-b border-line/50 px-3 py-2 text-left hover:bg-surface-high/50">
              <span className="flex min-w-0 items-center gap-1.5 text-sm"><AgentIcon agent={session.agent} size={12} decorative /><span className="truncate">{session.title}</span><span className="ml-auto size-1.5 shrink-0 animate-pulse rounded-full bg-accent" /></span>
              <span className="flex items-center gap-1 text-xs text-ink-soft"><span className="truncate">{fakeActivity(session.id, ctx.tick)}</span><Factice /></span>
              {entry.conversation.card ? <span className="truncate text-[11px] text-ink-faint">#{entry.conversation.card.number} {entry.conversation.card.title}</span> : null}
            </button>
          )
        })}
        <div className={h}>Chantiers · {parents.length}</div>
        {parents.map((node) => (
          <button key={node.key} type="button" onClick={() => ctx.select({ kind: 'node', key: node.key })} className="flex w-full min-w-0 flex-col gap-1 border-b border-line/50 px-3 py-2 text-left hover:bg-surface-high/50">
            <span className="flex min-w-0 items-center gap-1.5"><NodeName node={node} />{node.asks.length ? <span className="rounded-full bg-caution px-1.5 text-meta font-semibold text-canvas">{node.asks.length}</span> : null}</span>
            <span className="flex items-center gap-2"><StackBar node={node} className="flex-1" /><CountLabel node={node} /></span>
          </button>
        ))}
      </aside>
      <main className="min-h-0"><NodeView sel={ctx.sel} ctx={ctx} /></main>
    </div>
  )
}

/* ------------------------------------------------------------------ la barre des variantes */

function Switcher({ variant, onChange }: { variant: Variant; onChange: (variant: Variant) => void }) {
  const keys = Object.keys(VARIANTS) as Variant[]
  const step = (delta: number) => onChange(keys[(keys.indexOf(variant) + delta + keys.length) % keys.length]!)
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      if (target?.closest('input, textarea, select, [contenteditable]')) return
      if (event.altKey && event.key === 'ArrowLeft') step(-1)
      if (event.altKey && event.key === 'ArrowRight') step(1)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })
  return (
    <div className="fixed bottom-4 left-1/2 z-50 flex -translate-x-1/2 items-center gap-2 rounded-full bg-black px-2 py-1.5 text-sm text-white shadow-lg">
      <button type="button" onClick={() => step(-1)} className="size-7 rounded-full bg-white/15">←</button>
      <span className="min-w-52 text-center">PROTOTYPE v4 · {variant} ({VARIANTS[variant]})</span>
      <button type="button" onClick={() => step(1)} className="size-7 rounded-full bg-white/15">→</button>
    </div>
  )
}
