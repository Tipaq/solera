import { ArrowLeft, ChevronDown, ChevronRight, MessageSquare, X } from 'lucide-react'
import { useEffect, useMemo, useState, type MouseEvent, type ReactNode } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import type { JournalEntryDto } from '@solera/protocol'
import { Button, EmptyLine, SegmentedControl, cx } from '@solera/ui'
import { AgentIcon } from '../../components/AgentIcon'
import { CardDetail } from '../../components/board/CardDetail'
import { AskInbox } from '../../components/inbox/AskInbox'
import { WaveGraph } from '../../components/milestones/WaveGraph'
import { ProjectPip } from '../../components/places/ProjectPip'
import { PrBadge } from '../../components/project/PrBadge'
import { useParamWriter } from '../../lib/address'
import { leadSession, sheetSessions, withPortfolioSheet } from '../../lib/card-sheet'
import { CardRefContext } from '../../lib/card-refs'
import type { StatusOf } from '../../lib/card-state'
import { useAllCards } from '../../lib/cards'
import { conversationPath } from '../../lib/conversation-route'
import { relativeDate } from '../../lib/dates'
import { useTranslate } from '../../lib/i18n'
import type { InboxItem } from '../../lib/inbox'
import { useJournal } from '../../lib/journal'
import { useLiveCardStatuses } from '../../lib/milestones'
import { usePortfolioLive } from '../../lib/portfolio'
import {
  ancestorsOf,
  buildTaskTree,
  eventsOf,
  fakeActivity,
  fakePilot,
  indexTree,
  type TaskNode,
  type TaskState,
} from '../../lib/prototype/task-tree'
import { usePortfolioPullRequests } from '../../lib/pull-requests'
import { requestSummary } from '../../lib/session-request-summary'
import { useInbox } from '../../lib/use-inbox'

/*
 * PROTOTYPE JETABLE (#352), v2 — « Travail » en un seul écran : la liste à gauche, le
 * détail toujours ouvert à droite (Q17). Quatre variantes de la liste, `?variant=A..D`,
 * barre du bas ou ← →. Vraies données, sauf ce que le serveur n'expose pas encore
 * (l'activité en direct d'un agent, la pilote), marqué « factice ».
 */

const VARIANTS = { A: 'L’arbre', B: 'Le graphe', C: 'Le tableau', D: 'À toi d’abord' } as const
type Variant = keyof typeof VARIANTS

const STATE_LABEL: Record<TaskState, string> = {
  todo: 'À faire', clarify: 'À préciser', in_progress: 'En cours', review: 'À vérifier', done: 'Terminé',
}
export const STATE_BAR: Record<TaskState, string> = {
  done: 'bg-positive', review: 'bg-accent/50', in_progress: 'bg-accent', clarify: 'bg-caution', todo: 'bg-line-strong',
}
const STATE_TEXT: Record<TaskState, string> = {
  done: 'text-positive', review: 'text-accent', in_progress: 'text-accent', clarify: 'text-caution', todo: 'text-ink-faint',
}

type Filter = 'all' | 'mine'

interface Ctx {
  tick: number
  statusOf: StatusOf
  askText: (item: InboxItem) => string
  select: (key: string) => void
  selected: string | null
  openSheet: (node: TaskNode) => void
}

export function TravailPrototypePage() {
  const t = useTranslate()
  const [params, setParams] = useSearchParams()
  const raw = params.get('variant')
  const variant: Variant = raw && raw in VARIANTS ? (raw as Variant) : 'B'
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
  const { data: journal } = useJournal(undefined)
  const [filter, setFilter] = useState<Filter>('all')
  const [showDone, setShowDone] = useState(false)
  const [selected, setSelected] = useState<string | null>(() => params.get('sel'))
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
    () => buildTaskTree({ projects, cards, inbox, statusOf, pullRequests, showDone }),
    [projects, cards, inbox, statusOf, pullRequests, showDone],
  )
  const shown = useMemo(() => (filter === 'mine' ? prune(roots) : roots), [roots, filter])
  const index = useMemo(() => indexTree(roots), [roots])
  const running = live.filter((entry) => entry.running).length

  const write = useParamWriter()
  const ctx: Ctx = {
    tick,
    statusOf,
    selected,
    select: setSelected,
    askText: (item) => {
      if (item.kind === 'session') return item.request ? requestSummary(item.request, t) : item.tone === 'broken' ? 'la session est en erreur' : 'attend ta réponse'
      if (item.kind === 'light') return item.tone === 'review-pr' ? `PR #${item.number} à relire` : `#${item.number} à vérifier`
      return 'à traiter'
    },
    openSheet: (node) => {
      if (node.card) write((p) => withPortfolioSheet(p, { projectId: node.project.id, number: node.card!.number }))
    },
  }
  const current = (selected && index.byKey.get(selected)) || null

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-wrap items-center gap-3 border-b border-line px-4 py-2">
        <span className="text-sm text-ink-soft">
          {running} session{running > 1 ? 's' : ''} en cours ·{' '}
          <span className={cx(inbox.length > 0 && 'font-medium text-caution')}>{inbox.length} t’attendent</span>
        </span>
        <span className="flex-1" />
        <label className="flex items-center gap-1.5 text-sm text-ink-soft">
          <input type="checkbox" checked={showDone} onChange={(event) => setShowDone(event.target.checked)} /> Terminées
        </label>
        <SegmentedControl<Filter>
          label="Filtre"
          value={filter}
          onChange={setFilter}
          segments={[{ value: 'all', label: 'Tout' }, { value: 'mine', label: 'À moi', count: inbox.length }]}
        />
      </div>
      <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[minmax(0,1fr)_28rem]">
        <div className={cx('min-h-0', current && 'hidden lg:block')}>
          {variant === 'A' ? <TreeList roots={shown} ctx={ctx} /> : null}
          {variant === 'B' ? <GraphList roots={shown} index={index} ctx={ctx} /> : null}
          {variant === 'C' ? <TableList roots={shown} ctx={ctx} /> : null}
          {variant === 'D' ? <MineFirst roots={shown} inbox={inbox} ctx={ctx} /> : null}
        </div>
        <aside className={cx('min-h-0 overflow-auto border-line bg-surface/40 lg:border-l', !current && 'hidden lg:block')}>
          {current ? (
            <Detail node={current} index={index} journal={journal?.entries ?? []} ctx={ctx} onClose={() => setSelected(null)} />
          ) : (
            <EmptyLine className="px-4 py-6">Choisis une tâche à gauche : tout son détail s’affiche ici.</EmptyLine>
          )}
        </aside>
      </div>
      <PrototypeSwitcher variant={variant} onChange={setVariant} />
    </div>
  )
}

function prune(nodes: TaskNode[]): TaskNode[] {
  return nodes.filter((node) => node.asks.length > 0).map((node) => ({ ...node, children: prune(node.children) }))
}

/* ------------------------------------------------------------------ morceaux communs */

export function Factice() {
  return <span title="Donnée simulée : le serveur ne l’expose pas encore" className="rounded bg-surface-high px-1 text-[10px] tracking-wide text-ink-faint uppercase">factice</span>
}

export function StackBar({ node, className }: { node: TaskNode; className?: string }) {
  if (node.total === 0) return <span className={cx('block h-1.5 rounded-full bg-surface-high', className)} />
  if (node.children.length === 0 && node.card) {
    return (
      <span className={cx('flex h-1.5 overflow-hidden rounded-full bg-surface-high', className)}>
        <span className={STATE_BAR[node.state === 'todo' ? 'in_progress' : node.state]} style={{ width: `${(node.done / node.total) * 100}%` }} />
      </span>
    )
  }
  const order: TaskState[] = ['done', 'review', 'in_progress', 'clarify']
  return (
    <span className={cx('flex h-1.5 overflow-hidden rounded-full bg-surface-high', className)}>
      {order.map((state) =>
        node.byState[state] ? <span key={state} title={`${STATE_LABEL[state]} : ${node.byState[state]}`} className={STATE_BAR[state]} style={{ width: `${(node.byState[state] / node.total) * 100}%` }} /> : null,
      )}
    </span>
  )
}

export function CountLabel({ node }: { node: TaskNode }) {
  const leaf = node.children.length === 0 && node.card
  if (node.total === 0) return <span className="text-xs text-ink-faint">{leaf ? 'pas de sous-tâche' : ''}</span>
  return <span className="text-xs tabular-nums text-ink-faint">{node.done}/{node.total} {leaf ? 'sous-tâches' : 'tâches'}</span>
}

export function StateChip({ state }: { state: TaskState }) {
  return <span className={cx('rounded bg-surface-high px-1.5 py-px text-meta font-medium whitespace-nowrap', STATE_TEXT[state])}>{STATE_LABEL[state]}</span>
}

export function DueText({ node }: { node: TaskNode }) {
  if (node.dueAt === null) return null
  return <span className={cx('text-xs whitespace-nowrap tabular-nums', node.late ? 'font-medium text-critical' : 'text-ink-faint')}>{node.late ? 'en retard · ' : ''}{relativeDate(node.dueAt)}</span>
}

export function NodeName({ node, strong = false }: { node: TaskNode; strong?: boolean }) {
  if (!node.card) return <ProjectPip project={node.project} plain className="font-semibold text-ink" />
  return (
    <span className="flex min-w-0 items-baseline gap-1.5">
      <span className={cx('truncate text-ink', strong && 'font-medium')}>{node.title}</span>
      <span className="shrink-0 text-xs tabular-nums text-ink-faint">#{node.card.number}</span>
    </span>
  )
}

export function Avatars({ node }: { node: TaskNode }) {
  const navigate = useNavigate()
  if (node.live.length === 0) return null
  return (
    <span className="flex shrink-0 items-center -space-x-1">
      {node.live.slice(0, 4).map((session) => (
        <button
          key={session.id}
          type="button"
          title={`${session.title} — ouvrir la conversation`}
          onClick={(event) => {
            event.stopPropagation()
            navigate(conversationPath({ id: session.id, projectId: node.project.id }))
          }}
          className={cx('relative flex size-5 items-center justify-center rounded-full bg-canvas ring-2', session.status === 'awaiting_input' ? 'ring-caution' : 'ring-accent/60')}
        >
          <AgentIcon agent={session.agent} size={11} decorative />
          {session.status === 'running' ? <span aria-hidden className="absolute -top-0.5 -right-0.5 size-1.5 animate-pulse rounded-full bg-accent" /> : null}
        </button>
      ))}
    </span>
  )
}

/** La ligne vivante (Q18) : la question qui t'attend d'abord, sinon ce que fait l'agent, sinon la pilote. */
function PulseLine({ node, ctx }: { node: TaskNode; ctx: Ctx }) {
  const ask = node.asks[0]
  const running = node.live.find((session) => session.status === 'running')
  const pilot = fakePilot(node, ctx.tick)
  let text: ReactNode = null
  if (ask) {
    text = (
      <span className="truncate text-caution">
        {node.asks.length > 1 ? `${node.asks.length} t’attendent · ` : 't’attend · '}
        {ctx.askText(ask)}
      </span>
    )
  } else if (running && node.children.length === 0) {
    text = <span className="flex min-w-0 items-center gap-1"><span className="truncate">{fakeActivity(running.id, ctx.tick)}</span><Factice /></span>
  } else if (node.children.length > 0 && node.live.length > 0) {
    text = <span className="truncate">{node.live.filter((s) => s.status === 'running').length} session(s) travaillent</span>
  } else if (pilot) {
    text = <span className="flex min-w-0 items-center gap-1"><span className="truncate">pilote : {pilot}</span><Factice /></span>
  }
  if (!text && node.live.length === 0) return null
  return (
    <span className="flex min-w-0 items-center gap-2 text-xs text-ink-soft">
      <Avatars node={node} />
      {text}
    </span>
  )
}

export function Chips({ node }: { node: TaskNode }) {
  return (
    <span className="flex shrink-0 items-center gap-1.5">
      {node.waitingOn.length ? (
        <span className="rounded bg-surface-high px-1.5 py-px text-meta whitespace-nowrap text-ink-soft" title="Bloquée par">
          attend {node.waitingOn.map((link) => `#${link.number}`).join(', ')}
        </span>
      ) : null}
      {node.pr ? <PrBadge pr={node.pr} compact /> : null}
    </span>
  )
}

function rowClick(ctx: Ctx, node: TaskNode) {
  return (event: MouseEvent) => {
    event.stopPropagation()
    ctx.select(node.key)
  }
}

/* ------------------------------------------------------------------ A : l'arbre */

function TreeList({ roots, ctx }: { roots: TaskNode[]; ctx: Ctx }) {
  const [closed, setClosed] = useState<Set<string>>(new Set())
  const toggle = (key: string) =>
    setClosed((current) => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })

  const row = (node: TaskNode, depth: number, previousWave: number | null): ReactNode => {
    const expandable = node.children.length > 0
    const open = expandable && !closed.has(node.key) && (depth < 2 || node.asks.length > 0 || node.live.length > 0)
    return (
      <div key={node.key}>
        {previousWave !== null && node.wave !== previousWave ? (
          <div className="py-0.5 text-[10px] tracking-wide text-ink-faint uppercase" style={{ paddingLeft: `${depth * 18 + 30}px` }}>vague {node.wave + 1}</div>
        ) : null}
        <div
          role="button"
          tabIndex={0}
          onClick={rowClick(ctx, node)}
          className={cx(
            'grid cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-center gap-3 rounded-md py-1.5 pr-2 hover:bg-surface-high/60 xl:grid-cols-[minmax(0,1fr)_6rem_8rem]',
            ctx.selected === node.key && 'bg-accent-wash',
            !node.card && 'mt-3',
          )}
          style={{ paddingLeft: `${depth * 18 + 4}px` }}
        >
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="flex min-w-0 items-center gap-1.5">
              <button
                type="button"
                aria-label={open ? 'Replier' : 'Déplier'}
                onClick={(event) => {
                  event.stopPropagation()
                  toggle(node.key)
                }}
                className={cx('flex size-5 shrink-0 items-center justify-center text-ink-faint', !expandable && 'invisible')}
              >
                {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              </button>
              <NodeName node={node} />
              <Chips node={node} />
              <span className="flex-1" />
              <DueText node={node} />
            </span>
            <span className="pl-6"><PulseLine node={node} ctx={ctx} /></span>
          </span>
          <span><StateChip state={node.state} /></span>
          <span className="hidden flex-col gap-1 xl:flex"><StackBar node={node} /><CountLabel node={node} /></span>
        </div>
        {open ? node.children.map((child, i) => row(child, depth + 1, i === 0 ? null : node.children[i - 1]!.wave)) : null}
      </div>
    )
  }

  return <div className="h-full overflow-auto px-3 pb-24">{roots.length ? roots.map((root) => row(root, 0, null)) : <EmptyLine className="px-1.5 py-4">Rien à montrer.</EmptyLine>}</div>
}

/* ------------------------------------------------------------------ B : le graphe */

function GraphList({ roots, index, ctx }: { roots: TaskNode[]; index: ReturnType<typeof indexTree>; ctx: Ctx }) {
  const [focusKey, setFocusKey] = useState<string | null>(null)
  const parents = useMemo(() => {
    const out: { node: TaskNode; depth: number }[] = []
    const walk = (nodes: TaskNode[], depth: number) => {
      for (const node of nodes) {
        if (node.children.length === 0) continue
        out.push({ node, depth })
        walk(node.children, depth + 1)
      }
    }
    walk(roots, 0)
    return out
  }, [roots])
  const focus = (focusKey && index.byKey.get(focusKey)) || parents.find((entry) => entry.node.card)?.node || parents[0]?.node
  if (!focus) return <EmptyLine className="px-4 py-4">Rien à montrer.</EmptyLine>
  const childCards = focus.children.flatMap((child) => (child.card ? [child.card] : []))

  // Le graphe est celui de la page du jalon : son clic mène ailleurs. Ici, il choisit la carte.
  const capture = (event: MouseEvent) => {
    const link = (event.target as HTMLElement).closest('a')
    if (!link) return
    event.preventDefault()
    event.stopPropagation()
    const match = /#(\d+)/.exec(link.textContent ?? '')
    const child = match ? focus.children.find((entry) => entry.card?.number === Number(match[1])) : undefined
    if (child) ctx.select(child.key)
  }

  return (
    <div className="grid h-full min-h-0 grid-cols-[13rem_minmax(0,1fr)]">
      <nav className="overflow-auto border-r border-line p-2 pb-24">
        {parents.map(({ node, depth }) => (
          <button
            key={node.key}
            type="button"
            onClick={() => {
              setFocusKey(node.key)
              ctx.select(node.key)
            }}
            className={cx('flex w-full min-w-0 items-center gap-1.5 rounded px-1.5 py-1 text-left text-sm hover:bg-surface-high/60', node.key === focus.key && 'bg-accent-wash font-medium')}
            style={{ paddingLeft: `${depth * 12 + 6}px` }}
          >
            <span className={cx('size-2 shrink-0 rounded-full', STATE_BAR[node.state])} />
            <span className="truncate">{node.card ? node.title : node.project.name}</span>
            {node.asks.length ? <span className="ml-auto shrink-0 rounded-full bg-caution px-1.5 text-meta font-semibold text-canvas">{node.asks.length}</span> : null}
          </button>
        ))}
      </nav>
      <div className="min-h-0 overflow-auto p-4 pb-24">
        <div className="mb-1 text-xs text-ink-faint">{ancestorsOf(focus.key, index.parentOf).map((node) => node.title).join(' › ')}</div>
        <div className="mb-3 flex items-center gap-2">
          <NodeName node={focus} strong />
          <StateChip state={focus.state} />
          <StackBar node={focus} className="w-40" />
          <CountLabel node={focus} />
        </div>
        <div className="mb-3"><PulseLine node={focus} ctx={ctx} /></div>
        {focus.card && childCards.length ? (
          <div onClickCapture={capture}>
            <WaveGraph projectId={focus.project.id} cards={childCards} concurrency={3} launchedAt={null} />
          </div>
        ) : (
          <EmptyLine className="px-1.5 py-2">Un projet n’a pas de graphe : choisis une carte qui a des enfants.</EmptyLine>
        )}
        <div className="mt-4 flex flex-col gap-1">
          {focus.children.map((child) => (
            <button key={child.key} type="button" onClick={rowClick(ctx, child)} className={cx('flex min-w-0 flex-col gap-0.5 rounded px-2 py-1 text-left hover:bg-surface-high/60', ctx.selected === child.key && 'bg-accent-wash')}>
              <span className="flex min-w-0 items-center gap-2"><NodeName node={child} /><Chips node={child} /><span className="flex-1" /><StateChip state={child.state} /></span>
              <PulseLine node={child} ctx={ctx} />
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ C : le tableau */

function TableList({ roots, ctx }: { roots: TaskNode[]; ctx: Ctx }) {
  const rows: { node: TaskNode; depth: number }[] = []
  const walk = (nodes: TaskNode[], depth: number) => {
    for (const node of nodes) {
      rows.push({ node, depth })
      if (depth < 3) walk(node.children, depth + 1)
    }
  }
  walk(roots, 0)
  const cell = 'px-2 py-1.5 align-top'
  return (
    <div className="h-full overflow-auto pb-24">
      <table className="w-full min-w-[60rem] border-collapse text-sm">
        <thead className="sticky top-0 z-10 bg-canvas text-left text-meta tracking-wide text-ink-faint uppercase">
          <tr className="border-b border-line">
            <th className={cell}>Tâche</th><th className={cell}>État</th><th className={cell}>Avancement</th><th className={cell}>En direct</th>
            <th className={cell}>PR</th><th className={cell}>Attend</th><th className={cell}>Échéance</th><th className={cell}>Coût</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ node, depth }) => (
            <tr
              key={node.key}
              onClick={rowClick(ctx, node)}
              className={cx('cursor-pointer border-b border-line/50 hover:bg-surface-high/50', ctx.selected === node.key && 'bg-accent-wash', !node.card && 'bg-surface/60')}
            >
              <td className={cell} style={{ paddingLeft: `${depth * 16 + 8}px` }}><span className="block max-w-[22rem]"><NodeName node={node} strong={node.children.length > 0} /></span></td>
              <td className={cell}><StateChip state={node.state} /></td>
              <td className={cell}><span className="flex w-28 flex-col gap-1"><StackBar node={node} /><CountLabel node={node} /></span></td>
              <td className={cx(cell, 'max-w-[18rem]')}><PulseLine node={node} ctx={ctx} /></td>
              <td className={cell}>{node.pr ? <PrBadge pr={node.pr} /> : null}</td>
              <td className={cell}>{node.waitingOn.length ? <span className="text-xs text-ink-soft">{node.waitingOn.map((link) => `#${link.number}`).join(', ')}</span> : null}</td>
              <td className={cell}><DueText node={node} /></td>
              <td className={cx(cell, 'text-xs tabular-nums text-ink-faint')}>{node.costUsd ? `${node.costUsd.toFixed(0)} $` : ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/* ------------------------------------------------------------------ D : à toi d'abord */

function MineFirst({ roots, inbox, ctx }: { roots: TaskNode[]; inbox: InboxItem[]; ctx: Ctx }) {
  const leaves: TaskNode[] = []
  const walk = (nodes: TaskNode[]) => nodes.forEach((node) => (node.children.length ? walk(node.children) : node.card && leaves.push(node)))
  walk(roots)
  const working = leaves.filter((node) => node.live.some((session) => session.status === 'running'))
  const parents: TaskNode[] = []
  const walkParents = (nodes: TaskNode[]) => nodes.forEach((node) => {
    if (node.card && node.children.length && node.state !== 'done') parents.push(node)
    walkParents(node.children)
  })
  walkParents(roots)
  const section = (title: string, count: number, body: ReactNode) => (
    <section className="mb-5">
      <h3 className="mb-2 text-sm font-semibold text-ink">{title} <span className="font-normal text-ink-faint">{count}</span></h3>
      {body}
    </section>
  )
  return (
    <div className="h-full overflow-auto p-4 pb-24">
      {section('T’attend', inbox.length, inbox.length ? <AskInbox items={inbox} bare /> : <EmptyLine className="px-1.5">Rien ne t’attend.</EmptyLine>)}
      {section('Travaille en ce moment', working.length, (
        <div className="grid gap-2 sm:grid-cols-2">
          {working.map((node) => (
            <button key={node.key} type="button" onClick={rowClick(ctx, node)} className={cx('flex min-w-0 flex-col gap-1 rounded-lg border border-line bg-surface px-3 py-2 text-left hover:border-line-strong', ctx.selected === node.key && 'border-accent')}>
              <span className="flex min-w-0 items-center gap-2"><NodeName node={node} /><Chips node={node} /></span>
              <PulseLine node={node} ctx={ctx} />
              <span className="flex items-center gap-2"><StackBar node={node} className="flex-1" /><CountLabel node={node} /></span>
            </button>
          ))}
        </div>
      ))}
      {section('Chantiers ouverts', parents.length, (
        <div className="flex flex-col gap-1.5">
          {parents.map((node) => (
            <button key={node.key} type="button" onClick={rowClick(ctx, node)} className={cx('grid grid-cols-[minmax(0,1fr)_12rem] items-center gap-3 rounded px-2 py-1.5 text-left hover:bg-surface-high/60', ctx.selected === node.key && 'bg-accent-wash')}>
              <span className="flex min-w-0 flex-col gap-0.5"><span className="flex min-w-0 items-center gap-2"><NodeName node={node} strong /><DueText node={node} /></span><PulseLine node={node} ctx={ctx} /></span>
              <span className="flex flex-col gap-1"><StackBar node={node} /><CountLabel node={node} /></span>
            </button>
          ))}
        </div>
      ))}
    </div>
  )
}

/* ------------------------------------------------------------------ le détail (Q17) */

function Detail({ node, index, journal, ctx, onClose }: { node: TaskNode; index: ReturnType<typeof indexTree>; journal: JournalEntryDto[]; ctx: Ctx; onClose: () => void }) {
  const navigate = useNavigate()
  const trail = ancestorsOf(node.key, index.parentOf)
  const events = eventsOf(node, journal)
  const pilot = fakePilot(node, ctx.tick)
  const parentEntry = index.parentOf.get(node.key) ?? null
  const parentCard = parentEntry?.card ? parentEntry : null
  const waves = new Map<number, TaskNode[]>()
  for (const child of node.children) waves.set(child.wave, [...(waves.get(child.wave) ?? []), child])
  const h = 'mb-1.5 text-meta font-medium tracking-wide text-ink-faint uppercase'

  return (
    <div className="flex flex-col gap-5 p-4 pb-24">
      <header>
        <div className="flex items-start gap-2">
          <button type="button" onClick={onClose} className="mt-0.5 text-ink-faint lg:hidden" aria-label="Retour"><ArrowLeft size={16} /></button>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap gap-1 text-xs text-ink-faint">
              {trail.map((entry) => (
                <button key={entry.key} type="button" onClick={() => ctx.select(entry.key)} className="hover:text-ink">{entry.title} ›</button>
              ))}
            </div>
            <h2 className="mt-0.5 text-lg leading-snug font-semibold text-ink">
              {node.title} {node.card ? <span className="font-normal text-ink-faint">#{node.card.number}</span> : null}
            </h2>
          </div>
          <button type="button" onClick={onClose} className="hidden text-ink-faint hover:text-ink lg:block" aria-label="Fermer"><X size={16} /></button>
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <StateChip state={node.state} />
          {node.pr ? <PrBadge pr={node.pr} linked /> : null}
          <DueText node={node} />
        </div>
        <div className="mt-2 flex items-center gap-2"><StackBar node={node} className="h-2 flex-1" /><CountLabel node={node} /></div>
        {node.objective ? <p className="mt-3 text-sm text-ink-soft">{node.objective}</p> : null}
        {node.live[0] ? (
          <div className="mt-3">
            <Button size="sm" variant="ghost" icon={<MessageSquare size={14} />} onClick={() => navigate(conversationPath({ id: node.live[0]!.id, projectId: node.project.id }))}>Conversation</Button>
          </div>
        ) : null}
      </header>

      {node.asks.length ? (
        <section>
          <div className={h}>T’attend ({node.asks.length})</div>
          <AskInbox items={node.asks} bare />
        </section>
      ) : null}

      {pilot || node.live.length || parentCard ? (
        <section>
          <div className={h}>Qui travaille</div>
          <div className="flex flex-col gap-1.5">
            <PilotBox node={node} parent={parentCard} ctx={ctx} fake={pilot} />
            {node.live.map((session) => (
              <button
                key={session.id}
                type="button"
                onClick={() => navigate(conversationPath({ id: session.id, projectId: node.project.id }))}
                className="flex min-w-0 flex-col rounded-md border border-line bg-canvas px-2.5 py-1.5 text-left text-sm hover:border-line-strong"
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <AgentIcon agent={session.agent} size={12} decorative />
                  <span className="truncate font-medium">{session.title}</span>
                  <span className={cx('ml-auto shrink-0 text-xs', session.status === 'awaiting_input' ? 'text-caution' : 'text-accent')}>
                    {session.status === 'awaiting_input' ? 't’attend' : 'travaille'}
                  </span>
                </span>
                {session.status === 'running' ? (
                  <span className="flex items-center gap-1 text-xs text-ink-soft">{fakeActivity(session.id, ctx.tick)} <Factice /></span>
                ) : null}
              </button>
            ))}
          </div>
        </section>
      ) : null}

      {node.children.length ? (
        <section>
          <div className={h}>Tâches, dans l’ordre des vagues</div>
          {[...waves.entries()].sort(([a], [b]) => a - b).map(([wave, kids]) => (
            <div key={wave} className="mb-2">
              <div className="text-[10px] tracking-wide text-ink-faint uppercase">vague {wave + 1}</div>
              {kids.map((kid) => (
                <button key={kid.key} type="button" onClick={() => ctx.select(kid.key)} className="flex w-full min-w-0 items-center gap-2 rounded px-1 py-0.5 text-left text-sm hover:bg-surface-high/60">
                  <span className={cx('size-2 shrink-0 rounded-full', STATE_BAR[kid.state])} />
                  <NodeName node={kid} />
                  <Chips node={kid} />
                  <span className="ml-auto"><CountLabel node={kid} /></span>
                </button>
              ))}
            </div>
          ))}
        </section>
      ) : null}

      {node.card ? (
        <section className="rounded-lg border border-line bg-canvas">
          <CardRefContext.Provider value={node.project.id}>
            <CardDetail
              key={node.card.id}
              card={node.card}
              projectId={node.project.id}
              onSelectCard={(number) => {
                const found = [...index.byKey.values()].find((entry) => entry.project.id === node.project.id && entry.card?.number === number)
                if (found) ctx.select(found.key)
              }}
            />
          </CardRefContext.Provider>
        </section>
      ) : null}

      <section>
        <div className={h}>Ce qui vient de se passer</div>
        {events.length ? (
          <ul className="flex flex-col gap-1 text-sm">
            {events.map((entry) => (
              <li key={entry.id} className="flex gap-2">
                <span className="w-20 shrink-0 text-xs tabular-nums text-ink-faint">{relativeDate(entry.at)}</span>
                <span className="min-w-0">
                  {entry.cardNumber !== null ? <span className="text-ink-faint">#{entry.cardNumber} </span> : null}
                  {entry.title}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <EmptyLine className="px-0">Rien ces derniers jours.</EmptyLine>
        )}
      </section>

      <section>
        <div className={h}>Temps et coût</div>
        <div className="flex gap-6 text-sm">
          <div><div className="font-semibold tabular-nums">{node.startedAt ? relativeDate(node.startedAt) : '—'}</div><div className="text-xs text-ink-faint">commencée</div></div>
          <div><div className="font-semibold tabular-nums">{node.sessions.length}</div><div className="text-xs text-ink-faint">sessions</div></div>
          <div><div className="font-semibold tabular-nums">{node.costUsd.toFixed(2)} $</div><div className="text-xs text-ink-faint">coût</div></div>
        </div>
      </section>
    </div>
  )
}

/** La pilote : la session la plus active de la carte elle-même (si elle a des enfants) ou de sa parente. */
function PilotBox({ node, parent, ctx, fake }: { node: TaskNode; parent: TaskNode | null; ctx: Ctx; fake: string | null }) {
  const navigate = useNavigate()
  const owner = node.card && node.children.length ? node : parent
  if (!owner?.card) return null
  const lead = leadSession(sheetSessions(owner.card), ctx.statusOf)
  const status = lead ? ctx.statusOf(lead) : null
  const mine = owner === node
  return (
    <div className="rounded-md border border-accent/40 bg-accent-wash/40 px-2.5 py-1.5 text-sm">
      <div className="flex items-center gap-1.5 font-medium">
        {mine ? 'Pilote de cette carte' : <>Pilote de <span className="truncate">#{owner.card.number} {owner.title}</span></>}
        {lead ? null : <Factice />}
      </div>
      {lead ? (
        <button type="button" onClick={() => navigate(conversationPath({ id: lead.id, projectId: owner.project.id }))} className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-ink-soft hover:text-ink">
          <AgentIcon agent={lead.agent} size={11} decorative />
          <span className="truncate">{lead.title}</span>
          <span className={cx('shrink-0', status === 'awaiting_input' ? 'text-caution' : status === 'running' ? 'text-accent' : 'text-ink-faint')}>
            {status === 'awaiting_input' ? 't’attend' : status === 'running' ? 'travaille' : 'au repos'}
          </span>
          <span className="shrink-0">→ ouvrir</span>
        </button>
      ) : (
        <div className="text-xs text-ink-soft">{fake ?? 'pas encore de session pilote'}</div>
      )}
    </div>
  )
}

/* ------------------------------------------------------------------ la barre des variantes */

function PrototypeSwitcher({ variant, onChange }: { variant: Variant; onChange: (variant: Variant) => void }) {
  const keys = Object.keys(VARIANTS) as Variant[]
  const step = (delta: number) => onChange(keys[(keys.indexOf(variant) + delta + keys.length) % keys.length]!)
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      if (target?.closest('input, textarea, select, [contenteditable]')) return
      if (event.key === 'ArrowLeft') step(-1)
      if (event.key === 'ArrowRight') step(1)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })
  return (
    <div className="fixed bottom-4 left-1/2 z-50 flex -translate-x-1/2 items-center gap-2 rounded-full bg-black px-2 py-1.5 text-sm text-white shadow-lg">
      <button type="button" onClick={() => step(-1)} className="size-7 rounded-full bg-white/15">←</button>
      <span className="min-w-52 text-center">PROTOTYPE v2 · {variant} ({VARIANTS[variant]})</span>
      <button type="button" onClick={() => step(1)} className="size-7 rounded-full bg-white/15">→</button>
    </div>
  )
}
