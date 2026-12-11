import { ArrowLeft, ArrowUpRight, ChevronDown, Eye, GitMerge, Plus, RotateCcw, Settings, Zap, ChevronRight, MoreHorizontal, PanelRightClose, PanelRightOpen, Pencil, Play, Trash2 } from 'lucide-react'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { Button, EmptyLine, IconButton, Menu, MenuItem, ProgressRing, cx } from '@solera/ui'
import { HeaderBand } from '../../components/HeaderBand'
import { AgentIcon } from '../../components/AgentIcon'
import { Markdown } from '../../components/chat/Markdown'
import { WaveGraph } from '../../components/milestones/WaveGraph'
import { CardSheetHost } from '../../components/cards/CardSheetHost'
import { CardAttachments } from '../../components/board/CardAttachments'
import { CardBlocks } from '../../components/board/CardBlocks'
import { CardChildren, CardDue, CardParent } from '../../components/board/CardMeta'
import { CardDuplicateOf, CardRelated } from '../../components/board/CardRelations'
import { CardRefContext } from '../../lib/card-refs'
import { formatDay } from '../../lib/format'
import { PrBadge } from '../../components/project/PrBadge'
import { ProjectPip } from '../../components/places/ProjectPip'
import { leadSession, sheetSessions } from '../../lib/card-sheet'
import type { StatusOf } from '../../lib/card-state'
import { useAllCards, useCardNotes, useDeleteCard, useMoveCard, useToggleSubtask, useUpdateCard } from '../../lib/cards'
import { useAllConversations } from '../../lib/conversations'
import { conversationPath } from '../../lib/conversation-route'
import { newSessionHref } from '../../lib/hrefs'
import type { InboxItem } from '../../lib/inbox'
import { useLiveCardStatuses } from '../../lib/milestones'
import { usePortfolioLive } from '../../lib/portfolio'
import { ancestorsOf, buildTaskTree, fakeActivity, indexTree, type TaskNode, type TaskState } from '../../lib/prototype/task-tree'
import { usePortfolioPullRequests } from '../../lib/pull-requests'
import { useTranslate } from '../../lib/i18n'
import { requestSummary } from '../../lib/session-request-summary'
import { useInbox } from '../../lib/use-inbox'
import { ProjectSummaryCard } from '../../components/portfolio/ProjectSummaryCard'
import { codeSessionOf } from '../../lib/code-data'
import { useJournal } from '../../lib/journal'
import { usePortfolioActiveMilestones } from '../../lib/milestones'
import { projectSummaries } from '../../lib/portfolio-overview'
import { CountLabel, DueText, StackBar, StateChip, STATE_BAR } from './TravailPrototypePage'

/*
 * PROTOTYPE JETABLE (#352), v7 — la vue globale (`/cartes`, `/cartes/:projet`) et la
 * vue d'une carte mère (`/cartes/:projet/:n`).
 *
 * Globale : quatre blocs d'abord — ce qui t'attend (compté par type), ce qui bouge, ce
 * qui est prêt à partir — puis l'avancement par chantier, en trois rangements au choix
 * (`?rangement=A|B|C`). Carte mère : le graphe tout de suite, puis ses sous-cartes avec
 * leur session et le geste qui les fait avancer.
 */

const STATE_SHORT: Record<TaskState, string> = { clarify: 'à préciser', in_progress: 'en cours', review: 'à vérifier', todo: 'à faire', done: 'finies' }

interface Data {
  roots: TaskNode[]
  index: ReturnType<typeof indexTree>
  statusOf: StatusOf
  usage: Map<string, { tokens: number; createdAt: number; updatedAt: number }>
}

const compact = (value: number) =>
  value >= 1_000_000 ? `${(value / 1_000_000).toFixed(1).replace('.', ',')} M` : value >= 1000 ? `${Math.round(value / 1000)} k` : String(value)
const relativeShort = (at: number) => {
  const minutes = (Date.now() - at) / 60_000
  if (minutes < 60) return `il y a ${Math.max(1, Math.round(minutes))} min`
  if (minutes < 60 * 48) return `il y a ${Math.round(minutes / 60)} h`
  return `il y a ${Math.round(minutes / 1440)} j`
}
const span = (ms: number) => {
  const hours = ms / 3_600_000
  if (hours < 1) return `${Math.max(1, Math.round(ms / 60_000))} min`
  if (hours < 48) return `${Math.round(hours)} h`
  return `${Math.round(hours / 24)} j`
}

export function CardsOverviewPage() {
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
  // La vue d'une carte montre aussi ses sous-cartes finies ; la vue globale, non.
  const showDone = Boolean(number)
  const roots = useMemo(() => buildTaskTree({ projects, cards, inbox, statusOf, pullRequests, showDone }), [projects, cards, inbox, statusOf, pullRequests, showDone])
  const index = useMemo(() => indexTree(roots), [roots])
  const { data: conversations } = useAllConversations()
  const usage = useMemo(
    () => new Map((conversations ?? []).map((entry) => [entry.id, { tokens: entry.inputTokens + entry.outputTokens, createdAt: entry.createdAt, updatedAt: entry.updatedAt }])),
    [conversations],
  )
  const data: Data = { roots, index, statusOf, usage }

  const scope = useMemo(() => {
    if (!projectId) return null
    const all = [...index.byKey.values()]
    if (number) return all.find((node) => node.project.id === projectId && node.card?.number === Number(number)) ?? null
    return all.find((node) => node.key === `p-${projectId}`) ?? null
  }, [index, projectId, number])

  return (
    <div className="h-full overflow-auto">
      {scope?.card ? <CardPage node={scope} data={data} /> : scope ? <GlobalView scope={scope} data={data} /> : <ProjectsHome data={data} />}
      {projectId ? <CardSheetHost projectId={projectId} /> : null}
    </div>
  )
}

/* ------------------------------------------------------------------ morceaux */

function flatten(nodes: TaskNode[]): TaskNode[] {
  return nodes.flatMap((node) => [node, ...flatten(node.children)])
}

/** Les demandes, rangées par ce qu'elles te demandent de faire. */
function askKind(item: InboxItem): string {
  if (item.kind === 'session') {
    if (item.tone === 'broken') return 'en erreur'
    switch (item.request?.kind) {
      case 'permission': return 'à autoriser'
      case 'decision': return 'à décider'
      case 'plan': return 'plan à valider'
      default: return 'à répondre'
    }
  }
  if (item.kind === 'light') return item.tone === 'review-pr' ? 'PR à relire' : 'à vérifier'
  return 'à traiter'
}

interface AskAction { label: string; primary?: boolean; run: () => void }

/** Ce qu'une demande est, en clair, et les gestes qui y répondent là où il faut. */
function useAskDescribe(data: Data) {
  const t = useTranslate()
  const navigate = useNavigate()
  const move = useMoveCard()
  return (item: InboxItem): { text: string; actions: AskAction[] } => {
    if (item.kind === 'session') {
      if (item.tone === 'broken') return { text: `La session « ${item.title} » est en erreur`, actions: [{ label: 'Ouvrir la session', primary: true, run: () => navigate(item.threadPath) }] }
      const what = item.request ? requestSummary(item.request, t) : 'attend ta réponse'
      return { text: `« ${item.title} » ${askKind(item)} : ${what}`, actions: [{ label: askKind(item) === 'à autoriser' ? 'Autoriser…' : 'Répondre', primary: true, run: () => navigate(item.threadPath) }] }
    }
    if (item.kind === 'light' && item.tone === 'review-pr') {
      return { text: `PR #${item.number} à relire : ${item.title}`, actions: [{ label: 'Relire la PR', primary: true, run: () => window.open(item.to, '_blank') }] }
    }
    if (item.kind === 'light') {
      const node = [...data.index.byKey.values()].find((entry) => entry.project.id === item.projectId && entry.card?.number === item.number)
      const pr = node?.pr
      const prText = pr ? ` — sa PR #${pr.number} est ${pr.state === 'merged' ? 'fusionnée' : pr.state === 'ready' ? 'prête' : pr.state === 'failing' ? 'en échec' : 'ouverte'}` : ''
      const actions: AskAction[] = []
      if (node?.card) actions.push({ label: 'Valider (terminée)', primary: true, run: () => move.mutate({ id: node.card!.id, projectId: node.project.id, column: 'done' }) })
      if (pr && pr.state !== 'merged') actions.push({ label: 'Voir la PR', run: () => window.open(pr.url, '_blank') })
      if (node) actions.push({ label: 'Voir la carte', run: () => navigate(viewOf(node)) })
      return { text: `#${item.number} ${item.title} est à vérifier${prText}`, actions }
    }
    return { text: 'Demande à traiter', actions: [] }
  }
}

function AskLine({ item, data }: { item: InboxItem; data: Data }) {
  const describe = useAskDescribe(data)
  const { text, actions } = describe(item)
  return (
    <li className="flex min-w-0 flex-wrap items-center gap-2 rounded-md px-1.5 py-1 hover:bg-surface-high/50">
      <span className="min-w-0 flex-1 text-sm text-ink-soft">{text}</span>
      {actions.map((action) => <Button key={action.label} size="sm" variant="ghost" onClick={action.run}>{action.label}</Button>)}
    </li>
  )
}



function StateCounts({ node }: { node: TaskNode }) {
  const order: TaskState[] = ['in_progress', 'review', 'clarify', 'todo']
  return (
    <span className="flex flex-wrap items-center gap-2 text-xs text-ink-soft">
      {order.map((state) =>
        node.byState[state] ? (
          <span key={state} className="flex items-center gap-1 whitespace-nowrap">
            <span className={cx('size-1.5 rounded-full', STATE_BAR[state])} />
            <span className="tabular-nums">{node.byState[state]}</span> {STATE_SHORT[state]}
          </span>
        ) : null,
      )}
    </span>
  )
}


const viewOf = (node: TaskNode) => (node.card ? `/cartes/${node.project.id}/${node.card.number}` : `/cartes/${node.project.id}`)

/* ------------------------------------------------------------------ vue globale */


const isActive = (node: TaskNode) => node.asks.length > 0 || node.live.length > 0 || node.byState.in_progress > 0 || node.byState.review > 0 || node.state === 'in_progress' || node.state === 'review'
const isReady = (node: TaskNode) => flatten([node]).some((entry) => entry.card && entry.children.length === 0 && entry.state === 'todo' && entry.waitingOn.length === 0 && entry.live.length === 0)

type FilterKey = 'all' | 'asks' | 'live' | 'ready' | 'blocked'
const FILTERS: { key: FilterKey; label: string; test: (node: TaskNode) => boolean }[] = [
  { key: 'all', label: 'Tout', test: () => true },
  { key: 'asks', label: 'T’attend', test: (node) => node.asks.length > 0 },
  { key: 'live', label: 'Travaille', test: (node) => node.live.some((session) => session.status === 'running') },
  { key: 'ready', label: 'Prêtes', test: isReady },
  { key: 'blocked', label: 'Bloquées', test: (node) => flatten([node]).some((entry) => entry.waitingOn.length > 0) },
]

/** Une carte, ou l'une de ses sous-cartes, répond-elle à la recherche ? */
function matches(node: TaskNode, query: string): boolean {
  const q = query.trim().toLowerCase().replace(/^#/, '')
  if (!q) return true
  return flatten([node]).some((entry) => entry.title.toLowerCase().includes(q) || String(entry.card?.number ?? '') === q)
}

/** Les chantiers par activité : ce qui bouge d'abord, déplié ; le reste replié. */
function bucket(nodes: TaskNode[]): { key: string; title: string; nodes: TaskNode[]; open: boolean }[] {
  const mothers = nodes.filter((node) => node.children.length > 0)
  const singles = nodes.filter((node) => node.children.length === 0)
  const active = mothers.filter(isActive)
  const ready = mothers.filter((node) => !isActive(node) && isReady(node))
  const rest = mothers.filter((node) => !isActive(node) && !isReady(node))
  return [
    { key: 'active', title: 'Actifs', nodes: active, open: true },
    { key: 'ready', title: 'Prêts à partir', nodes: ready, open: false },
    { key: 'rest', title: 'Bloqués ou en attente', nodes: rest, open: false },
    { key: 'singles', title: 'Cartes seules', nodes: singles, open: false },
  ].filter((group) => group.nodes.length > 0)
}

function Group({ title, count, startOpen, children }: { title: string; count: number; startOpen: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(startOpen)
  // Une recherche ou un filtre déplie tout ; on peut ensuite replier à la main.
  useEffect(() => setOpen(startOpen), [startOpen])
  const shown = open
  return (
    <div className="flex flex-col gap-1.5">
      <button type="button" onClick={() => setOpen(!shown)} className="flex items-center gap-1.5 self-start text-xs font-medium text-ink-soft hover:text-ink">
        {shown ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        {title} <span className="tabular-nums text-ink-faint">{count}</span>
      </button>
      {shown ? children : null}
    </div>
  )
}

/**
 * Au-dessus des projets : ce qui t'attend et ce qui tourne partout, puis une carte par
 * projet (celles de l'Aperçu du portefeuille) ; un clic entre dans le projet.
 */
function ProjectsHome({ data }: { data: Data }) {
  const { projects: visible, live } = usePortfolioLive()
  const runsByProject = usePortfolioActiveMilestones()
  const runs = useMemo(() => [...runsByProject.values()].flat(), [runsByProject])
  const { cards } = useAllCards(visible)
  const { data: journal } = useJournal(undefined)
  const summaries = useMemo(
    () =>
      projectSummaries({
        projects: visible,
        cards,
        runs,
        sessions: live.map(codeSessionOf).flatMap((session) => (session.projectId ? [{ projectId: session.projectId, tone: session.tone }] : [])),
        events: journal?.entries ?? [],
      }),
    [visible, cards, runs, live, journal],
  )
  const [asksOpen, setAsksOpen] = useState(false)
  const asks = data.roots.flatMap((node) => node.asks)
  const moving = flatten(data.roots).filter((node) => node.card && node.children.length === 0).flatMap((node) => node.live.map((session) => ({ node, session })))
  return (
    <div className="flex flex-col pb-24">
      <HeaderBand gutter="place">
        <h1 className="min-w-0 flex-1 text-sm font-medium">Projets</h1>
      </HeaderBand>
      <div className="flex min-w-0 flex-col gap-6 px-3 py-4 md:px-5">
        {asks.length ? (
          <div>
            <button type="button" onClick={() => setAsksOpen(!asksOpen)} className="flex items-center gap-1.5 text-sm text-ink-soft hover:text-ink">
              {asksOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <span className="size-1.5 rounded-full bg-caution" />
              {asks.length} t’attendent, dans tous les projets
            </button>
            {asksOpen ? <ul className="mt-1 flex flex-col">{asks.map((item) => <AskLine key={item.key} item={item} data={data} />)}</ul> : null}
          </div>
        ) : null}
        <section className="flex flex-col gap-2">
          <h2 className="text-sm font-semibold text-ink">Projets <span className="font-normal text-ink-faint">{summaries.length}</span></h2>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
            {summaries.map((summary) => <ProjectSummaryCard key={summary.project.id} summary={summary} />)}
          </div>
        </section>
        <section className="flex flex-col gap-1.5">
          <h2 className="text-sm font-semibold text-ink">En cours {moving.length ? <span className="font-normal text-ink-faint">{moving.length}</span> : null}</h2>
          {moving.length ? (
            <ul className="flex flex-col gap-1.5">
              {moving.map(({ node, session }) => (
                <li key={session.id}>
                  <Link to={conversationPath({ id: session.id, projectId: node.project.id })} className="group/session flex min-w-0 items-center gap-3 rounded-lg border border-line bg-canvas px-3 py-2 transition hover:border-accent/50 hover:bg-accent-wash/30">
                    <ProjectPip project={node.project} plain className="shrink-0 text-xs text-ink-faint" />
                    <span className="min-w-0 flex-1 truncate text-sm font-medium text-ink">{session.title}</span>
                    <span className={cx('shrink-0 rounded px-1.5 py-px text-xs font-medium', session.status === 'awaiting_input' ? 'bg-caution/15 text-caution' : 'bg-accent/15 text-accent')}>{session.status === 'awaiting_input' ? 't’attend' : 'travaille'}</span>
                    <ChevronRight size={15} className="shrink-0 text-ink-faint group-hover/session:text-accent" />
                  </Link>
                </li>
              ))}
            </ul>
          ) : <span className="text-sm text-ink-faint">Aucune session ne travaille en ce moment.</span>}
        </section>
      </div>
    </div>
  )
}

function GlobalView({ scope, data }: { scope: TaskNode | null; data: Data }) {
  const navigate = useNavigate()
  const statusLine = useStatusOf(data)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<FilterKey>('all')
  const [asksOpen, setAsksOpen] = useState(false)
  const projects = scope ? [scope] : data.roots
  const all = flatten(projects).filter((node) => node.card)
  const asks = projects.flatMap((node) => node.asks)
  const moving = all
    .filter((node) => node.children.length === 0)
    .flatMap((node) => node.live.map((session) => ({ node, session })))
  const ready = all.filter((node) => node.children.length === 0 && node.state === 'todo' && node.waitingOn.length === 0 && node.live.length === 0)
  const total = projects.reduce((sum, node) => sum + node.total, 0)
  const done = projects.reduce((sum, node) => sum + node.done, 0)

  const header = (
    <HeaderBand gutter="place">
      <h1 className="flex min-w-0 flex-1 items-center gap-2 text-sm font-medium">
        {scope ? <ProjectPip project={scope.project} plain className="font-medium text-ink" /> : <span>Toutes les cartes</span>}
        <span className="flex items-center gap-2 font-normal">
          <span className="block h-1.5 w-20 overflow-hidden rounded-full bg-surface-high"><span className="block h-full bg-positive" style={{ width: `${total ? (done / total) * 100 : 0}%` }} /></span>
          <span className="text-xs tabular-nums text-ink-faint">{done}/{total}</span>
        </span>
      </h1>
      <span className="flex shrink-0 items-center gap-1">
        {scope ? (
          <>
            <Button size="sm" variant="ghost" icon={<Plus size={14} />} onClick={() => navigate(newSessionHref(scope.project.id))}>Nouvelle tâche</Button>
            <Button size="sm" variant="ghost" icon={<Zap size={14} />} onClick={() => navigate(`/p/${scope.project.id}/actions`)}>Actions</Button>
            <IconButton label="Réglages du projet" size="sm" onClick={() => navigate(`/p/${scope.project.id}/settings`)}><Settings size={15} /></IconButton>
          </>
        ) : null}
      </span>
    </HeaderBand>
  )

  const readySection = ready.length ? (
    <section className="flex flex-col gap-1.5">
      <h2 className="text-sm font-semibold text-ink">Prêtes à partir <span className="font-normal text-ink-faint">{ready.length}</span></h2>
      <ul className="flex flex-col gap-1.5">
        {ready.slice(0, 6).map((node) => (
          <li key={node.key}>
            <Link to={viewOf(node)} className="flex min-w-0 items-center gap-3 rounded-lg border border-line border-l-[3px] border-l-line-strong bg-canvas px-3 py-2 transition hover:border-line-strong">
              <span className="min-w-0 flex-1 truncate text-sm font-medium text-ink">{node.title} <span className="font-normal text-ink-faint">#{node.card?.number}</span></span>
              <ActionLink action={{ label: 'Lancer', run: () => navigate(newSessionHref(node.project.id, { card: node.card!.id })) }} />
            </Link>
          </li>
        ))}
      </ul>
      {ready.length > 6 ? <span className="text-xs text-ink-faint">et {ready.length - 6} autres, dans les chantiers ci-dessous</span> : null}
    </section>
  ) : null

  const asksLine = asks.length ? (
    <div>
      <button type="button" onClick={() => setAsksOpen(!asksOpen)} className="flex items-center gap-1.5 text-sm text-ink-soft hover:text-ink">
        {asksOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <span className="size-1.5 rounded-full bg-caution" />
        {asks.length} t’attend{asks.length > 1 ? 'ent' : ''}
      </button>
      {asksOpen ? <ul className="mt-1 flex flex-col">{asks.map((item) => <AskLine key={item.key} item={item} data={data} />)}</ul> : null}
    </div>
  ) : null

  const movingSection = (
    <section className="flex flex-col gap-1.5">
      <h2 className="text-sm font-semibold text-ink">En cours {moving.length ? <span className="font-normal text-ink-faint">{moving.length}</span> : null}</h2>
      {moving.length ? (
        <ul className="flex flex-col gap-1.5">
          {moving.map(({ node, session }) => {
            const state = session.status
            const label = state === 'awaiting_input' ? 't’attend' : state === 'running' ? 'travaille' : state === 'error' ? 'en erreur' : 'au repos'
            const tone = state === 'awaiting_input' ? 'bg-caution/15 text-caution' : state === 'running' ? 'bg-accent/15 text-accent' : state === 'error' ? 'bg-critical/12 text-critical' : 'bg-surface-high text-ink-faint'
            return (
              <li key={session.id}>
                <Link to={conversationPath({ id: session.id, projectId: node.project.id })} title="Ouvrir la conversation" className="group/session flex min-w-0 items-center gap-3 rounded-lg border border-line bg-canvas px-3 py-2 transition hover:border-accent/50 hover:bg-accent-wash/30">
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-sm font-medium text-ink">{session.title}</span>
                    <span className="truncate text-xs text-ink-faint">#{node.card?.number} {node.title}</span>
                  </span>
                  <span className={cx('shrink-0 rounded px-1.5 py-px text-xs font-medium', tone)}>{label}</span>
                  {state === 'running' ? <span className="hidden max-w-[14rem] truncate text-xs text-accent md:inline">{fakeActivity(session.id, 0)}</span> : null}
                  <ChevronRight size={15} className="shrink-0 text-ink-faint group-hover/session:text-accent" />
                </Link>
              </li>
            )
          })}
        </ul>
      ) : <span className="text-sm text-ink-faint">Aucune session ne travaille en ce moment.</span>}
    </section>
  )

  const chantiers = (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="mr-2 text-sm font-semibold text-ink">Chantiers</h2>
        <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Chercher, #numéro…" className="w-48 rounded-md border border-line bg-canvas px-2 py-1 text-sm" />
        <span className="flex flex-wrap gap-1">
          {FILTERS.map((entry) => (
            <button key={entry.key} type="button" onClick={() => setFilter(entry.key)} className={cx('rounded-md border px-2 py-0.5 text-xs', filter === entry.key ? 'border-line-strong bg-surface-high font-medium text-ink' : 'border-line text-ink-soft hover:border-line-strong')}>
              {entry.label}
            </button>
          ))}
        </span>
      </div>
      {projects.map((project) => {
        const list = project.children.filter((node) => matches(node, query) && FILTERS.find((entry) => entry.key === filter)!.test(node))
        const groups = bucket(list)
        return (
          <div key={project.key} className="flex flex-col gap-2">
            {scope ? null : (
              <Link to={viewOf(project)} className="flex items-center gap-2 self-start pt-2 hover:underline">
                <ProjectPip project={project.project} plain className="text-sm font-semibold text-ink" />
                <span className="text-xs tabular-nums text-ink-faint">{project.done}/{project.total}</span>
              </Link>
            )}
            {groups.map((group) => (
              <Group key={group.key} title={group.title} count={group.nodes.length} startOpen={group.open || query.trim() !== '' || filter !== 'all'}>
                <ChantierRows nodes={group.nodes} data={data} statusLine={statusLine} />
              </Group>
            ))}
            {list.length === 0 ? <span className="text-sm text-ink-faint">Aucune carte ne correspond.</span> : null}
          </div>
        )
      })}
    </section>
  )

  return (
    <div className="flex flex-col pb-24">
      {header}
      <div className="flex min-w-0 flex-col gap-6 px-3 py-4 md:px-5">
        {asksLine}
        {movingSection}
        {readySection}
        {chantiers}
      </div>
    </div>
  )
}

/** Une ligne par chantier, au style des cartes : bord d'état, barre, geste ; on la déplie. */
function ChantierRows({ nodes, data, statusLine }: { nodes: TaskNode[]; data: Data; statusLine: (node: TaskNode) => Status }) {
  const navigate = useNavigate()
  const [open, setOpen] = useState<Set<string>>(new Set())
  const row = (node: TaskNode, depth: number): ReactNode => {
    const expandable = node.children.length > 0
    const isOpen = open.has(node.key)
    const status = statusLine(node)
    return (
      <div key={node.key} className="flex flex-col gap-1.5">
        <div
          role="button"
          tabIndex={0}
          onClick={() => navigate(viewOf(node))}
          className={cx('group/row flex min-w-0 cursor-pointer items-center gap-3 rounded-lg border border-line bg-canvas py-2 pr-3 transition hover:border-line-strong', edgeOf(node, data), node.state === 'done' && 'opacity-60')}
          style={{ marginLeft: depth * 20, paddingLeft: 8 }}
        >
          <button
            type="button"
            aria-label={isOpen ? 'Replier' : 'Déplier'}
            onClick={(event) => {
              event.stopPropagation()
              setOpen((current) => {
                const next = new Set(current)
                if (next.has(node.key)) next.delete(node.key)
                else next.add(node.key)
                return next
              })
            }}
            className={cx('flex size-5 shrink-0 items-center justify-center text-ink-faint', !expandable && 'invisible')}
          >
            {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </button>
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="truncate text-sm font-medium text-ink">{node.title} <span className="font-normal text-ink-faint">#{node.card?.number}</span></span>
            <span className={cx('truncate text-xs', status.tone)}>{status.text}</span>
          </span>
          <span className="hidden w-36 shrink-0 items-center gap-2 md:flex"><StackBar node={node} className="flex-1" /><span className="text-[11px] tabular-nums text-ink-faint">{node.done}/{node.total}</span></span>
          <span className="flex w-24 shrink-0 justify-end"><ActionLink action={status.action} tone={status.tone} /></span>
        </div>
        {isOpen ? node.children.map((child) => row(child, depth + 1)) : null}
      </div>
    )
  }
  return <div className="flex flex-col gap-1.5">{nodes.map((node) => row(node, 0))}</div>
}

/* ------------------------------------------------------------------ la page d'une carte */

/** Jetons cumulés et durée d'un sous-arbre, en une phrase. */
function usageText(node: TaskNode, data: Data): string {
  let tokens = 0
  let first = Infinity
  let last = 0
  for (const session of node.sessions) {
    const entry = data.usage.get(session.id)
    if (!entry) continue
    tokens += entry.tokens
    first = Math.min(first, entry.createdAt)
    last = Math.max(last, entry.updatedAt)
  }
  return tokens ? `${compact(tokens)} jetons · ${node.sessions.length} session${node.sessions.length > 1 ? 's' : ''} · ${span(last - first)} approx.` : 'aucune session encore'
}


interface Status { tone: string; text: ReactNode; action: { label: string; run: () => void; title?: string } | null }

/** La ligne d'état d'une carte : une seule, la plus importante, avec au plus un geste. */
function useStatusOf(data: Data) {
  const navigate = useNavigate()
  const describe = useAskDescribe(data)
  return (node: TaskNode): Status => {
    const session = node.card ? leadSession(sheetSessions(node.card), data.statusOf) : undefined
    const status = session ? data.statusOf(session) : null
    const openSession = () => session && navigate(conversationPath({ id: session.id, projectId: node.project.id }))
    const ask = node.asks[0]
    if (ask) {
      const { text, actions } = describe(ask)
      return { tone: 'text-caution', text: <>t’attend · {text}</>, action: actions[0] ? { label: actions[0].label, run: actions[0].run, title: text } : null }
    }
    if (status === 'error') return { tone: 'text-critical', text: 'session en erreur', action: { label: 'Ouvrir', run: openSession } }
    if (status === 'running' && session) {
      return { tone: 'text-accent', text: <span className="inline-flex min-w-0 items-center gap-1"><AgentIcon agent={session.agent} size={11} decorative /><span className="truncate">{fakeActivity(session.id, 0)}</span></span>, action: { label: 'Voir', run: openSession } }
    }
    if (node.state === 'done') return { tone: 'text-positive', text: node.pr?.state === 'merged' ? `terminée · PR #${node.pr.number} fusionnée` : 'terminée', action: null }
    if (node.waitingOn.length) return { tone: 'text-ink-faint', text: `attend ${node.waitingOn.map((link) => `#${link.number}`).join(', ')}`, action: null }
    if (node.pr?.state === 'ready') return { tone: 'text-positive', text: `PR #${node.pr.number} prête`, action: { label: 'Fusionner', run: () => window.open(node.pr!.url, '_blank') } }
    if (node.state === 'review') return { tone: 'text-accent', text: 'à vérifier', action: null }
    if (node.children.length) return { tone: 'text-ink-faint', text: `${node.done}/${node.total} sous-cartes finies`, action: null }
    if (node.state === 'todo' && !session) return { tone: 'text-ink-soft', text: 'prête à partir', action: { label: 'Lancer', run: () => navigate(newSessionHref(node.project.id, { card: node.card!.id })) } }
    if (session) return { tone: 'text-ink-faint', text: 'session au repos', action: { label: 'Reprendre', run: openSession } }
    return { tone: 'text-ink-faint', text: '', action: null }
  }
}

const ACTION_ICON: Record<string, ReactNode> = {
  Lancer: <Play size={11} />, Reprendre: <RotateCcw size={11} />, Voir: <Eye size={11} />, Ouvrir: <ArrowUpRight size={11} />, Fusionner: <GitMerge size={11} />,
}

/** Le geste d'une carte : une petite pastille discrète, teintée seulement quand il te revient. */
function ActionLink({ action, tone }: { action: Status['action']; tone?: string }) {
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
        'inline-flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-px text-[11px] font-medium transition',
        mine ? 'border-caution/40 bg-caution/10 text-caution hover:bg-caution/20' : 'border-line bg-surface/60 text-ink-soft hover:border-line-strong hover:text-ink',
      )}
    >
      {ACTION_ICON[action.label] ?? null}
      {action.label}
    </button>
  )
}


const COLUMN_LABEL: Record<string, string> = { todo: 'À faire', in_progress: 'En cours', review: 'À vérifier', done: 'Terminée', abandoned: 'Abandonnée' }

type CardVariant = '1' | '3' | '4'
const CARD_VARIANTS: Record<CardVariant, string> = { '1': 'En-tête coque projet', '3': 'En-tête compact', '4': 'En-tête anneau' }

/** Le bord d'une carte du graphe ne se colore que pour ce qui compte : t'attend, travaille, en erreur. */
function edgeOf(entry: TaskNode, data: Data): string {
  if (entry.asks.length) return 'border-l-[3px] border-l-caution'
  const session = entry.card ? leadSession(sheetSessions(entry.card), data.statusOf) : undefined
  const status = session ? data.statusOf(session) : null
  if (status === 'error') return 'border-l-[3px] border-l-critical'
  const byState: Record<TaskState, string> = {
    done: 'border-l-positive', review: 'border-l-accent/60', in_progress: 'border-l-accent', clarify: 'border-l-caution', todo: 'border-l-line-strong',
  }
  return `border-l-[3px] ${byState[entry.state]}`
}


/** La description sans ses cases : elles sont montrées en graphe au-dessus. */
function stripTasks(text: string): string {
  return text
    .split('\n')
    .filter((line) => !/^\s*(?:[-*+]|\d+[.)])\s+\[[ xX]\]\s+/.test(line) && !/^#{1,6}\s*sous-t[âa]ches\s*$/i.test(line.trim()))
    .join('\n')
}

const TASK_LINE = /^(\s*(?:[-*+]|\d+[.)])\s+\[)([ xX])(\]\s+)(.*)$/

/** Réécrit la n-ième case de la description : la renomme, ou la retire avec `null`. */
function rewriteTask(description: string, index: number, label: string | null): string {
  let seen = -1
  let fence = false
  const lines = description.split('\n')
  const out: string[] = []
  for (const line of lines) {
    if (/^\s*(?:```|~~~)/.test(line)) fence = !fence
    const match = fence ? null : TASK_LINE.exec(line)
    if (match) seen++
    if (match && seen === index) {
      if (label !== null) out.push(`${match[1]}${match[2]}${match[3]}${label}`)
      continue
    }
    out.push(line)
  }
  return out.join('\n')
}

/** Ajoute une case après la dernière, ou une section si la carte n'en a pas. */
function appendTask(description: string, label: string): string {
  const lines = description.split('\n')
  let last = -1
  lines.forEach((line, i) => { if (TASK_LINE.test(line)) last = i })
  if (last === -1) return `${description.trimEnd()}\n\n## Sous-tâches\n\n- [ ] ${label}\n`
  lines.splice(last + 1, 0, `- [ ] ${label}`)
  return lines.join('\n')
}

/** Les sous-tâches : on coche, on renomme d'un clic, on retire au survol, on ajoute en bas. */
function SubtaskFlow({ node }: { node: TaskNode }) {
  const card = node.card!
  const toggle = useToggleSubtask(node.project.id, card.id)
  const update = useUpdateCard(node.project.id)
  const [editing, setEditing] = useState<{ index: number; text: string } | null>(null)
  const [adding, setAdding] = useState<string | null>(null)
  const commit = () => {
    if (!editing) return
    const text = editing.text.trim()
    const before = node.subtasks.find((task) => task.index === editing.index)?.text
    if (text && text !== before) update.mutate({ id: card.id, description: rewriteTask(card.description, editing.index, text) })
    setEditing(null)
  }
  const add = () => {
    if (adding?.trim()) update.mutate({ id: card.id, description: appendTask(card.description, adding.trim()) })
    setAdding(null)
  }
  return (
    <section className="flex flex-col gap-2">
      <h2 className="flex items-center gap-2 text-sm font-semibold text-ink">
        Sous-tâches {node.total ? <span className="font-normal tabular-nums text-ink-faint">{node.done}/{node.total}</span> : null}
        {node.total ? <StackBar node={node} className="w-24" /> : null}
      </h2>
      <ul className="grid gap-x-6 gap-y-0.5 md:grid-cols-2">
        {node.subtasks.map((task) => (
          <li key={task.index} className="group/task flex items-start gap-2 rounded px-1 py-1 hover:bg-surface-high/50">
            <input
              type="checkbox"
              checked={task.checked}
              onChange={() => toggle.mutate({ index: task.index, checked: !task.checked, label: task.text })}
              className="mt-0.5 size-4 shrink-0 cursor-pointer"
            />
            {editing?.index === task.index ? (
              <input
                autoFocus
                value={editing.text}
                onChange={(event) => setEditing({ index: task.index, text: event.target.value })}
                onBlur={commit}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') commit()
                  if (event.key === 'Escape') setEditing(null)
                }}
                className="min-w-0 flex-1 rounded border border-accent/50 bg-canvas px-1.5 text-sm outline-none"
              />
            ) : (
              <button type="button" title="Cliquer pour renommer" onClick={() => setEditing({ index: task.index, text: task.text })} className={cx('min-w-0 flex-1 cursor-text text-left text-sm', task.checked ? 'text-ink-faint line-through' : 'text-ink')}>
                {task.text}
              </button>
            )}
            <button
              type="button"
              title="Retirer"
              onClick={() => update.mutate({ id: card.id, description: rewriteTask(card.description, task.index, null) })}
              className="shrink-0 pt-0.5 text-ink-faint opacity-0 group-hover/task:opacity-100 hover:text-critical"
            >
              <Trash2 size={13} />
            </button>
          </li>
        ))}
      </ul>
      {adding !== null ? (
        <input
          autoFocus
          value={adding}
          placeholder="Nouvelle sous-tâche, Entrée pour ajouter"
          onChange={(event) => setAdding(event.target.value)}
          onBlur={add}
          onKeyDown={(event) => {
            if (event.key === 'Enter') add()
            if (event.key === 'Escape') setAdding(null)
          }}
          className="max-w-md rounded border border-accent/50 bg-canvas px-2 py-1 text-sm outline-none"
        />
      ) : (
        <button type="button" onClick={() => setAdding('')} className="self-start text-xs text-ink-faint hover:text-accent">+ Ajouter une sous-tâche</button>
      )}
    </section>
  )
}

/** Les notes, chacune repliable : l'en-tête et la première ligne, le reste au clic. */
function NoteList({ notes }: { notes: { id: string; body: string; createdAt: number; author: { kind: string; conversationTitle?: string } }[] }) {
  const [open, setOpen] = useState<Set<string>>(new Set())
  const [limit, setLimit] = useState(5)
  if (!notes.length) return <EmptyLine className="px-0">Pas encore de note.</EmptyLine>
  const ordered = notes.slice().reverse()
  return (
    <div className="flex flex-col gap-1.5">
      {ordered.slice(0, limit).map((note) => {
        const isOpen = open.has(note.id)
        const first = note.body.split('\n').find((line) => line.trim()) ?? ''
        return (
          <article key={note.id} className="rounded-lg border border-line bg-surface/50">
            <button
              type="button"
              onClick={() => setOpen((current) => {
                const next = new Set(current)
                if (next.has(note.id)) next.delete(note.id)
                else next.add(note.id)
                return next
              })}
              className="flex w-full min-w-0 items-start gap-2 px-3 py-2 text-left"
            >
              {isOpen ? <ChevronDown size={13} className="mt-0.5 shrink-0 text-ink-faint" /> : <ChevronRight size={13} className="mt-0.5 shrink-0 text-ink-faint" />}
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="text-xs text-ink-faint">
                  {note.author.kind === 'agent' ? note.author.conversationTitle : 'Toi'} · {new Date(note.createdAt).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}
                </span>
                {isOpen ? null : <span className="truncate text-sm text-ink-soft">{first.replace(/[*`#>]/g, '')}</span>}
              </span>
            </button>
            {isOpen ? <div className="px-3 pb-2 pl-8 text-sm text-ink-soft"><Markdown text={note.body} /></div> : null}
          </article>
        )
      })}
      {ordered.length > limit ? (
        <span className="flex gap-3 text-xs">
          <button type="button" onClick={() => setLimit(limit + 5)} className="text-accent hover:underline">Afficher plus</button>
          <button type="button" onClick={() => setLimit(ordered.length)} className="text-ink-faint hover:text-ink hover:underline">Tout afficher ({ordered.length})</button>
        </span>
      ) : null}
    </div>
  )
}

/** Un champ de liste ouvert pour être modifié, avec son « OK ». */
function Opened({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1 rounded-lg border border-accent/40 p-2">
      {children}
      <button type="button" onClick={onClose} className="self-end text-xs text-accent hover:underline">OK</button>
    </div>
  )
}

function CardPage({ node, data }: { node: TaskNode; data: Data }) {
  const navigate = useNavigate()
  const [params, setParams] = useSearchParams()
  const variant: CardVariant = (['1', '3', '4'] as const).find((key) => key === params.get('variante')) ?? '1'
  const setVariant = (next: CardVariant) => {
    const copy = new URLSearchParams(params)
    copy.set('variante', next)
    setParams(copy, { replace: true })
  }
  const card = node.card!
  const update = useUpdateCard(node.project.id)
  const remove = useDeleteCard(node.project.id)
  const statusLine = useStatusOf(data)
  const { data: notes } = useCardNotes(card.id)
  const [asksOpen, setAsksOpen] = useState(false)
  const [showInfos, setShowInfos] = useState(() => localStorage.getItem('solera.proto352.infos') !== '0')
  const toggleInfos = () => {
    localStorage.setItem('solera.proto352.infos', showInfos ? '0' : '1')
    setShowInfos(!showInfos)
  }
  // Édition en place, sans mode : chaque chose s'édite d'un clic et s'enregistre en sortant.
  const [titleDraft, setTitleDraft] = useState<string | null>(null)
  const [bodyDraft, setBodyDraft] = useState<string | null>(null)
  const [openField, setOpenField] = useState<string | null>(null)
  const saveTitle = () => {
    if (titleDraft !== null && titleDraft.trim() && titleDraft.trim() !== card.title) update.mutate({ id: card.id, title: titleDraft.trim() })
    setTitleDraft(null)
  }
  const saveBody = () => {
    if (bodyDraft === null) return
    // Les cases restent : seul le texte autour change.
    const taskLines = card.description.split('\n').filter((line) => /^\s*(?:[-*+]|\d+[.)])\s+\[[ xX]\]\s+/.test(line) || /^#{1,6}\s*sous-t[âa]ches\s*$/i.test(line.trim()))
    const description = bodyDraft.trimEnd() + (taskLines.length ? `\n\n${taskLines.join('\n')}\n` : '\n')
    if (description !== card.description) update.mutate({ id: card.id, description })
    setBodyDraft(null)
  }
  const parentCard = node.children.length > 0
  const trail = ancestorsOf(node.key, data.index.parentOf)
  const parent = trail[trail.length - 1]
  const sessions = sheetSessions(card)
  const lead = leadSession(sessions, data.statusOf)
  const byCardId = new Map(node.children.map((child) => [child.card!.id, child]))

  /* ---------------- morceaux */

  const backArrow = (
    <Link
      to={parent ? viewOf(parent) : '/cartes'}
      title={parent?.card ? `Revenir à #${parent.card.number} ${parent.title}` : 'Revenir aux cartes'}
      className="flex shrink-0 items-center text-ink-faint hover:text-ink"
    >
      <ArrowLeft size={15} />
    </Link>
  )
  const titleView = titleDraft !== null ? (
    <input
      autoFocus
      value={titleDraft}
      onChange={(event) => setTitleDraft(event.target.value)}
      onBlur={saveTitle}
      onKeyDown={(event) => {
        if (event.key === 'Enter') saveTitle()
        if (event.key === 'Escape') setTitleDraft(null)
      }}
      className="min-w-0 flex-1 rounded border border-accent/50 bg-canvas px-1.5 py-0.5 font-semibold text-ink outline-none"
    />
  ) : (
    <button type="button" title="Cliquer pour renommer" onClick={() => setTitleDraft(card.title)} className="flex min-w-0 cursor-text items-center gap-2 rounded px-0.5 text-left hover:bg-surface-high/60">
      <span className="truncate">{node.title}</span>
      <span className="font-normal text-ink-faint">#{card.number}</span>
    </button>
  )
  const stateMenu = (
    <Menu align="start" trigger={
      <button type="button" className="flex items-center gap-1 rounded px-1 hover:bg-surface-high"><StateChip state={node.state} /><ChevronDown size={13} className="text-ink-faint" /></button>
    }>
      {(['todo', 'in_progress', 'review', 'done', 'abandoned'] as const).map((column) => (
        <MenuItem key={column} disabled={column === card.column} onSelect={() => update.mutate({ id: card.id, column })}>{COLUMN_LABEL[column]}</MenuItem>
      ))}
    </Menu>
  )
  const actions = (
    <span className="flex shrink-0 items-center gap-1">
      {parentCard && lead ? null : (
        <Button size="sm" variant="ghost" icon={<Play size={14} />} onClick={() => navigate(newSessionHref(node.project.id, { card: card.id }))}>
          {parentCard ? 'Lancer la pilote' : 'Nouvelle session'}
        </Button>
      )}
      <Button size="sm" variant="ghost" icon={showInfos ? <PanelRightClose size={14} /> : <PanelRightOpen size={14} />} onClick={toggleInfos}>Infos</Button>
      <Menu trigger={<IconButton label="Plus" size="sm"><MoreHorizontal size={15} /></IconButton>}>
        <MenuItem
          icon={<Trash2 size={14} />}
          tone="critical"
          onSelect={() => {
            if (!window.confirm(`Supprimer #${card.number} « ${node.title} » ?`)) return
            remove.mutate(card.id, { onSuccess: () => navigate(parent ? viewOf(parent) : '/cartes') })
          }}
        >
          Supprimer
        </MenuItem>
      </Menu>
    </span>
  )
  const asks = node.asks.length ? (
    <div>
      <button type="button" onClick={() => setAsksOpen(!asksOpen)} className="flex items-center gap-1.5 text-sm text-ink-soft hover:text-ink">
        {asksOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <span className="size-1.5 rounded-full bg-caution" />
        {node.asks.length} t’attend{node.asks.length > 1 ? 'ent' : ''}
      </button>
      {asksOpen ? <ul className="mt-1 flex flex-col">{node.asks.map((item) => <AskLine key={item.key} item={item} data={data} />)}</ul> : null}
    </div>
  ) : null

  const graph = (
    <WaveGraph
      projectId={node.project.id}
      cards={node.children.flatMap((child) => (child.card ? [child.card] : []))}
      concurrency={3}
      launchedAt={null}
      statusOf={data.statusOf}
      renderNode={(child, view) => {
        const entry = byCardId.get(child.id)
        if (!entry) return null
        const status = statusLine(entry)
        return (
          <div
            role="button"
            tabIndex={0}
            style={view.style}
            title={`#${child.number} · ${usageText(entry, data)}`}
            onMouseEnter={() => view.onHover(child.id)}
            onMouseLeave={() => view.onHover(null)}
            onFocus={() => view.onHover(child.id)}
            onBlur={() => view.onHover(null)}
            onClick={() => navigate(viewOf(entry))}
            className={cx(
              'flex cursor-pointer flex-col justify-between gap-1 overflow-hidden rounded-lg border border-line bg-canvas px-2.5 py-2 transition hover:border-line-strong',
              edgeOf(entry, data),
              entry.state === 'done' && 'bg-surface/50 opacity-60',
              view.lit && 'ring-2 ring-accent/40',
              view.dimmed && 'opacity-30',
            )}
          >
            <span className="line-clamp-2 text-[13px] leading-snug font-medium text-ink">{entry.title}</span>
            <span className="flex min-w-0 items-center gap-2 text-xs">
              <span className={cx('min-w-0 flex-1 truncate', status.tone)}>{status.text}</span>
              <ActionLink action={status.action} tone={status.tone} />
            </span>
          </div>
        )
      }}
    />
  )

  const sessionsSection = (
    <section className="flex flex-col gap-1.5">
      <h2 className="text-sm font-semibold text-ink">{parentCard ? 'Pilote' : 'Sessions'} {sessions.length > 1 ? <span className="font-normal text-ink-faint">{sessions.length}</span> : null}</h2>
      {sessions.length ? (
        <ul className="flex flex-col gap-1.5">
          {sessions.map((session) => {
            const state = data.statusOf(session)
            const used = data.usage.get(session.id)
            const label = state === 'awaiting_input' ? 't’attend' : state === 'running' ? 'travaille' : state === 'error' ? 'en erreur' : 'au repos'
            const tone = state === 'awaiting_input' ? 'bg-caution/15 text-caution' : state === 'running' ? 'bg-accent/15 text-accent' : state === 'error' ? 'bg-critical/12 text-critical' : 'bg-surface-high text-ink-faint'
            return (
              <li key={session.id}>
                <Link
                  to={conversationPath({ id: session.id, projectId: node.project.id })}
                  title="Ouvrir la conversation"
                  className="group/session flex min-w-0 items-center gap-3 rounded-lg border border-line bg-canvas px-3 py-2 transition hover:border-accent/50 hover:bg-accent-wash/30"
                >
                  <span className="min-w-0 flex-1 truncate text-sm font-medium text-ink">{session.title}</span>
                  <span className={cx('shrink-0 rounded px-1.5 py-px text-xs font-medium', tone)}>{label}</span>
                  {state === 'running' ? <span className="hidden max-w-[14rem] truncate text-xs text-accent md:inline">{fakeActivity(session.id, 0)}</span> : null}
                  {used ? <span className="hidden shrink-0 text-xs tabular-nums text-ink-faint sm:inline">{compact(used.tokens)} jetons · {relativeShort(used.updatedAt)}</span> : null}
                  <ChevronRight size={15} className="shrink-0 text-ink-faint group-hover/session:text-accent" />
                </Link>
              </li>
            )
          })}
        </ul>
      ) : <EmptyLine className="px-0">Aucune : « {parentCard ? 'Lancer la pilote' : 'Nouvelle session'} » en haut à droite.</EmptyLine>}
    </section>
  )
  const findCardLink = (number: number) => {
    const found = [...data.index.byKey.values()].find((entry) => entry.project.id === node.project.id && entry.card?.number === number)
    return found ? viewOf(found) : null
  }
  const selectCard = (number: number) => {
    const to = findCardLink(number)
    if (to) navigate(to)
  }
  const infoRow = (label: string, value: ReactNode) => (
    <>
      <dt className="pt-1 text-xs text-ink-faint">{label}</dt>
      <dd className="min-w-0 text-sm text-ink-soft">{value}</dd>
    </>
  )
  const readLinks = (links: { id: string; number: number; title: string }[]) =>
    links.length ? (
      <span className="flex flex-col">
        {links.map((link) => {
          const to = findCardLink(link.number)
          return to ? <Link key={link.id} to={to} className="truncate hover:text-ink hover:underline">#{link.number} {link.title}</Link> : <span key={link.id} className="truncate">#{link.number} {link.title}</span>
        })}
      </span>
    ) : <span className="text-ink-faint">—</span>
  // Une valeur se lit ; au survol, un crayon ouvre le vrai champ de la fiche, pour elle seule.
  const field = (key: string, read: ReactNode, editor: ReactNode) =>
    openField === key ? (
      <span className="flex items-start gap-2">{editor}<button type="button" onClick={() => setOpenField(null)} className="shrink-0 pt-1 text-xs text-accent hover:underline">OK</button></span>
    ) : (
      <span className="group/field flex items-start gap-1.5">
        <span className="min-w-0 flex-1">{read}</span>
        <button type="button" title="Modifier" onClick={() => setOpenField(key)} className="shrink-0 pt-0.5 text-ink-faint opacity-0 group-hover/field:opacity-100 hover:text-ink"><Pencil size={12} /></button>
      </span>
    )
  const infos = (
    <section className="flex flex-col gap-4">
      <h2 className="text-sm font-semibold text-ink">Infos</h2>
      <CardRefContext.Provider value={node.project.id}>
        <dl className="grid grid-cols-[6.5rem_minmax(0,1fr)] items-start gap-x-3 gap-y-1.5">
          {infoRow('Avancement', <span className="flex items-center gap-2 pt-1"><StackBar node={node} className="w-24" /><CountLabel node={node} /></span>)}
          {infoRow('État', stateMenu)}
          {infoRow('Parente', field('parent', readLinks(card.parent ? [card.parent] : []), <CardParent card={card} projectId={node.project.id} onSelectCard={selectCard} />))}
          {infoRow('Échéance', field('due', node.dueAt ? <DueText node={node} /> : <span className="text-ink-faint">—</span>, <CardDue card={card} projectId={node.project.id} />))}
          {infoRow('Doublon de', field('duplicate', readLinks(card.duplicateOf ? [card.duplicateOf] : []), <CardDuplicateOf card={card} projectId={node.project.id} onSelectCard={selectCard} />))}
          {node.pr ? infoRow('PR', <span className="inline-block pt-0.5"><PrBadge pr={node.pr} linked /></span>) : null}
          {openField === 'children' ? null : infoRow('Enfants', field('children', readLinks(card.children), <span />))}
          {openField === 'blocks' ? null : infoRow('Blocages', field('blocks', <span className="flex flex-col gap-1">{card.blockedBy.length ? <span><span className="text-xs text-ink-faint">attend </span>{readLinks(card.blockedBy)}</span> : null}{card.blocks.length ? <span><span className="text-xs text-ink-faint">débloque </span>{readLinks(card.blocks)}</span> : null}{card.blockedBy.length || card.blocks.length ? null : <span className="text-ink-faint">—</span>}</span>, <span />))}
          {openField === 'related' ? null : infoRow('Liée à', field('related', readLinks(card.related), <span />))}
          {card.referencedBy.length ? infoRow('Citée par', readLinks(card.referencedBy)) : null}
          {infoRow('Jetons, temps', <span className="inline-block pt-1 text-xs">{usageText(node, data)}</span>)}
        </dl>
        {openField === 'children' ? <Opened onClose={() => setOpenField(null)}><CardChildren card={card} projectId={node.project.id} onSelectCard={selectCard} /></Opened> : null}
        {openField === 'blocks' ? <Opened onClose={() => setOpenField(null)}><CardBlocks card={card} projectId={node.project.id} onSelectCard={selectCard} /></Opened> : null}
        {openField === 'related' ? <Opened onClose={() => setOpenField(null)}><CardRelated card={card} projectId={node.project.id} onSelectCard={selectCard} /></Opened> : null}
        <CardAttachments key={card.id} cardId={card.id} projectId={node.project.id} />
        <p className="text-meta text-ink-faint">Créée par {card.createdByName} · {formatDay(card.createdAt)}</p>
      </CardRefContext.Provider>
    </section>
  )
  const editor = bodyDraft !== null ? (
    <div className="flex flex-col gap-1">
      <textarea
        autoFocus
        value={bodyDraft}
        onChange={(event) => setBodyDraft(event.target.value)}
        onBlur={saveBody}
        onKeyDown={(event) => {
          if (event.key === 'Escape') setBodyDraft(null)
        }}
        rows={Math.max(8, bodyDraft.split('\n').length + 2)}
        className="w-full resize-y rounded-lg border border-accent/50 bg-canvas px-3 py-2 font-mono text-[13px] leading-relaxed text-ink outline-none"
      />
      <span className="text-xs text-ink-faint">Markdown · s’enregistre en cliquant ailleurs · Échap annule</span>
    </div>
  ) : null
  const descriptionText = editor ?? (
    <div role="button" tabIndex={0} title="Cliquer pour modifier" onClick={() => setBodyDraft(stripTasks(card.description).trim())} className="-mx-2 cursor-text rounded-lg px-2 py-1 hover:bg-surface-high/40">
      {stripTasks(card.description).trim() ? <div className="text-sm text-ink-soft"><Markdown text={stripTasks(card.description)} /></div> : <span className="text-sm text-ink-faint">Ajouter une description…</span>}
    </div>
  )
  const notesBlock = (
    <section className="flex flex-col gap-2">
      <h2 className="text-sm font-semibold text-ink">Notes <span className="font-normal text-ink-faint">{notes?.length ?? 0}</span></h2>
      <NoteList notes={notes ?? []} />
    </section>
  )

  /* ---------------- en-têtes */

  const shellHeader = (
    <div className="flex flex-col">
      <HeaderBand gutter="place">
        <h1 className="flex min-w-0 flex-1 items-center gap-2 text-sm font-medium">{backArrow}{titleView}<StateChip state={node.state} /></h1>
        {actions}
      </HeaderBand>
      {asks ? <div className="px-3 pt-3 md:px-5">{asks}</div> : null}
    </div>
  )

  const compactHeader = (
    <header className="flex flex-col gap-2 px-3 md:px-5 pt-4">
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="flex min-w-0 items-center gap-1 text-lg font-semibold text-ink">{backArrow}{titleView}</h1>
        <StateChip state={node.state} />
        <span className="flex-1" />
        {actions}
      </div>
      {asks}
    </header>
  )

  const ringHeader = (
    <header className="flex flex-col gap-3 border-b border-line px-3 md:px-5 py-4">
      <div className="flex flex-wrap items-center gap-4">
        {backArrow}
        <ProgressRing value={node.total ? node.done / node.total : 0} size={52} stroke={5} label={`${node.done}/${node.total}`}>
          <span className="text-xs font-semibold tabular-nums">{node.total ? Math.round((node.done / node.total) * 100) : 0}%</span>
        </ProgressRing>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <h1 className="flex min-w-0 items-center gap-2 text-lg font-semibold text-ink">{titleView}<StateChip state={node.state} /></h1>
          <StateCounts node={node} />
        </div>
        {actions}
      </div>
      {asks}
    </header>
  )

  /* ---------------- corps */

  const header = variant === '3' ? compactHeader : variant === '4' ? ringHeader : shellHeader
  // Une seule mise en page, carte seule ou carte mère : les sous-cartes prennent la place des sous-tâches.
  const body = (
    <div className={cx('grid items-start gap-8 px-3 py-4 md:px-5', showInfos && 'xl:grid-cols-[minmax(0,1fr)_24rem]')}>
      <div className="flex min-w-0 flex-col gap-6">
        {sessionsSection}
        {parentCard ? (
          <section className="flex min-w-0 flex-col gap-2">
            <h2 className="flex items-center gap-2 text-sm font-semibold text-ink">
              Sous-cartes <span className="font-normal tabular-nums text-ink-faint">{node.done}/{node.total}</span>
              <StackBar node={node} className="w-24" />
            </h2>
            {graph}
          </section>
        ) : <SubtaskFlow node={node} />}
        <section className="flex min-w-0 flex-col gap-2">
          <h2 className="text-sm font-semibold text-ink">Description</h2>
          {descriptionText}
        </section>
        {notesBlock}
      </div>
      {showInfos ? <div className="flex min-w-0 flex-col gap-6 xl:sticky xl:top-4">{infos}</div> : null}
    </div>
  )

  return (
    <div className="flex flex-col pb-24">
      {header}
      {body}
      <div className="fixed bottom-4 left-1/2 z-50 flex -translate-x-1/2 items-center gap-2 rounded-full bg-black px-2 py-1.5 text-sm text-white shadow-lg">
        {(Object.keys(CARD_VARIANTS) as CardVariant[]).map((key) => (
          <button key={key} type="button" onClick={() => setVariant(key)} className={cx('rounded-full px-2.5 py-1', key === variant ? 'bg-white text-black' : 'bg-white/10')}>
            {key} · {CARD_VARIANTS[key]}
          </button>
        ))}
      </div>
    </div>
  )
}
