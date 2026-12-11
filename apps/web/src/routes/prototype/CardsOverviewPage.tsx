import { FileText, ListTree, Network } from 'lucide-react'
import { useMemo, useState, type MouseEvent, type ReactNode } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { Button, EmptyLine, SegmentedControl, cx } from '@solera/ui'
import { CardSheetHost } from '../../components/cards/CardSheetHost'
import { WaveGraph } from '../../components/milestones/WaveGraph'
import { PrBadge } from '../../components/project/PrBadge'
import { useParamWriter } from '../../lib/address'
import { leadSession, sheetSessions, withSheet } from '../../lib/card-sheet'
import { useAllCards } from '../../lib/cards'
import { conversationPath } from '../../lib/conversation-route'
import { useTranslate } from '../../lib/i18n'
import type { InboxItem } from '../../lib/inbox'
import { useLiveCardStatuses } from '../../lib/milestones'
import { usePortfolioLive } from '../../lib/portfolio'
import { ancestorsOf, buildTaskTree, fakePilot, indexTree, type TaskNode, type TaskState } from '../../lib/prototype/task-tree'
import { usePortfolioPullRequests } from '../../lib/pull-requests'
import { requestSummary } from '../../lib/session-request-summary'
import { useInbox } from '../../lib/use-inbox'
import { Avatars, Chips, CountLabel, DueText, Factice, NodeName, StackBar, StateChip, STATE_BAR } from './TravailPrototypePage'

/*
 * PROTOTYPE JETABLE (#352), v6 — la vue d'une carte, la même pour le compte (`/cartes`),
 * un projet (`/cartes/:projet`) et une carte (`/cartes/:projet/:numero`) : l'avancement,
 * le graphe de ses sous-cartes, puis tout ce qui est en cours ou à faire dessous, à
 * toutes les profondeurs. La fiche s'ouvre par-dessus, la conversation au centre.
 */

const GROUPS: { state: TaskState; title: string }[] = [
  { state: 'clarify', title: 'À préciser' },
  { state: 'review', title: 'À vérifier' },
  { state: 'in_progress', title: 'En cours' },
  { state: 'todo', title: 'À faire' },
]

type View = 'list' | 'graph'

export function CardsOverviewPage() {
  const t = useTranslate()
  const navigate = useNavigate()
  const { projectId, number } = useParams()
  const { projects } = usePortfolioLive()
  const { cards } = useAllCards(projects)
  const statusOf = useLiveCardStatuses(cards)
  const inbox = useInbox({ portfolio: true })
  const { data: prs } = usePortfolioPullRequests(true)
  const pullRequests = useMemo(
    () => Object.fromEntries(Object.entries(prs?.projects ?? {}).map(([id, list]) => [id, list.available ? list.pullRequests : []])),
    [prs],
  )
  const roots = useMemo(
    () => buildTaskTree({ projects, cards, inbox, statusOf, pullRequests, showDone: false }),
    [projects, cards, inbox, statusOf, pullRequests],
  )
  const index = useMemo(() => indexTree(roots), [roots])

  const scope: TaskNode | null = useMemo(() => {
    if (!projectId) return null
    const all = [...index.byKey.values()]
    if (number) return all.find((node) => node.project.id === projectId && node.card?.number === Number(number)) ?? null
    return all.find((node) => node.key === `p-${projectId}`) ?? null
  }, [index, projectId, number])

  const hasGraph = Boolean(scope?.card && scope.children.length)
  const [view, setView] = useState<View>('list')
  const write = useParamWriter()

  const askText = (item: InboxItem) => {
    if (item.kind === 'session') return item.request ? requestSummary(item.request, t) : item.tone === 'broken' ? 'en erreur' : 'attend ta réponse'
    if (item.kind === 'light') return item.tone === 'review-pr' ? `PR #${item.number} à relire` : `#${item.number} à vérifier`
    return 'à traiter'
  }

  /** Une carte qui a des cartes s'ouvre ici ; une carte seule, dans sa conversation (ou sa vue, sans session). */
  const open = (node: TaskNode) => {
    if (!node.card) return navigate(`/cartes/${node.project.id}`)
    const lead = leadSession(sheetSessions(node.card), statusOf)
    if (node.children.length === 0 && lead) return navigate(conversationPath({ id: lead.id, projectId: node.project.id }))
    navigate(`/cartes/${node.project.id}/${node.card.number}`)
  }

  const nodes = scope ? [scope] : roots
  const trail = scope ? ancestorsOf(scope.key, index.parentOf) : []
  const descendants: TaskNode[] = []
  const walk = (node: TaskNode) => node.children.forEach((child) => {
    descendants.push(child)
    walk(child)
  })
  nodes.forEach(walk)

  const lead = scope?.card ? leadSession(sheetSessions(scope.card), statusOf) : undefined
  const pilot = scope ? fakePilot(scope, 0) : null
  const total = nodes.reduce((sum, node) => sum + node.total, 0)
  const done = nodes.reduce((sum, node) => sum + node.done, 0)
  const asks = nodes.flatMap((node) => node.asks)
  const running = nodes.reduce((sum, node) => sum + node.live.filter((session) => session.status === 'running').length, 0)

  return (
    <div className="h-full overflow-auto">
      <div className="mx-auto flex max-w-5xl flex-col gap-5 px-4 py-5 pb-24">
        <header>
          <div className="flex flex-wrap gap-1 text-xs text-ink-faint">
            <Link to="/cartes" className="hover:text-ink">Tout ›</Link>
            {trail.map((node) => (
              <Link key={node.key} to={node.card ? `/cartes/${node.project.id}/${node.card.number}` : `/cartes/${node.project.id}`} className="hover:text-ink">{node.title} ›</Link>
            ))}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <h1 className="text-xl font-semibold text-ink">
              {scope ? scope.title : 'Toutes les cartes'} {scope?.card ? <span className="font-normal text-ink-faint">#{scope.card.number}</span> : null}
            </h1>
            {scope ? <StateChip state={scope.state} /> : null}
            {scope?.pr ? <PrBadge pr={scope.pr} linked /> : null}
            {scope ? <DueText node={scope} /> : null}
            <span className="flex-1" />
            {scope?.card ? (
              <Button size="sm" variant="ghost" icon={<FileText size={14} />} onClick={() => write((p) => withSheet(p, scope.card!.number))}>Fiche</Button>
            ) : null}
          </div>
          {scope?.objective ? <p className="mt-1 text-sm text-ink-soft">{scope.objective}</p> : null}
          <div className="mt-3 flex flex-wrap items-center gap-6">
            <div className="flex w-72 flex-col gap-1">
              {scope ? <StackBar node={scope} className="h-2.5" /> : <span className="h-2.5 overflow-hidden rounded-full bg-surface-high"><span className="block h-full bg-positive" style={{ width: `${total ? (done / total) * 100 : 0}%` }} /></span>}
              <span className="text-xs tabular-nums text-ink-faint">{done}/{total} terminées</span>
            </div>
            <Stat value={running} label="sessions qui travaillent" tone="text-accent" />
            <Stat value={asks.length} label="t’attendent" tone={asks.length ? 'text-caution' : undefined} />
            {scope?.costUsd ? <Stat value={`${scope.costUsd.toFixed(0)} $`} label="coût" /> : null}
          </div>
          {scope?.card && scope.children.length ? (
            <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-accent/30 bg-accent-wash/40 px-3 py-2 text-sm">
              <span className="font-medium">Pilote</span>
              {lead ? (
                <Link to={conversationPath({ id: lead.id, projectId: scope.project.id })} className="truncate text-ink-soft hover:text-ink">{lead.title} → ouvrir</Link>
              ) : (
                <>
                  <span className="text-ink-soft">{pilot ?? 'aucune session ne pilote cette carte'}</span>
                  <Factice />
                  <span className="flex-1" />
                  <Button size="sm">Lancer la pilote</Button>
                </>
              )}
            </div>
          ) : null}
        </header>

        {asks.length ? (
          <section>
            <h2 className="mb-1.5 text-sm font-semibold text-ink">T’attend <span className="font-normal text-ink-faint">{asks.length}</span></h2>
            <div className="flex flex-col gap-1">
              {asks.map((item) => {
                const target = item.kind === 'session' ? item.threadPath : item.kind === 'light' ? item.to : null
                return (
                  <button key={item.key} type="button" onClick={() => target && navigate(target)} className="flex min-w-0 items-baseline gap-2 rounded px-2 py-1 text-left text-sm hover:bg-surface-high/60">
                    <span className="shrink-0 font-medium text-ink">{item.kind === 'session' ? item.title : item.kind === 'light' ? item.title : ''}</span>
                    <span className="truncate text-caution">{askText(item)}</span>
                  </button>
                )
              })}
            </div>
          </section>
        ) : null}

        {hasGraph ? (
          <div className="flex items-center gap-2">
            <SegmentedControl<View>
              label="Vue"
              value={view}
              onChange={setView}
              segments={[{ value: 'list', label: 'Par état', icon: <ListTree size={14} /> }, { value: 'graph', label: 'Graphe', icon: <Network size={14} /> }]}
            />
          </div>
        ) : null}

        {hasGraph && view === 'graph' && scope ? (
          <Graph node={scope} onOpen={open} />
        ) : (
          GROUPS.map(({ state, title }) => {
            const list = descendants.filter((node) => node.card && node.state === state)
            if (!list.length) return null
            return (
              <section key={state}>
                <h2 className="mb-1.5 flex items-center gap-2 text-sm font-semibold text-ink">
                  <span className={cx('size-2 rounded-full', STATE_BAR[state])} />
                  {title} <span className="font-normal text-ink-faint">{list.length}</span>
                </h2>
                <div className="flex flex-col">
                  {list.map((node) => <Row key={node.key} node={node} scope={scope} index={index} onOpen={open} onSheet={() => write((p) => withSheet(p, node.card!.number))} />)}
                </div>
              </section>
            )
          })
        )}
        {descendants.length === 0 ? <EmptyLine className="px-1.5">Rien en cours ni à faire ici.</EmptyLine> : null}
      </div>
      {projectId ? <CardSheetHost projectId={projectId} /> : null}
    </div>
  )
}

function Stat({ value, label, tone }: { value: ReactNode; label: string; tone?: string }) {
  return <div><div className={cx('text-xl font-semibold tabular-nums', tone)}>{value}</div><div className="text-xs text-ink-faint">{label}</div></div>
}

function Row({ node, scope, index, onOpen, onSheet }: { node: TaskNode; scope: TaskNode | null; index: ReturnType<typeof indexTree>; onOpen: (node: TaskNode) => void; onSheet: () => void }) {
  const above = new Set(scope ? [scope, ...ancestorsOf(scope.key, index.parentOf)] : [])
  const path = ancestorsOf(node.key, index.parentOf).filter((entry) => !above.has(entry))
  return (
    <div role="button" tabIndex={0} onClick={() => onOpen(node)} className="group/row grid cursor-pointer grid-cols-[minmax(0,1fr)_9rem] items-center gap-3 rounded-md px-2 py-1.5 hover:bg-surface-high/60">
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-1.5">
          {path.length ? <span className="shrink-0 truncate text-xs text-ink-faint">{path.map((entry) => (entry.card ? `#${entry.card.number}` : entry.project.name)).join(' › ')} ›</span> : null}
          <NodeName node={node} strong={node.children.length > 0} />
          <Chips node={node} />
          {node.children.length ? <span className="shrink-0 text-xs text-ink-faint">{node.children.length} sous-cartes</span> : null}
          <span className="flex-1" />
          <DueText node={node} />
          <button
            type="button"
            title="Fiche"
            onClick={(event) => {
              event.stopPropagation()
              onSheet()
            }}
            className="shrink-0 text-ink-faint opacity-0 group-hover/row:opacity-100 hover:text-ink"
          >
            <FileText size={14} />
          </button>
        </span>
        {node.live.length || node.asks.length ? (
          <span className="flex min-w-0 items-center gap-2 text-xs text-ink-soft">
            <Avatars node={node} />
            {node.asks.length ? <span className="text-caution">{node.asks.length} t’attend</span> : null}
          </span>
        ) : null}
      </span>
      <span className="flex flex-col gap-1"><StackBar node={node} /><CountLabel node={node} /></span>
    </div>
  )
}

function Graph({ node, onOpen }: { node: TaskNode; onOpen: (node: TaskNode) => void }) {
  const cards = node.children.flatMap((child) => (child.card ? [child.card] : []))
  const capture = (event: MouseEvent) => {
    const link = (event.target as HTMLElement).closest('a')
    if (!link) return
    event.preventDefault()
    event.stopPropagation()
    const match = /#(\d+)/.exec(link.textContent ?? '')
    const child = match ? node.children.find((entry) => entry.card?.number === Number(match[1])) : undefined
    if (child) onOpen(child)
  }
  return (
    <div onClickCapture={capture} className="rounded-lg border border-line p-3">
      <WaveGraph projectId={node.project.id} cards={cards} concurrency={3} launchedAt={null} />
    </div>
  )
}
