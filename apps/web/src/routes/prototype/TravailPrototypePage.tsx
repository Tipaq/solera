import { ChevronDown, ChevronRight, ExternalLink, MessageSquare } from 'lucide-react'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { Badge, Button, EmptyLine, SegmentedControl, cx } from '@solera/ui'
import { AgentIcon } from '../../components/AgentIcon'
import { AskInbox } from '../../components/inbox/AskInbox'
import { ProjectPip } from '../../components/places/ProjectPip'
import { useParamWriter } from '../../lib/address'
import { withPortfolioSheet } from '../../lib/card-sheet'
import { useAllCards } from '../../lib/cards'
import { conversationPath } from '../../lib/conversation-route'
import { relativeDate } from '../../lib/dates'
import { useLiveCardStatuses } from '../../lib/milestones'
import { usePortfolioLive } from '../../lib/portfolio'
import { ancestorsOf, buildTaskTree, indexTree, type TaskNode, type TaskState } from '../../lib/prototype/task-tree'
import { useInbox } from '../../lib/use-inbox'

/*
 * PROTOTYPE JETABLE (#352) — « Travail » en un seul écran : l'arbre de toutes les
 * tâches, de tous les projets, en direct. Trois variantes sur la même route,
 * `?variant=A|B|C`, avec la barre du bas ou ← →. Données réelles, lecture seule ; la
 * fiche d'une tâche est la vraie (`?fiche=`), la conversation aussi.
 */

const VARIANTS = { A: 'L’arbre', B: 'Le cockpit', C: 'Les colonnes' } as const
type Variant = keyof typeof VARIANTS

const STATE_LABEL: Record<TaskState, string> = {
  todo: 'À faire', clarify: 'À préciser', in_progress: 'En cours', review: 'À vérifier', done: 'Terminé',
}
const STATE_BAR: Record<TaskState, string> = {
  done: 'bg-positive', review: 'bg-accent/60', in_progress: 'bg-accent', clarify: 'bg-caution', todo: 'bg-transparent',
}
const STATE_TEXT: Record<TaskState, string> = {
  done: 'text-positive', review: 'text-accent', in_progress: 'text-accent', clarify: 'text-caution', todo: 'text-ink-faint',
}

type Filter = 'all' | 'mine'

export function TravailPrototypePage() {
  const [params, setParams] = useSearchParams()
  const variant: Variant = (params.get('variant') as Variant) in VARIANTS ? (params.get('variant') as Variant) : 'A'
  const setVariant = (next: Variant) => {
    const copy = new URLSearchParams(params)
    copy.set('variant', next)
    setParams(copy, { replace: true })
  }

  const { projects, live } = usePortfolioLive()
  const { cards } = useAllCards(projects)
  const statusOf = useLiveCardStatuses(cards)
  const inbox = useInbox({ portfolio: true })
  const [filter, setFilter] = useState<Filter>('all')
  const [showDone, setShowDone] = useState(false)

  const roots = useMemo(() => buildTaskTree(projects, cards, inbox, statusOf, { showDone }), [projects, cards, inbox, statusOf, showDone])
  const shown = useMemo(() => (filter === 'mine' ? prune(roots) : roots), [roots, filter])
  const index = useMemo(() => indexTree(roots), [roots])
  const running = live.filter((entry) => entry.running).length

  const write = useParamWriter()
  const openSheet = (node: TaskNode) => {
    if (node.card) write((p) => withPortfolioSheet(p, { projectId: node.project.id, number: node.card!.number }))
  }

  const toolbar = (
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
  )

  return (
    <div className="flex h-full min-h-0 flex-col">
      {toolbar}
      <div className="min-h-0 flex-1">
        {variant === 'A' ? <TreeVariant roots={shown} inbox={inbox} onOpen={openSheet} /> : null}
        {variant === 'B' ? <CockpitVariant roots={shown} index={index} onOpen={openSheet} /> : null}
        {variant === 'C' ? <ColumnsVariant roots={shown} index={index} onOpen={openSheet} /> : null}
      </div>
      <PrototypeSwitcher variant={variant} onChange={setVariant} />
    </div>
  )
}

/** « À moi » : seules les branches qui mènent à quelque chose qui t'attend. */
function prune(nodes: TaskNode[]): TaskNode[] {
  return nodes.filter((node) => node.asks.length > 0).map((node) => ({ ...node, children: prune(node.children) }))
}

/* ------------------------------------------------------------------ morceaux communs */

function StackBar({ node, className }: { node: TaskNode; className?: string }) {
  if (node.children.length === 0 && node.card) {
    if (node.total === 0) return <span className={cx('block h-1.5 rounded-full bg-surface-high', className)} />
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

function CountLabel({ node }: { node: TaskNode }) {
  const leaf = node.children.length === 0 && node.card
  return (
    <span className="text-xs tabular-nums text-ink-faint">
      {node.done}/{node.total} {leaf ? 'sous-tâches' : 'tâches'}
    </span>
  )
}

function StateChip({ state }: { state: TaskState }) {
  return <span className={cx('rounded bg-surface-high px-1.5 py-px text-meta font-medium', STATE_TEXT[state])}>{STATE_LABEL[state]}</span>
}

function AsksBadge({ node }: { node: TaskNode }) {
  if (node.asks.length === 0) return null
  return <Badge tone="caution">{node.asks.length} t’attend</Badge>
}

/** Qui travaille, en direct : un avatar par session, l'anneau ambre pour celle qui t'attend. */
function LiveLine({ node, compact = false }: { node: TaskNode; compact?: boolean }) {
  const navigate = useNavigate()
  if (node.live.length === 0) return null
  const waiting = node.live.filter((session) => session.status === 'awaiting_input').length
  const working = node.live.length - waiting
  const leaf = node.children.length === 0
  return (
    <span className="flex min-w-0 items-center gap-2 text-xs text-ink-soft">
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
            className={cx(
              'relative flex size-5 items-center justify-center rounded-full bg-canvas ring-2',
              session.status === 'awaiting_input' ? 'ring-caution' : 'ring-accent/60',
            )}
          >
            <AgentIcon agent={session.agent} size={11} decorative />
            {session.status === 'running' ? <span aria-hidden className="absolute -top-0.5 -right-0.5 size-1.5 animate-pulse rounded-full bg-accent" /> : null}
          </button>
        ))}
      </span>
      {compact ? null : (
        <span className="truncate">
          {leaf
            ? node.live.map((session) => `${session.title} · ${session.status === 'awaiting_input' ? 't’attend' : 'travaille'}`).join(' — ')
            : [working ? `${working} travaille${working > 1 ? 'nt' : ''}` : null, waiting ? `${waiting} t’attend` : null].filter(Boolean).join(' · ')}
        </span>
      )}
    </span>
  )
}

function DueText({ node }: { node: TaskNode }) {
  if (node.dueAt === null) return null
  return <span className={cx('text-xs tabular-nums', node.late ? 'font-medium text-critical' : 'text-ink-faint')}>{node.late ? 'en retard · ' : ''}{relativeDate(node.dueAt)}</span>
}

function NodeTitle({ node }: { node: TaskNode }) {
  if (!node.card) return <ProjectPip project={node.project} plain className="font-semibold text-ink" />
  return (
    <span className="flex min-w-0 items-baseline gap-1.5">
      <span className="truncate text-ink">{node.title}</span>
      <span className="shrink-0 text-xs tabular-nums text-ink-faint">#{node.card.number}</span>
    </span>
  )
}

/* ------------------------------------------------------------------ A : l'arbre */

function TreeVariant({ roots, inbox, onOpen }: { roots: TaskNode[]; inbox: ReturnType<typeof useInbox>; onOpen: (node: TaskNode) => void }) {
  const [open, setOpen] = useState<Set<string>>(() => new Set(roots.flatMap((root) => [root.key, ...root.children.filter((child) => child.asks.length > 0 || child.live.length > 0).map((child) => child.key)])))
  const [asksOpen, setAsksOpen] = useState(false)
  const toggle = (key: string) => setOpen((current) => {
    const next = new Set(current)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    return next
  })

  const row = (node: TaskNode, depth: number): ReactNode => {
    const expandable = node.children.length > 0
    const isOpen = open.has(node.key)
    return (
      <div key={node.key}>
        <div
          role="button"
          tabIndex={0}
          onClick={() => (node.card ? onOpen(node) : toggle(node.key))}
          className={cx(
            'grid cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-center gap-3 rounded-md py-1.5 pr-2 hover:bg-surface-high/60 sm:grid-cols-[minmax(0,1fr)_6.5rem_9rem_6rem]',
            !node.card && 'mt-3',
          )}
          style={{ paddingLeft: `${depth * 20 + 4}px` }}
        >
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="flex min-w-0 items-center gap-1.5">
              <button
                type="button"
                aria-label={isOpen ? 'Replier' : 'Déplier'}
                onClick={(event) => {
                  event.stopPropagation()
                  toggle(node.key)
                }}
                className={cx('flex size-5 shrink-0 items-center justify-center text-ink-faint', !expandable && 'invisible')}
              >
                {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              </button>
              <NodeTitle node={node} />
              <AsksBadge node={node} />
            </span>
            <span className="pl-6"><LiveLine node={node} /></span>
          </span>
          <span><StateChip state={node.state} /></span>
          <span className="hidden flex-col gap-1 sm:flex"><StackBar node={node} /><CountLabel node={node} /></span>
          <span className="hidden text-right sm:block"><DueText node={node} /></span>
        </div>
        {expandable && isOpen ? node.children.map((child) => row(child, depth + 1)) : null}
      </div>
    )
  }

  return (
    <div className="h-full overflow-auto px-4 pb-24">
      {inbox.length > 0 ? (
        <div className="mt-3 rounded-lg border border-caution/40 bg-caution/10 px-3 py-2">
          <button type="button" onClick={() => setAsksOpen(!asksOpen)} className="flex w-full items-center gap-2 text-sm font-medium text-ink">
            {asksOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />} {inbox.length} choses t’attendent
            <span className="font-normal text-ink-faint">— répondre ici, ou les retrouver dans l’arbre</span>
          </button>
          {asksOpen ? <AskInbox items={inbox} bare className="mt-2" /> : null}
        </div>
      ) : null}
      {roots.length === 0 ? <EmptyLine className="px-1.5 py-4">Rien à montrer.</EmptyLine> : roots.map((root) => row(root, 0))}
    </div>
  )
}

/* ------------------------------------------------------------------ B : le cockpit */

function CockpitVariant({ roots, index, onOpen }: { roots: TaskNode[]; index: ReturnType<typeof indexTree>; onOpen: (node: TaskNode) => void }) {
  const [focusKey, setFocusKey] = useState<string | null>(null)
  const focus = (focusKey && index.byKey.get(focusKey)) || roots[0]
  if (!focus) return <EmptyLine className="px-4 py-4">Rien à montrer.</EmptyLine>
  const trail = ancestorsOf(focus.key, index.parentOf)

  const nav = (nodes: TaskNode[], depth: number): ReactNode =>
    nodes.filter((node) => node.children.length > 0).map((node) => (
      <div key={node.key}>
        <button
          type="button"
          onClick={() => setFocusKey(node.key)}
          className={cx('flex w-full min-w-0 items-center gap-1.5 rounded px-1.5 py-1 text-left text-sm hover:bg-surface-high/60', node.key === focus.key && 'bg-accent-wash font-medium')}
          style={{ paddingLeft: `${depth * 12 + 6}px` }}
        >
          <span className={cx('size-2 shrink-0 rounded-full', STATE_BAR[node.state === 'todo' ? 'clarify' : node.state])} />
          <span className="truncate">{node.card ? node.title : node.project.name}</span>
          {node.asks.length ? <span className="ml-auto shrink-0 rounded-full bg-caution px-1.5 text-meta font-semibold text-canvas">{node.asks.length}</span> : null}
        </button>
        {nav(node.children, depth + 1)}
      </div>
    ))

  const stat = (value: ReactNode, label: string, tone?: string) => (
    <div><div className={cx('text-xl font-semibold tabular-nums', tone)}>{value}</div><div className="text-xs text-ink-faint">{label}</div></div>
  )

  return (
    <div className="grid h-full min-h-0 grid-cols-1 lg:grid-cols-[15rem_minmax(0,1fr)_22rem]">
      <nav className="hidden overflow-auto border-r border-line p-2 lg:block">{nav(roots, 0)}</nav>
      <main className="min-h-0 overflow-auto p-4 pb-24">
        <div className="mb-2 flex flex-wrap items-center gap-1 text-xs text-ink-faint">
          {trail.map((node) => (
            <button key={node.key} type="button" onClick={() => setFocusKey(node.key)} className="hover:text-ink">{node.card ? node.title : node.project.name} ›</button>
          ))}
        </div>
        <section className="mb-4 rounded-lg border border-line bg-surface p-4">
          <div className="flex items-center gap-2">
            <h2 className="text-lg font-semibold text-ink">{focus.card ? focus.title : focus.project.name}</h2>
            {focus.card ? <span className="text-sm text-ink-faint">#{focus.card.number}</span> : null}
            <StateChip state={focus.state} />
            <span className="flex-1" />
            {focus.card ? <Button size="sm" variant="ghost" icon={<ExternalLink size={14} />} onClick={() => onOpen(focus)}>Fiche</Button> : null}
          </div>
          <StackBar node={focus} className="mt-3 h-2.5" />
          <div className="mt-3 flex flex-wrap gap-6">
            {stat(`${focus.done}/${focus.total}`, 'terminées')}
            {stat(focus.live.filter((s) => s.status === 'running').length, 'sessions qui travaillent', 'text-accent')}
            {stat(focus.byState.review, 'à vérifier')}
            {stat(focus.asks.length, 't’attendent', focus.asks.length ? 'text-caution' : undefined)}
            {focus.dueAt !== null ? stat(<DueText node={focus} />, 'échéance') : null}
          </div>
          {focus.live.length ? <div className="mt-3"><LiveLine node={focus} /></div> : null}
        </section>
        <div className="flex flex-col gap-2">
          {focus.children.map((child) => (
            <button
              key={child.key}
              type="button"
              onClick={() => (child.children.length > 0 ? setFocusKey(child.key) : onOpen(child))}
              className={cx('grid grid-cols-[minmax(0,1fr)_10rem] items-center gap-3 rounded-lg border border-line border-l-4 bg-surface px-3 py-2 text-left hover:border-line-strong',
                child.state === 'done' ? 'border-l-positive' : child.state === 'clarify' ? 'border-l-caution' : child.state === 'todo' ? 'border-l-line-strong' : 'border-l-accent')}
            >
              <span className="flex min-w-0 flex-col gap-1">
                <span className="flex min-w-0 items-center gap-2"><NodeTitle node={child} /><AsksBadge node={child} />{child.children.length ? <span className="text-xs text-ink-faint">› zoomer</span> : null}</span>
                <LiveLine node={child} />
              </span>
              <span className="flex flex-col gap-1"><StateChip state={child.state} /><StackBar node={child} /><CountLabel node={child} /></span>
            </button>
          ))}
          {focus.children.length === 0 ? <EmptyLine className="px-1.5 py-2">Pas de sous-tâche ouverte.</EmptyLine> : null}
        </div>
      </main>
      <aside className="min-h-0 overflow-auto border-t border-line p-3 pb-24 lg:border-t-0 lg:border-l">
        <h3 className="mb-2 text-sm font-semibold text-ink">À toi d’agir <span className="font-normal text-ink-faint">dans « {focus.card ? focus.title : focus.project.name} »</span></h3>
        {focus.asks.length ? <AskInbox items={focus.asks} bare /> : <EmptyLine className="px-1.5 py-2">Rien ne t’attend ici.</EmptyLine>}
      </aside>
    </div>
  )
}

/* ------------------------------------------------------------------ C : les colonnes */

function ColumnsVariant({ roots, index, onOpen }: { roots: TaskNode[]; index: ReturnType<typeof indexTree>; onOpen: (node: TaskNode) => void }) {
  const [path, setPath] = useState<string[]>(() => (roots[0] ? [roots[0].key] : []))
  const columns: { title: string; nodes: TaskNode[]; selected: string | undefined }[] = [{ title: 'Projets', nodes: roots, selected: path[0] }]
  for (let i = 0; i < path.length; i++) {
    const node = index.byKey.get(path[i]!)
    if (!node || node.children.length === 0) break
    columns.push({ title: node.card ? node.title : node.project.name, nodes: node.children, selected: path[i + 1] })
  }
  const last = path.length ? index.byKey.get(path[path.length - 1]!) : undefined

  return (
    <div className="flex h-full min-h-0 overflow-x-auto">
      {columns.map((column, depth) => (
        <div key={depth} className="w-64 shrink-0 overflow-auto border-r border-line pb-24">
          <div className="sticky top-0 border-b border-line bg-canvas px-3 py-2 text-meta font-medium tracking-wide text-ink-faint uppercase">{column.title}</div>
          {column.nodes.map((node) => (
            <button
              key={node.key}
              type="button"
              onClick={() => setPath([...path.slice(0, depth), node.key])}
              className={cx('flex w-full flex-col gap-1 border-b border-line/60 px-3 py-2 text-left hover:bg-surface-high/50', column.selected === node.key && 'bg-accent-wash')}
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <span className={cx('size-2 shrink-0 rounded-full', STATE_BAR[node.state === 'todo' ? 'clarify' : node.state], node.state === 'todo' && 'bg-line-strong')} />
                <span className="min-w-0 flex-1 truncate text-sm">{node.card ? node.title : node.project.name}</span>
                {node.asks.length ? <span className="shrink-0 rounded-full bg-caution px-1.5 text-meta font-semibold text-canvas">{node.asks.length}</span> : null}
                {node.children.length ? <ChevronRight size={14} className="shrink-0 text-ink-faint" /> : null}
              </span>
              <StackBar node={node} />
              <LiveLine node={node} compact />
            </button>
          ))}
        </div>
      ))}
      <div className="min-w-[22rem] flex-1 overflow-auto p-4 pb-24">
        {last ? (
          <>
            <div className="text-xs text-ink-faint">{ancestorsOf(last.key, index.parentOf).map((node) => (node.card ? node.title : node.project.name)).join(' › ')}</div>
            <div className="mt-1 flex items-center gap-2">
              <h2 className="text-lg font-semibold text-ink">{last.card ? last.title : last.project.name}</h2>
              <StateChip state={last.state} />
            </div>
            <StackBar node={last} className="mt-2 h-2" />
            <div className="mt-1"><CountLabel node={last} /> <DueText node={last} /></div>
            {last.live.length ? (
              <div className="mt-4">
                <div className="mb-1 text-meta font-medium tracking-wide text-ink-faint uppercase">Qui travaille</div>
                <LiveLine node={last} />
              </div>
            ) : null}
            <div className="mt-4">
              <div className="mb-1 text-meta font-medium tracking-wide text-ink-faint uppercase">À toi d’agir</div>
              {last.asks.length ? <AskInbox items={last.asks} bare /> : <EmptyLine className="px-1.5 py-2">Rien ne t’attend ici.</EmptyLine>}
            </div>
            {last.card ? (
              <div className="mt-4 flex gap-2">
                <Button size="sm" icon={<ExternalLink size={14} />} onClick={() => onOpen(last)}>Ouvrir la fiche</Button>
                {last.live[0] ? <ConversationButton node={last} /> : null}
              </div>
            ) : null}
          </>
        ) : null}
      </div>
    </div>
  )
}

function ConversationButton({ node }: { node: TaskNode }) {
  const navigate = useNavigate()
  const session = node.live[0]!
  return <Button size="sm" variant="ghost" icon={<MessageSquare size={14} />} onClick={() => navigate(conversationPath({ id: session.id, projectId: node.project.id }))}>Conversation</Button>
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
      <span className="min-w-48 text-center">PROTOTYPE · {variant} ({VARIANTS[variant]})</span>
      <button type="button" onClick={() => step(1)} className="size-7 rounded-full bg-white/15">→</button>
    </div>
  )
}
