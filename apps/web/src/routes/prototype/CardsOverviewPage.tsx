import { ChevronDown, ChevronRight, Play } from 'lucide-react'
import { useMemo, useState, type ReactNode } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import type { CardConversationDto } from '@solera/protocol'
import { Button, EmptyLine, SegmentedControl, cx } from '@solera/ui'
import { AgentIcon } from '../../components/AgentIcon'
import { CardDetail } from '../../components/board/CardDetail'
import { CardSheetHost } from '../../components/cards/CardSheetHost'
import { PrBadge } from '../../components/project/PrBadge'
import { ProjectPip } from '../../components/places/ProjectPip'
import { leadSession, sheetSessions } from '../../lib/card-sheet'
import type { StatusOf } from '../../lib/card-state'
import { CardRefContext } from '../../lib/card-refs'
import { useAllCards, useMoveCard } from '../../lib/cards'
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
import { CountLabel, DueText, Factice, StackBar, StateChip, STATE_BAR } from './TravailPrototypePage'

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
const span = (ms: number) => {
  const hours = ms / 3_600_000
  if (hours < 1) return `${Math.max(1, Math.round(ms / 60_000))} min`
  if (hours < 48) return `${Math.round(hours)} h`
  return `${Math.round(hours / 24)} j`
}

/** Jetons et temps d'un sous-arbre : ce qui sert à optimiser. Le temps est l'écart première → dernière activité. */
function Usage({ node, data, small = false }: { node: TaskNode; data: Data; small?: boolean }) {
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
  if (!tokens) return null
  return (
    <span className={cx('whitespace-nowrap tabular-nums text-ink-faint', small ? 'text-[11px]' : 'text-xs')} title="Jetons cumulés de ses sessions · temps entre la première et la dernière activité (approx.)">
      {compact(tokens)} jetons · {node.sessions.length} session{node.sessions.length > 1 ? 's' : ''} · {span(last - first)}{small ? '' : ' approx.'}
    </span>
  )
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
  const roots = useMemo(() => buildTaskTree({ projects, cards, inbox, statusOf, pullRequests, showDone: false }), [projects, cards, inbox, statusOf, pullRequests])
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
      {scope?.card ? <MotherView node={scope} data={data} /> : <GlobalView scope={scope} data={data} />}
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
      {actions.map((action) => <Button key={action.label} size="sm" variant={action.primary ? 'primary' : 'ghost'} onClick={action.run}>{action.label}</Button>)}
    </li>
  )
}

/** Sur une carte : chaque demande en clair, avec son geste. */
function AskList({ asks, data }: { asks: InboxItem[]; data: Data }) {
  if (!asks.length) return null
  return (
    <section className="rounded-xl border border-caution/40 bg-caution/5 p-2">
      <h2 className="px-1.5 pb-1 text-meta font-medium tracking-wide text-caution uppercase">T’attend <span className="tabular-nums">{asks.length}</span></h2>
      <ul className="flex flex-col">{asks.map((item) => <AskLine key={item.key} item={item} data={data} />)}</ul>
    </section>
  )
}

function AskSummary({ asks, data }: { asks: InboxItem[]; data: Data }) {
  const [open, setOpen] = useState<string | null>(null)
  const groups = new Map<string, InboxItem[]>()
  for (const item of asks) groups.set(askKind(item), [...(groups.get(askKind(item)) ?? []), item])
  if (asks.length === 0) return <EmptyLine className="px-0">Rien ne t’attend.</EmptyLine>
  return (
    <div>
      <div className="flex flex-wrap gap-1.5">
        {[...groups.entries()].map(([kind, list]) => (
          <button
            key={kind}
            type="button"
            onClick={() => setOpen(open === kind ? null : kind)}
            className={cx('rounded-full border px-2.5 py-0.5 text-xs', open === kind ? 'border-caution bg-caution/15 text-ink' : 'border-caution/40 text-caution hover:bg-caution/10')}
          >
            <b className="tabular-nums">{list.length}</b> {kind}
          </button>
        ))}
      </div>
      {open ? (
        <ul className="mt-2 flex flex-col">
          {groups.get(open)!.map((item) => <AskLine key={item.key} item={item} data={data} />)}
        </ul>
      ) : null}
    </div>
  )
}

function Box({ title, count, children }: { title: string; count?: number; children: ReactNode }) {
  return (
    <section className="flex min-w-0 flex-col gap-2 rounded-xl border border-line bg-surface/60 p-3">
      <h2 className="text-meta font-medium tracking-wide text-ink-faint uppercase">{title}{count !== undefined ? <span className="ml-1 tabular-nums">{count}</span> : null}</h2>
      {children}
    </section>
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

function LiveDots({ sessions }: { sessions: CardConversationDto[] }) {
  if (!sessions.length) return null
  return (
    <span className="flex shrink-0 -space-x-1">
      {sessions.slice(0, 4).map((session) => (
        <span key={session.id} title={session.title} className={cx('relative flex size-5 items-center justify-center rounded-full bg-canvas ring-2', session.status === 'awaiting_input' ? 'ring-caution' : 'ring-accent/60')}>
          <AgentIcon agent={session.agent} size={11} decorative />
        </span>
      ))}
    </span>
  )
}

const viewOf = (node: TaskNode) => (node.card ? `/cartes/${node.project.id}/${node.card.number}` : `/cartes/${node.project.id}`)

/* ------------------------------------------------------------------ vue globale */

type Layout = 'A' | 'B' | 'C'

function GlobalView({ scope, data }: { scope: TaskNode | null; data: Data }) {
  const navigate = useNavigate()
  const [params, setParams] = useSearchParams()
  const layout: Layout = (['A', 'B', 'C'] as const).find((key) => key === params.get('rangement')) ?? 'A'
  const setLayout = (next: Layout) => {
    const copy = new URLSearchParams(params)
    copy.set('rangement', next)
    setParams(copy, { replace: true })
  }
  const projects = scope ? [scope] : data.roots
  const all = flatten(projects).filter((node) => node.card)
  const asks = projects.flatMap((node) => node.asks)
  const moving = all.filter((node) => node.children.length === 0).flatMap((node) => node.live.map((session) => ({ node, session })))
  const ready = all.filter((node) => node.children.length === 0 && node.state === 'todo' && node.waitingOn.length === 0 && node.live.length === 0)
  const tick = 0

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-5 px-5 py-5 pb-24">
      <header className="flex flex-wrap items-baseline gap-3">
        <h1 className="text-xl font-semibold text-ink">{scope ? scope.project.name : 'Tous les projets'}</h1>
        {scope ? <Link to="/cartes" className="text-xs text-ink-faint hover:text-ink">← tous les projets</Link> : null}
      </header>

      <div className="grid gap-3 md:grid-cols-3">
        <Box title="T’attend" count={asks.length}><AskSummary asks={asks} data={data} /></Box>
        <Box title="Bouge maintenant" count={moving.length}>
          {moving.length ? (
            <ul className="flex flex-col gap-1">
              {moving.slice(0, 6).map(({ node, session }) => (
                <li key={session.id}>
                  <button type="button" onClick={() => navigate(conversationPath({ id: session.id, projectId: node.project.id }))} className="flex w-full min-w-0 flex-col rounded px-1.5 py-1 text-left hover:bg-surface-high/60">
                    <span className="flex min-w-0 items-center gap-1.5 text-sm">
                      <AgentIcon agent={session.agent} size={11} decorative />
                      <span className="truncate text-ink">{node.title}</span>
                      <span className={cx('ml-auto size-1.5 shrink-0 rounded-full', session.status === 'awaiting_input' ? 'bg-caution' : 'animate-pulse bg-accent')} />
                    </span>
                    <span className="flex items-center gap-1 truncate text-xs text-ink-faint">
                      {session.status === 'awaiting_input' ? 't’attend' : <>{fakeActivity(session.id, tick)} <Factice /></>}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          ) : <EmptyLine className="px-0">Aucune session ne travaille.</EmptyLine>}
        </Box>
        <Box title="Prêt à partir" count={ready.length}>
          {ready.length ? (
            <ul className="flex flex-col gap-0.5">
              {ready.slice(0, 6).map((node) => (
                <li key={node.key} className="flex min-w-0 items-center gap-1.5">
                  <button type="button" onClick={() => navigate(viewOf(node))} className="min-w-0 flex-1 truncate rounded px-1.5 py-0.5 text-left text-sm text-ink-soft hover:text-ink">{node.title}</button>
                  <button type="button" title="Lancer une session sur cette carte" onClick={() => navigate(newSessionHref(node.project.id, { card: String(node.card!.number) }))} className="flex size-6 shrink-0 items-center justify-center rounded text-accent hover:bg-accent-wash"><Play size={13} /></button>
                </li>
              ))}
              {ready.length > 6 ? <li className="px-1.5 text-xs text-ink-faint">et {ready.length - 6} autres</li> : null}
            </ul>
          ) : <EmptyLine className="px-0">Rien de prêt sans blocage.</EmptyLine>}
        </Box>
      </div>

      <div className="flex items-center gap-3">
        <h2 className="text-sm font-semibold text-ink">Chantiers</h2>
        <SegmentedControl<Layout>
          label="Rangement"
          value={layout}
          onChange={setLayout}
          segments={[{ value: 'A', label: 'Projet › chantier' }, { value: 'B', label: 'Par état' }, { value: 'C', label: 'Tuiles' }]}
        />
      </div>

      {projects.map((project) => {
        const chantiers = project.children
        return (
          <section key={project.key} className="flex flex-col gap-2">
            {scope ? null : (
              <button type="button" onClick={() => navigate(viewOf(project))} className="flex items-center gap-2 self-start">
                <ProjectPip project={project.project} plain className="font-semibold text-ink" />
                <StackBar node={project} className="w-32" />
                <CountLabel node={project} />
              </button>
            )}
            {layout === 'A' ? <ChantierRows nodes={chantiers} /> : null}
            {layout === 'B' ? <ByState nodes={chantiers} /> : null}
            {layout === 'C' ? <Tiles nodes={chantiers} /> : null}
          </section>
        )
      })}
    </div>
  )
}

/** A : une ligne par chantier, qu'on déplie. */
function ChantierRows({ nodes }: { nodes: TaskNode[] }) {
  const navigate = useNavigate()
  const [open, setOpen] = useState<Set<string>>(new Set())
  const row = (node: TaskNode, depth: number): ReactNode => {
    const expandable = node.children.length > 0
    const isOpen = open.has(node.key)
    return (
      <div key={node.key}>
        <div className="grid grid-cols-[minmax(0,1fr)_10rem_auto] items-center gap-4 rounded-md py-1.5 pr-2 hover:bg-surface-high/50" style={{ paddingLeft: `${depth * 18 + 4}px` }}>
          <span className="flex min-w-0 items-center gap-2">
            <button
              type="button"
              onClick={() => setOpen((current) => {
                const next = new Set(current)
                if (next.has(node.key)) next.delete(node.key)
                else next.add(node.key)
                return next
              })}
              className={cx('flex size-5 shrink-0 items-center justify-center text-ink-faint', !expandable && 'invisible')}
            >
              {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            </button>
            <span className={cx('size-2 shrink-0 rounded-full', STATE_BAR[node.state])} />
            <button type="button" onClick={() => navigate(viewOf(node))} className={cx('truncate text-left hover:underline', depth === 0 ? 'font-medium text-ink' : 'text-ink-soft')}>{node.title}</button>
            {node.asks.length ? <span className="shrink-0 rounded-full bg-caution px-1.5 text-meta font-semibold text-canvas">{node.asks.length}</span> : null}
            <LiveDots sessions={node.live} />
          </span>
          <span className="flex flex-col gap-0.5"><StackBar node={node} /><CountLabel node={node} /></span>
          <span className="hidden lg:block">{expandable ? <StateCounts node={node} /> : <StateChip state={node.state} />}</span>
        </div>
        {isOpen ? node.children.map((child) => row(child, depth + 1)) : null}
      </div>
    )
  }
  return <div className="rounded-xl border border-line px-2 py-1">{nodes.map((node) => row(node, 0))}</div>
}

/** B : trois colonnes d'état ; chaque carte porte l'étiquette de son chantier. */
function ByState({ nodes }: { nodes: TaskNode[] }) {
  const navigate = useNavigate()
  const leaves = nodes.flatMap((chantier) => flatten([chantier]).filter((node) => node.card && node.children.length === 0).map((node) => ({ node, chantier })))
  const cols: { title: string; states: TaskState[] }[] = [
    { title: 'En cours', states: ['in_progress', 'clarify'] },
    { title: 'À vérifier', states: ['review'] },
    { title: 'À faire', states: ['todo'] },
  ]
  return (
    <div className="grid gap-3 md:grid-cols-3">
      {cols.map((col) => {
        const list = leaves.filter(({ node }) => col.states.includes(node.state))
        return (
          <div key={col.title} className="flex flex-col gap-1 rounded-xl bg-surface/60 p-2">
            <div className="px-1 text-meta font-medium tracking-wide text-ink-faint uppercase">{col.title} <span className="tabular-nums">{list.length}</span></div>
            {list.map(({ node, chantier }) => (
              <button key={node.key} type="button" onClick={() => navigate(viewOf(node))} className="flex min-w-0 flex-col gap-0.5 rounded-lg border border-line bg-canvas px-2 py-1.5 text-left hover:border-line-strong">
                <span className="flex min-w-0 items-center gap-1.5 text-sm">
                  <span className="truncate text-ink">{node.title}</span>
                  {node.asks.length ? <span className="ml-auto shrink-0 rounded-full bg-caution px-1.5 text-meta font-semibold text-canvas">{node.asks.length}</span> : null}
                </span>
                <span className="flex min-w-0 items-center gap-1.5 text-[11px] text-ink-faint">
                  {chantier !== node ? <span className="truncate">#{chantier.card?.number} {chantier.title}</span> : null}
                  <span className="flex-1" />
                  <LiveDots sessions={node.live} />
                </span>
              </button>
            ))}
          </div>
        )
      })}
    </div>
  )
}

/** C : une tuile par chantier. */
function Tiles({ nodes }: { nodes: TaskNode[] }) {
  const navigate = useNavigate()
  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {nodes.map((node) => {
        const ready = flatten([node]).filter((entry) => entry.card && entry.children.length === 0 && entry.state === 'todo' && entry.waitingOn.length === 0 && entry.live.length === 0).length
        return (
          <button key={node.key} type="button" onClick={() => navigate(viewOf(node))} className="flex min-w-0 flex-col gap-2 rounded-xl border border-line bg-surface/60 p-3 text-left hover:border-accent">
            <span className="flex min-w-0 items-start gap-2">
              <span className={cx('mt-1.5 size-2 shrink-0 rounded-full', STATE_BAR[node.state])} />
              <span className="line-clamp-2 font-medium text-ink">{node.title}</span>
              {node.asks.length ? <span className="ml-auto shrink-0 rounded-full bg-caution px-1.5 text-meta font-semibold text-canvas">{node.asks.length}</span> : null}
            </span>
            <span className="flex items-center gap-2"><StackBar node={node} className="h-2 flex-1" /><CountLabel node={node} /></span>
            {node.children.length ? <StateCounts node={node} /> : <StateChip state={node.state} />}
            <span className="flex items-center gap-2 text-xs text-ink-faint">
              <LiveDots sessions={node.live} />
              {ready ? <span>{ready} prête{ready > 1 ? 's' : ''} à partir</span> : null}
              <span className="flex-1" />
              <DueText node={node} />
            </span>
          </button>
        )
      })}
    </div>
  )
}

/* ------------------------------------------------------------------ vue d'une carte mère */

function MotherView({ node, data }: { node: TaskNode; data: Data }) {
  const trail = ancestorsOf(node.key, data.index.parentOf)
  const lead = node.card ? leadSession(sheetSessions(node.card), data.statusOf) : undefined
  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4 px-5 py-4 pb-24">
      <header className="flex flex-col gap-2">
        <div className="flex flex-wrap gap-1 text-xs text-ink-faint">
          <Link to="/cartes" className="hover:text-ink">Tout ›</Link>
          {trail.map((entry) => <Link key={entry.key} to={viewOf(entry)} className="hover:text-ink">{entry.title} ›</Link>)}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-lg font-semibold text-ink">{node.title} <span className="font-normal text-ink-faint">#{node.card!.number}</span></h1>
          <StateChip state={node.state} />
          {node.pr ? <PrBadge pr={node.pr} linked /> : null}
          <DueText node={node} />
        </div>
        <div className="flex flex-wrap items-center gap-4 text-sm">
          <span className="flex w-56 items-center gap-2"><StackBar node={node} className="h-2 flex-1" /><CountLabel node={node} /></span>
          <StateCounts node={node} />
          <Usage node={node} data={data} />
          <span className="flex-1" />
          <span className="flex items-center gap-2 rounded-full border border-accent/30 bg-accent-wash/40 px-3 py-1 text-xs">
            <b className="font-medium">{node.children.length ? 'Pilote' : 'Session'}</b>
            {lead ? (
              <Link to={conversationPath({ id: lead.id, projectId: node.project.id })} className="max-w-[16rem] truncate hover:underline">{lead.title}</Link>
            ) : (
              <>
                <span className="text-ink-soft">aucune</span>
                <button type="button" className="font-medium text-accent hover:underline">Lancer</button>
                <Factice />
              </>
            )}
          </span>
        </div>
      </header>

      <AskList asks={node.asks} data={data} />
      {node.children.length ? <WaveBoard node={node} data={data} /> : null}
      {node.children.length === 0 ? <LeafBody node={node} data={data} /> : <InlineSheet node={node} data={data} />}
    </div>
  )
}

/** Jetons cumulés et durée d'un sous-arbre, en une phrase : pour l'infobulle. */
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
  return tokens ? `${compact(tokens)} jetons · ${node.sessions.length} session(s) · ${span(last - first)} (approx.)` : 'aucune session encore'
}

const EDGE: Record<TaskState, string> = {
  done: 'border-l-positive', review: 'border-l-accent/60', in_progress: 'border-l-accent', clarify: 'border-l-caution', todo: 'border-l-line-strong',
}

/**
 * Les sous-cartes en vagues (l'ordre des « bloque »). Une carte dit une seule chose
 * d'abord : son titre. Puis la ligne d'état qui compte — t'attend, travaille, en erreur,
 * bloquée, prête — avec au plus un geste, en bouton seulement quand il te revient.
 * L'avancement est le filet du bas, l'état la couleur du bord ; le reste en infobulle.
 * Le survol éclaire ce qu'elle attend et ce qu'elle débloque.
 */
function WaveBoard({ node, data }: { node: TaskNode; data: Data }) {
  const [hover, setHover] = useState<number | null>(null)
  const waves = new Map<number, TaskNode[]>()
  for (const child of node.children) waves.set(child.wave, [...(waves.get(child.wave) ?? []), child])
  const ordered = [...waves.entries()].sort(([a], [b]) => a - b)
  const hovered = hover !== null ? node.children.find((child) => child.card?.number === hover) : undefined
  const lit = new Set<number>(hovered ? [...hovered.waitingOn.map((link) => link.number), ...(hovered.card?.blocks ?? []).map((link) => link.number)] : [])

  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-baseline gap-3">
        <h2 className="text-sm font-semibold text-ink">Sous-cartes</h2>
        <span className="text-xs text-ink-faint">de gauche à droite, dans l’ordre où elles peuvent partir · le survol montre les dépendances</span>
      </div>
      <div className="flex gap-4 overflow-x-auto pb-2">
        {ordered.map(([wave, kids], i) => (
          <div key={wave} className="flex w-64 shrink-0 flex-col gap-2">
            <div className="flex items-center gap-2 text-meta font-medium tracking-wide text-ink-faint uppercase">
              {i === 0 ? 'Maintenant' : i === 1 ? 'Ensuite' : `Puis (${i + 1})`}
              <span className="tabular-nums">{kids.length}</span>
              <span className="h-px flex-1 bg-line" />
            </div>
            {kids.map((child) => (
              <WaveCard
                key={child.key}
                node={child}
                data={data}
                dimmed={hover !== null && hover !== child.card?.number && !lit.has(child.card?.number ?? -1)}
                lit={lit.has(child.card?.number ?? -1)}
                onHover={setHover}
              />
            ))}
          </div>
        ))}
      </div>
    </section>
  )
}

function WaveCard({ node, data, dimmed, lit, onHover }: { node: TaskNode; data: Data; dimmed: boolean; lit: boolean; onHover: (number: number | null) => void }) {
  const navigate = useNavigate()
  const describe = useAskDescribe(data)
  const number = node.card?.number ?? -1
  const session = node.card ? leadSession(sheetSessions(node.card), data.statusOf) : undefined
  const status = session ? data.statusOf(session) : null
  const openSession = () => session && navigate(conversationPath({ id: session.id, projectId: node.project.id }))
  const launch = () => navigate(newSessionHref(node.project.id, { card: String(number) }))

  // La ligne d'état : une seule, la plus importante.
  let tone = 'text-ink-faint'
  let text: ReactNode = null
  let action: { label: string; run: () => void; primary?: boolean; title?: string } | null = null
  const ask = node.asks[0]
  if (ask) {
    const { text: what, actions } = describe(ask)
    tone = 'text-caution'
    text = <>t’attend · {what}</>
    if (actions[0]) action = { label: actions[0].label, run: actions[0].run, primary: true, title: what }
  } else if (status === 'error') {
    tone = 'text-critical'
    text = 'session en erreur'
    action = { label: 'Ouvrir', run: openSession, primary: true }
  } else if (status === 'running' && session) {
    tone = 'text-accent'
    text = <span className="flex min-w-0 items-center gap-1"><AgentIcon agent={session.agent} size={11} decorative /><span className="truncate">{fakeActivity(session.id, 0)}</span></span>
    action = { label: 'Voir', run: openSession }
  } else if (node.waitingOn.length) {
    text = `bloquée par ${node.waitingOn.map((link) => `#${link.number}`).join(', ')}`
  } else if (node.pr?.state === 'ready') {
    tone = 'text-positive'
    text = `PR #${node.pr.number} prête`
    action = { label: 'Fusionner', run: () => window.open(node.pr!.url, '_blank'), primary: true }
  } else if (node.state === 'review') {
    tone = 'text-accent'
    text = 'à vérifier'
  } else if (node.children.length) {
    text = `${node.children.length} sous-cartes`
    action = { label: 'Ouvrir', run: () => navigate(viewOf(node)) }
  } else if (node.state === 'todo' && !session) {
    tone = 'text-ink-soft'
    text = 'prête à partir'
    action = { label: 'Lancer', run: launch }
  } else if (session) {
    text = 'session au repos'
    action = { label: 'Reprendre', run: openSession }
  }

  const progress = node.total ? node.done / node.total : 0
  return (
    <div
      role="button"
      tabIndex={0}
      title={`#${number} · ${node.total ? `${node.done}/${node.total} ${node.children.length ? 'sous-cartes' : 'sous-tâches'}` : 'pas de sous-tâche'} · ${usageText(node, data)}${node.pr ? ` · PR #${node.pr.number}` : ''}`}
      onMouseEnter={() => onHover(number)}
      onMouseLeave={() => onHover(null)}
      onClick={() => navigate(viewOf(node))}
      className={cx(
        'relative flex cursor-pointer flex-col gap-1.5 overflow-hidden rounded-lg border border-l-4 border-line bg-canvas px-3 pt-2.5 pb-3 transition',
        EDGE[node.state],
        ask && 'bg-caution/5',
        lit && 'ring-2 ring-accent/60',
        dimmed && 'opacity-40',
      )}
    >
      <span className="line-clamp-2 text-sm leading-snug font-medium text-ink">{node.title}</span>
      <span className="flex min-w-0 items-center gap-2 text-xs">
        <span className={cx('min-w-0 flex-1 truncate', tone)}>{text}</span>
        {action ? (
          action.primary ? (
            <span onClick={(event) => event.stopPropagation()}><Button size="sm" onClick={action.run} title={action.title}>{action.label}</Button></span>
          ) : (
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation()
                action!.run()
              }}
              className="shrink-0 font-medium text-accent hover:underline"
            >
              {action.label}
            </button>
          )
        ) : null}
      </span>
      <span className="absolute inset-x-0 bottom-0 h-1 bg-surface-high">
        <span className={cx('block h-full', STATE_BAR[node.state === 'todo' ? 'in_progress' : node.state])} style={{ width: `${progress * 100}%` }} />
      </span>
    </div>
  )
}

/** Une carte seule : ses sessions, ses sous-tâches et son geste, là où une carte mère a son graphe. */
function LeafBody({ node, data }: { node: TaskNode; data: Data }) {
  const navigate = useNavigate()
  const sessions = node.card ? sheetSessions(node.card) : []
  const lead = node.card ? leadSession(sessions, data.statusOf) : undefined
  const status = lead ? data.statusOf(lead) : null
  return (
    <div className="grid items-start gap-4 lg:grid-cols-[22rem_minmax(0,1fr)]">
      <section className="flex flex-col gap-2 rounded-xl border border-line p-3">
        <div className="flex items-center gap-2">
          <h2 className="text-meta font-medium tracking-wide text-ink-faint uppercase">Sessions <span className="tabular-nums">{sessions.length}</span></h2>
          <span className="flex-1" />
          <ActionFor node={node} session={lead} status={status} data={data} />
        </div>
        {sessions.length ? sessions.map((session) => {
          const state = data.statusOf(session)
          return (
            <button key={session.id} type="button" onClick={() => navigate(conversationPath({ id: session.id, projectId: node.project.id }))} className="flex min-w-0 flex-col rounded-md px-2 py-1.5 text-left hover:bg-surface-high/60">
              <span className="flex min-w-0 items-center gap-1.5 text-sm"><AgentIcon agent={session.agent} size={12} decorative /><span className="truncate text-ink">{session.title}</span></span>
              <span className={cx('text-xs', state === 'awaiting_input' ? 'text-caution' : state === 'running' ? 'text-accent' : state === 'error' ? 'text-critical' : 'text-ink-faint')}>
                {state === 'awaiting_input' ? 't’attend' : state === 'running' ? fakeActivity(session.id, 0) : state === 'error' ? 'en erreur' : 'au repos'}
              </span>
            </button>
          )
        }) : <EmptyLine className="px-0">Aucune session : « Lancer » en ouvre une sur cette carte.</EmptyLine>}
      </section>
      <InlineSheet node={node} data={data} />
    </div>
  )
}

/** La fiche, intégrée à la vue : la vraie, éditable. */
function InlineSheet({ node, data }: { node: TaskNode; data: Data }) {
  const navigate = useNavigate()
  if (!node.card) return null
  return (
    <section className="min-w-0 rounded-xl border border-line bg-canvas">
      <CardRefContext.Provider value={node.project.id}>
        <CardDetail
          key={node.card.id}
          card={node.card}
          projectId={node.project.id}
          onSelectCard={(number) => {
            const found = [...data.index.byKey.values()].find((entry) => entry.project.id === node.project.id && entry.card?.number === number)
            if (found) navigate(viewOf(found))
          }}
        />
      </CardRefContext.Provider>
    </section>
  )
}

/** Le geste qui fait avancer une sous-carte, un seul : le plus urgent. */
function ActionFor({ node, session, status, data }: { node: TaskNode; session: CardConversationDto | undefined; status: string | null; data: Data }) {
  const navigate = useNavigate()
  const describe = useAskDescribe(data)
  const ask = node.asks[0]
  const button = (label: string, onClick: () => void, primary = false, title?: string) => (
    <Button size="sm" variant={primary ? 'primary' : 'ghost'} onClick={onClick} title={title}>{label}</Button>
  )
  if (ask) {
    const { text, actions } = describe(ask)
    const first = actions[0]
    if (first) return button(first.label, first.run, true, text)
  }
  if (status === 'error' && session) return button('Relancer', () => navigate(conversationPath({ id: session.id, projectId: node.project.id })), true)
  if (node.pr?.state === 'ready' && node.pr.url) return button('Fusionner', () => window.open(node.pr!.url, '_blank'), true)
  if (node.children.length) return button('Ouvrir', () => navigate(viewOf(node)))
  if (node.state === 'todo' && node.waitingOn.length === 0 && !session) return button('Lancer', () => navigate(newSessionHref(node.project.id, { card: String(node.card!.number) })), true)
  if (session) return button('Session', () => navigate(conversationPath({ id: session.id, projectId: node.project.id })))
  return null
}
