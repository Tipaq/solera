import {
  ArrowRight,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsUpDown,
  FolderKanban,
  Library,
  ListFilter,
  MessageSquare,
  MoreHorizontal,
  Pin,
  Play,
  Plus,
  Search,
  SquareKanban,
  Trash2,
} from 'lucide-react'
import { useLayoutEffect, useMemo, useState, type MouseEvent, type ReactNode } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import type { CardDto, ConversationDto, ProjectDto } from '@solera/protocol'
import { ConfirmDialog, IconButton, Menu, MenuItem, MenuSeparator, MenuSub, cx } from '@solera/ui'
import { DndContext, MouseSensor, TouchSensor, closestCenter, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core'
import { restrictToParentElement, restrictToVerticalAxis } from '@dnd-kit/modifiers'
import { SortableContext, arrayMove, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { useAllCards, useDeleteCard, useMoveCard, usePinCard } from '../../lib/cards'
import { useOpenConversationId } from '../../lib/conversation-route'
import { newSessionHref } from '../../lib/hrefs'
import { useTranslate } from '../../lib/i18n'
import { useReorderProjects } from '../../lib/projects'
import {
  sessionsGroup,
  setSessionsListPrefs,
  useSessionsListPrefs,
  type CardsMode,
  type SessionsAge,
  type SessionsLimit,
  type SessionsSort,
  type SessionsStatus,
} from '../../lib/sessions-list'
import { ProjectAvatar } from '../ProjectAvatar'
import { SessionStateDot } from '../sessions/SessionState'
import { ConversationLine } from './ConversationLine'
import { useRowMenus } from './row-menu'

/*
 * La colonne à la manière de Claude (#352) : quatre entrées en haut (Nouvelle session,
 * Rechercher, Projets, Bibliothèque), les épinglées, puis une seule liste « Sessions »
 * qu'on règle par son menu : regrouper par projet, cartes, statut, ancienneté,
 * planifiées, tri, nombre affiché. Les lignes sont des sessions ; projets et cartes en
 * sont les en-têtes de groupe. La colonne garde la même forme quelle que soit la page.
 */

/* ------------------------------------------------------------------ les entrées */

const rowClass = 'flex h-11 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-sm transition-colors md:h-9 pointer-coarse:h-11'

/** Les quatre entrées du haut, au même gabarit, qui défilent avec le reste de la colonne. */
export function SidebarNav({ onSearch, onNavigate, searchHint }: { onSearch: () => void; onNavigate: () => void; searchHint: string }) {
  const t = useTranslate()
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const go = (to: string) => { onNavigate(); navigate(to) }
  const item = (active: boolean) => cx(rowClass, active ? 'bg-accent-wash font-medium text-ink' : 'text-ink-soft hover:bg-surface-high hover:text-ink')
  return (
    <nav aria-label={t('shell.nav.label')} className="shrink-0 border-b border-line px-2 py-1.5">
      <button type="button" onClick={() => go('/c/new')} className={item(false)}><Plus size={16} className="shrink-0" /><span className="flex-1">{t('sidebar.nav.newSession')}</span></button>
      <button type="button" onClick={onSearch} className={item(false)}>
        <Search size={16} className="shrink-0" /><span className="flex-1">{t('shell.search')}</span>
        <kbd className="hidden shrink-0 rounded border border-line px-1 text-micro text-ink-faint md:block">{searchHint}</kbd>
      </button>
      <div className={cx(item(pathname.startsWith('/cartes')), 'pr-1')}>
        <button type="button" onClick={() => go('/cartes')} className="flex h-full min-w-0 flex-1 items-center gap-2.5 text-left"><FolderKanban size={16} className="shrink-0" /><span className="flex-1">{t('sidebar.nav.projects')}</span></button>
        <IconButton label={t('sidebar.nav.newProject')} size="sm" onClick={() => go('/projects/new')}><Plus size={16} /></IconButton>
      </div>
      <button type="button" onClick={() => go('/bibliotheque')} className={item(pathname.startsWith('/bibliotheque'))}><Library size={16} className="shrink-0" /><span className="flex-1">{t('sidebar.nav.library')}</span></button>
    </nav>
  )
}

/* ------------------------------------------------------------------ les réglages */

function Choice<T extends string>({ label, value, options, onPick }: { label: string; value: T; options: Record<T, string>; onPick: (value: T) => void }) {
  return (
    <MenuSub label={label} value={options[value]}>
      {(Object.keys(options) as T[]).map((key) => (
        <MenuItem key={key} icon={key === value ? <Check size={14} /> : <span className="size-3.5" />} onSelect={() => onPick(key)}>{options[key]}</MenuItem>
      ))}
    </MenuSub>
  )
}

/* ------------------------------------------------------------------ la liste */

const PER_GROUP = 6
const PER_PROJECT = 8
/** Un niveau = la colonne du chevron et son écart (16 + 6 px) : un enfant commence à l'aplomb de l'icône de son parent. */
const INDENT = 22
const DAY = 86_400_000

const closed = (card: CardDto) => card.column === 'done' || card.column === 'abandoned'

/**
 * `projects` : tous les projets, archivés compris. Seuls les vivants se choisissent, se
 * réordonnent et se rangent par carte ; un archivé ne sert qu'à nommer le groupe de ses
 * sessions, rangé après les autres.
 */
export function SessionsList({ conversations, projects, onNavigate }: { conversations: ConversationDto[]; projects: ProjectDto[]; onNavigate: () => void }) {
  const t = useTranslate()
  const navigate = useNavigate()
  const reorder = useReorderProjects()
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 8 } }),
  )
  const stored = useSessionsListPrefs()
  const live = useMemo(() => projects.filter((project) => !project.archivedAt), [projects])
  // Un projet choisi puis supprimé ou archivé fait retomber la liste sur tous les projets.
  const prefs = useMemo(
    () => (stored.focus && !live.some((project) => project.id === stored.focus) ? { ...stored, focus: null } : stored),
    [stored, live],
  )
  const setPrefs = setSessionsListPrefs
  const openId = useOpenConversationId()
  // Toutes les cartes, et pas seulement quand la liste les range : une carte épinglée se
  // montre quel que soit le réglage.
  const { cards } = useAllCards(live)
  const cardById = useMemo(() => new Map<string, CardDto>(cards.map((card) => [card.id, card])), [cards])
  const projectById = useMemo(() => new Map(projects.map((project) => [project.id, project])), [projects])
  const [shut, setShut] = useState<Set<string>>(new Set())
  const [opened, setOpened] = useState<Set<string>>(new Set())
  const cardMenus = useRowMenus()
  const toggleShut = (key: string, value: boolean) => setShut((current) => { const next = new Set(current); if (value) next.add(key); else next.delete(key); return next })
  const toggle = (key: string) => setShut((current) => { const next = new Set(current); if (next.has(key)) next.delete(key); else next.add(key); return next })

  // « Remplir la colonne » : autant de lignes de 32 px que la colonne en laisse sous la liste.
  const [box, setBox] = useState<HTMLDivElement | null>(null)
  const [room, setRoom] = useState(20)
  useLayoutEffect(() => {
    if (!box) return
    const scroller = box.closest<HTMLElement>('[data-sidebar-scroll]')
    if (!scroller) return
    const measure = () => {
      const top = box.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop
      setRoom(Math.max(8, Math.floor((scroller.clientHeight - top - 40) / 32)))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(scroller)
    return () => observer.disconnect()
  }, [box])
  const flatLimit = prefs.limit === 'fit' ? room : prefs.limit === 'all' ? Infinity : Number(prefs.limit)
  // Par groupe, un nombre ou « Toutes » s'applique à chacun ; « Remplir » garde la mesure
  // du prototype : 8 lignes par projet, 6 sessions sans carte.
  const perProject = prefs.limit === 'fit' ? PER_PROJECT : flatLimit
  const perLoose = prefs.limit === 'fit' ? PER_GROUP : flatLimit
  const group = sessionsGroup(prefs)
  const now = Date.now()
  const horizon = prefs.age === 'day' ? now - DAY : prefs.age === 'week' ? now - 7 * DAY : prefs.age === 'month' ? now - 30 * DAY : 0
  const at = (entry: ConversationDto) => (prefs.sort === 'created' ? entry.createdAt : entry.updatedAt)
  const pinned = conversations.filter((entry) => entry.pinned && !entry.archivedAt).sort((a, b) => b.updatedAt - a.updatedAt)
  const pinnedCards = cards.filter((card) => card.pinned && !closed(card)).sort((a, b) => b.updatedAt - a.updatedAt)
  const list = conversations
    .filter((entry) => !entry.pinned || entry.archivedAt)
    .filter((entry) => (prefs.status === 'active' ? !entry.archivedAt : prefs.status === 'archived' ? Boolean(entry.archivedAt) : true))
    .filter((entry) => prefs.planned || !entry.scheduleId)
    .filter((entry) => !prefs.focus || entry.projectId === prefs.focus)
    // La session ouverte reste, même hors de la fenêtre de temps.
    .filter((entry) => entry.updatedAt >= horizon || entry.id === openId)
    .sort((a, b) => at(b) - at(a))

  /*
    Une seule grille pour toutes les lignes : 10 px, une colonne d'icônes de 16 px, 10 px,
    le titre ; un niveau de retrait vaut 22 px ; à droite la case de 28 px des sessions.
  */
  // Dans l'arbre, l'icône d'une session est à l'aplomb de l'icône de sa carte, juste au-dessus.
  const line = (entry: ConversationDto, depth = 0) => depth
    ? <ConversationLine key={entry.id} conversation={entry} onNavigate={onNavigate} indent={depth * INDENT} lead={<MessageSquare size={12} />} />
    : <ConversationLine key={entry.id} conversation={entry} onNavigate={onNavigate} />
  /** Les enfants d'un nœud ouvert, avec un filet vertical sous son chevron : on voit ce qui lui appartient. */
  const branch = (depth: number, children: ReactNode) => (
    <div className="relative">
      <span aria-hidden className="pointer-events-none absolute top-0 bottom-1 w-px bg-line" style={{ left: 10 + depth * INDENT + 7.5 }} />
      <ul>{children}</ul>
    </div>
  )
  const isOpen = (key: string, auto: boolean) => (shut.has(key) ? false : opened.has(key) || auto)
  const flip = (key: string, open: boolean) => {
    if (open) { toggleShut(key, true); setOpened((set) => { const next = new Set(set); next.delete(key); return next }) }
    else { toggleShut(key, false); setOpened((set) => new Set(set).add(key)) }
  }
  /** Une ligne d'en-tête (projet, carte, « Sans carte ») au gabarit des sessions. */
  // `bare` : sans la case du chevron, l'icône tombe sur la colonne d'icônes des sessions (les épinglées).
  // `onContextMenu` : le clic droit sur l'en-tête d'une carte ouvre son ⋯ (`row-menu`).
  const head = ({ key, depth, open, leaf = false, bare = false, icon, title, aside, onToggle, onContextMenu }: { key: string; depth: number; open: boolean; leaf?: boolean; bare?: boolean; icon?: ReactNode; title: ReactNode; aside?: ReactNode; onToggle: () => void; onContextMenu?: (event: MouseEvent<HTMLElement>) => void }) => (
    <div key={key} onContextMenu={onContextMenu} className="group/head flex h-8 items-center rounded-md pr-0.5 text-xs text-ink-soft hover:bg-surface-high hover:text-ink pointer-coarse:pr-0" style={{ paddingLeft: 10 + depth * INDENT }}>
      {bare ? null : leaf ? <span className="size-4 shrink-0" /> : (
        <button type="button" onClick={onToggle} aria-label={t(open ? 'sidebar.fold' : 'sidebar.unfold')} className="flex size-4 shrink-0 items-center justify-center text-ink-faint hover:text-ink">
          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </button>
      )}
      {/* L'icône dans une case de 16 px, puis 10 px : la même géométrie que l'icône d'une session. */}
      <span className={cx('flex min-w-0 flex-1 items-center gap-2.5', !bare && 'ml-1.5')}>{icon ? <span className="flex size-4 shrink-0 items-center justify-center">{icon}</span> : null}{title}</span>
      <span className="flex size-7 shrink-0 items-center justify-center">{aside}</span>
    </div>
  )
  const more = (to: string, label: string, depth: number) => (
    <li key={`more:${to}`}><Link to={to} onClick={onNavigate} style={{ paddingLeft: 10 + (depth + 1) * INDENT }} className="flex h-8 items-center gap-2 rounded-md text-xs text-ink-faint hover:bg-surface-high hover:text-ink">{label} <ArrowRight size={12} /></Link></li>
  )
  const cardIcon = <SquareKanban size={13} className="shrink-0 text-ink-faint" />
  // Graisse normale : dans la colonne, le gras veut dire « non lu », pas « carte ».
  const cardTitle = (card: CardDto) => <Link to={`/cartes/${card.projectId}/${card.number}`} onClick={onNavigate} className="truncate hover:text-ink hover:underline">{card.title}</Link>

  /** Les sessions d'un projet rangées par carte : un niveau (« carte ») ou l'arbre des cartes. */
  const cardBlocks = (projectId: string, items: ConversationDto[], depth: number, limit: number, moreTo: string): ReactNode[] => {
    const byCard = new Map<string, ConversationDto[]>()
    for (const entry of items) if (entry.card) (byCard.get(entry.card.id) ?? byCard.set(entry.card.id, []).get(entry.card.id)!).push(entry)
    const loose = items.filter((entry) => !entry.card)
    const tree = group === 'tree' || group === 'only'
    const sessionsShown = group !== 'only'
    // Dans l'arbre, une carte compte les sessions de tout son sous-arbre.
    const childrenOf = new Map<string, CardDto[]>()
    if (tree) for (const card of cards) if (card.projectId === projectId && card.parent) (childrenOf.get(card.parent.id) ?? childrenOf.set(card.parent.id, []).get(card.parent.id)!).push(card)
    const subtree = (cardId: string): ConversationDto[] => [...(byCard.get(cardId) ?? []), ...(childrenOf.get(cardId) ?? []).flatMap((child) => subtree(child.id))]
    const latest = (entries: ConversationDto[]) => Math.max(0, ...entries.map(at))
    const rootOf = (cardId: string): string => {
      let card = cardById.get(cardId)
      while (tree && card?.parent && cardById.has(card.parent.id)) card = cardById.get(card.parent.id)
      return card?.id ?? cardId
    }
    // Cartes seules : toutes les cartes ouvertes du projet, sessions ou pas.
    const known = sessionsShown ? [...byCard.keys()] : cards.filter((card) => card.projectId === projectId && !closed(card)).map((card) => card.id)
    const roots = [...new Set(known.map(rootOf))].sort((a, b) => latest(subtree(b)) - latest(subtree(a)))
    const cardNode = (cardId: string, level: number): ReactNode => {
      const card = cardById.get(cardId)
      const own = byCard.get(cardId) ?? []
      const kids = tree ? (childrenOf.get(cardId) ?? []).filter((child) => !sessionsShown ? !closed(child) : subtree(child.id).length > 0).sort((a, b) => latest(subtree(b.id)) - latest(subtree(a.id))) : []
      const all = subtree(cardId)
      const key = `c:${cardId}`
      const open = isOpen(key, all.some((entry) => entry.id === openId))
      const leaf = !sessionsShown && kids.length === 0
      const title = own[0]?.card?.title ?? t('sidebar.card.fallback')
      return (
        <li key={cardId}>
          {head({
            key, depth: level, open, leaf, onToggle: () => flip(key, open),
            // Cartes seules : rien à distinguer, pas d'icône.
            icon: sessionsShown ? cardIcon : undefined,
            title: card ? cardTitle(card) : <span className="truncate">{title}</span>,
            aside: card ? <CardAside card={card} sessions={all} count={sessionsShown ? all.length : null} menu={cardMenus.of(key)} onNavigate={onNavigate} /> : undefined,
            onContextMenu: card ? cardMenus.of(key).onContextMenu : undefined,
          })}
          {open && !leaf ? branch(level, <>{/* Ses sessions d'abord, puis ses sous-cartes. */}{sessionsShown ? own.map((entry) => line(entry, level + 1)) : null}{kids.map((child) => cardNode(child.id, level + 1))}</>) : null}
        </li>
      )
    }
    const shownRoots = roots.slice(0, limit)
    const looseKey = `l:${projectId}`
    const looseOpen = isOpen(looseKey, loose.some((entry) => entry.id === openId))
    return [
      ...shownRoots.map((cardId) => cardNode(cardId, depth)),
      ...(loose.length && sessionsShown ? [
        <li key={looseKey}>
          {head({ key: looseKey, depth, open: looseOpen, onToggle: () => flip(looseKey, looseOpen), title: <span className="truncate text-ink-soft">{t('sidebar.noCard')}</span>, aside: <span className="tabular-nums text-ink-faint">{loose.length}</span> })}
          {looseOpen ? branch(depth, loose.slice(0, perLoose).map((entry) => line(entry, depth + 1))) : null}
        </li>,
      ] : []),
      ...(roots.length > shownRoots.length || loose.length > perLoose ? [more(moreTo, t('sidebar.seeAllInProject'), depth)] : []),
    ]
  }

  let body: ReactNode
  if (group === 'none') {
    const shown = list.filter((entry, index) => index < flatLimit || entry.id === openId)
    body = <ul>{shown.map((entry) => line(entry))}{list.length > shown.length ? more(prefs.focus ? `/cartes/${prefs.focus}?onglet=sessions` : '/bibliotheque', t('sidebar.seeAll'), 0) : null}</ul>
  } else if (prefs.focus) {
    // Projet seul, rangé par carte ou en arbre : pas d'en-tête de projet.
    body = <ul>{cardBlocks(prefs.focus, list, 0, flatLimit, `/cartes/${prefs.focus}?onglet=sessions`)}</ul>
  } else {
    // Tous les projets : un en-tête par projet (son nom ouvre sa page, + au survol) ;
    // « Sans projet » est un projet comme un autre.
    const byProject = new Map<string, ConversationDto[]>()
    // Cartes seules : tous les projets, même sans session récente.
    if (group === 'only') for (const project of live) byProject.set(project.id, [])
    else for (const entry of list) (byProject.get(entry.projectId ?? '') ?? byProject.set(entry.projectId ?? '', []).get(entry.projectId ?? '')!).push(entry)
    // L'ordre des projets est le tien (glisser un en-tête pour le changer) ; « Sans
    // projet » en tête, comme une boîte de réception.
    const order = new Map([...live, ...projects.filter((project) => project.archivedAt)].map((project, index) => [project.id, index]))
    const entries = [...byProject.entries()].sort(([a], [b]) => (order.get(a) ?? -1) - (order.get(b) ?? -1))
    const onDragEnd = ({ active, over }: DragEndEvent) => {
      if (!over || active.id === over.id) return
      // Tous les projets, archivés compris : l'ordre envoyé remplace celui du serveur.
      const ids = projects.map((project) => project.id)
      const from = ids.indexOf(String(active.id))
      const to = ids.indexOf(String(over.id))
      if (from === -1 || to === -1) return
      reorder.mutate(arrayMove(ids, from, to))
    }
    body = (
      <DndContext sensors={sensors} collisionDetection={closestCenter} modifiers={[restrictToVerticalAxis, restrictToParentElement]} onDragEnd={onDragEnd}>
        <SortableContext items={entries.map(([projectId]) => projectId).filter((projectId) => projectId && !projectById.get(projectId)?.archivedAt)} strategy={verticalListSortingStrategy}>
          <ul>
            {entries.map(([projectId, items]) => {
              const project = projectById.get(projectId)
              const key = `p:${projectId}`
              const open = !shut.has(key)
              const moreTo = project ? `/cartes/${project.id}?onglet=sessions` : '/bibliotheque'
              return (
                <SortableProject key={key} id={projectId} fixed={!project || Boolean(project.archivedAt)} header={head({
                  key, depth: 0, open, onToggle: () => toggle(key),
                  icon: project ? <ProjectAvatar project={project} className="size-4 shrink-0" /> : undefined,
                  title: project
                    ? <Link to={`/cartes/${project.id}`} onClick={onNavigate} className="truncate font-semibold text-ink hover:underline">{project.name}</Link>
                    : <span className="truncate font-semibold text-ink">{t('sidebar.noProject')}</span>,
                  aside: project ? (
                    <button type="button" title={t('sidebar.newSessionIn', { name: project.name })} onClick={() => { onNavigate(); navigate(newSessionHref(project.id)) }} className="flex size-7 items-center justify-center rounded-md text-ink-faint opacity-0 group-hover/head:opacity-100 hover:bg-surface hover:text-ink focus-visible:opacity-100">
                      <Plus size={14} />
                    </button>
                  ) : undefined,
                })}>
                  {open ? (
                    <ul>
                      {group === 'project' || !project || project.archivedAt
                        ? [...items.slice(0, perProject).map((entry) => line(entry, 1)), ...(items.length > perProject ? [more(moreTo, t('sidebar.seeAll'), 1)] : [])]
                        : cardBlocks(projectId, items, 1, perProject, moreTo)}
                    </ul>
                  ) : null}
                </SortableProject>
              )
            })}
          </ul>
        </SortableContext>
      </DndContext>
    )
  }

  const focused = prefs.focus ? projectById.get(prefs.focus) : undefined
  const labels = {
    byProject: { yes: t('sidebar.prefs.yes'), no: t('sidebar.prefs.no') },
    cards: { none: t('sidebar.prefs.no'), card: t('sidebar.prefs.cards.card'), tree: t('sidebar.prefs.cards.tree'), only: t('sidebar.prefs.cards.only') } satisfies Record<CardsMode, string>,
    status: { active: t('sidebar.prefs.status.active'), all: t('sidebar.prefs.status.all'), archived: t('sidebar.prefs.status.archived') } satisfies Record<SessionsStatus, string>,
    age: { day: t('sidebar.prefs.age.day'), week: t('sidebar.prefs.age.week'), month: t('sidebar.prefs.age.month'), ever: t('sidebar.prefs.age.ever') } satisfies Record<SessionsAge, string>,
    planned: { shown: t('sidebar.prefs.planned.shown'), hidden: t('sidebar.prefs.planned.hidden') },
    sort: { activity: t('sidebar.prefs.sort.activity'), created: t('sidebar.prefs.sort.created') } satisfies Record<SessionsSort, string>,
    limit: { fit: t('sidebar.prefs.limit.fit'), '10': t('sidebar.prefs.limit.count', { count: 10 }), '20': t('sidebar.prefs.limit.count', { count: 20 }), '50': t('sidebar.prefs.limit.count', { count: 50 }), all: t('sidebar.prefs.limit.all') } satisfies Record<SessionsLimit, string>,
  }
  return (
    <div className="px-2 pb-4">
      {pinned.length || pinnedCards.length ? (
        <section className="pb-2">
          <h3 className="px-2.5 pt-2 pb-1 text-xs font-medium text-ink-faint">{t('sidebar.pinned')}</h3>
          <ul>
            {pinned.map((entry) => line(entry))}
            {/* Une carte épinglée, au gabarit d'une carte de l'arbre, sans chevron. */}
            {pinnedCards.map((card) => {
              const sessions = conversations.filter((entry) => entry.card?.id === card.id && !entry.archivedAt)
              return (
                <li key={`pin:${card.id}`}>
                  {head({ key: `pin:${card.id}`, depth: 0, open: false, bare: true, onToggle: () => undefined, icon: cardIcon, title: cardTitle(card), aside: <CardAside card={card} sessions={sessions} count={sessions.length} menu={cardMenus.of(`pin:${card.id}`)} onNavigate={onNavigate} />, onContextMenu: cardMenus.of(`pin:${card.id}`).onContextMenu })}
                </li>
              )
            })}
          </ul>
        </section>
      ) : null}
      <div className={cx('group/list flex min-h-9 items-center pt-2 pr-0.5 pb-1 pointer-coarse:pr-0', focused ? 'gap-0.5 pl-0.5' : 'gap-1 pl-2.5')}>
        {/* Un seul bouton pour le périmètre : ⇕ et « Tous les projets », ou le ⇕ seul en
            projet seul, dont le nom ouvre la page. Le ⇕ tombe dans la colonne des
            icônes, le nom dans celle des titres. */}
        <Menu align="start" trigger={
          <button type="button" title={t('sidebar.scope.change')} className={cx('group/scope flex h-8 min-w-0 items-center gap-2.5 rounded-md text-left hover:bg-surface-high data-[state=open]:bg-surface-high', focused ? 'w-8 justify-center' : '-ml-2.5 flex-1 pr-2 pl-2.5')}>
            <span className="flex size-4 shrink-0 items-center justify-center text-ink-faint group-hover/scope:text-ink"><ChevronsUpDown size={13} /></span>
            {focused ? null : <span className="truncate text-sm font-semibold text-ink">{t('sidebar.scope.all')}</span>}
          </button>
        }>
          <MenuItem icon={!prefs.focus ? <Check size={14} /> : <span className="size-3.5" />} onSelect={() => setPrefs({ focus: null })}>{t('sidebar.scope.all')}</MenuItem>
          <MenuSeparator />
          {live.map((project) => (
            <MenuItem key={project.id} icon={prefs.focus === project.id ? <Check size={14} /> : <ProjectAvatar project={project} className="size-3.5" />} onSelect={() => setPrefs({ focus: project.id })}>{project.name}</MenuItem>
          ))}
          {focused ? (
            <>
              <MenuSeparator />
              <MenuItem icon={<ArrowRight size={14} />} onSelect={() => { onNavigate(); navigate(`/cartes/${focused.id}`) }}>{t('sidebar.scope.open', { name: focused.name })}</MenuItem>
            </>
          ) : null}
        </Menu>
        {focused ? (
          <Link to={`/cartes/${focused.id}`} onClick={onNavigate} className="flex min-w-0 flex-1 items-center gap-2 text-sm font-semibold text-ink hover:underline">
            <ProjectAvatar project={focused} className="size-4 shrink-0" /><span className="truncate">{focused.name}</span>
          </Link>
        ) : null}
        {focused ? (
          <IconButton label={t('sidebar.newSessionIn', { name: focused.name })} size="sm" onClick={() => { onNavigate(); navigate(newSessionHref(focused.id)) }} className="opacity-0 group-hover/list:opacity-100 focus-visible:opacity-100"><Plus size={14} /></IconButton>
        ) : null}
        <Menu align="end" trigger={<IconButton label={t('sidebar.prefs.label')} size="sm"><ListFilter size={14} /></IconButton>}>
          {/* En projet seul, la question des projets ne se pose pas. */}
          {prefs.focus ? null : <Choice label={t('sidebar.prefs.byProject')} value={prefs.byProject ? 'yes' : 'no'} options={labels.byProject} onPick={(value) => setPrefs({ byProject: value === 'yes' })} />}
          {prefs.focus || prefs.byProject ? <Choice label={t('sidebar.prefs.cards')} value={prefs.cards} options={labels.cards} onPick={(value) => setPrefs({ cards: value })} /> : null}
          <Choice label={t('sidebar.prefs.status')} value={prefs.status} options={labels.status} onPick={(status) => setPrefs({ status })} />
          <Choice label={t('sidebar.prefs.age')} value={prefs.age} options={labels.age} onPick={(age) => setPrefs({ age })} />
          <Choice label={t('sidebar.prefs.planned')} value={prefs.planned ? 'shown' : 'hidden'} options={labels.planned} onPick={(value) => setPrefs({ planned: value === 'shown' })} />
          <MenuSeparator />
          <Choice label={t('sidebar.prefs.sort')} value={prefs.sort} options={labels.sort} onPick={(sort) => setPrefs({ sort })} />
          <Choice label={t('sidebar.prefs.limit')} value={prefs.limit} options={labels.limit} onPick={(limit) => setPrefs({ limit })} />
        </Menu>
      </div>
      <div ref={setBox}>{list.length || group === 'only' ? body : <p className="px-2.5 py-1 text-xs text-ink-faint">{t('sidebar.empty')}</p>}</div>
    </div>
  )
}

const CARD_COLUMNS = ['todo', 'in_progress', 'review', 'done'] as const

/**
 * La case de droite d'une carte, comme celle d'une session : ses pastilles (ce qui tourne,
 * attend ou a échoué parmi ses sessions), sinon son nombre de sessions ; au survol, le ⋯.
 */
function CardAside({ card, sessions, count, menu, onNavigate }: { card: CardDto; sessions: ConversationDto[]; count: number | null; menu: { open: boolean; onOpenChange: (open: boolean) => void }; onNavigate: () => void }) {
  const t = useTranslate()
  const navigate = useNavigate()
  const move = useMoveCard()
  const pin = usePinCard()
  const remove = useDeleteCard(card.projectId)
  const [deleting, setDeleting] = useState(false)
  const running = sessions.some((entry) => entry.status === 'running')
  const demanding = sessions.some((entry) => entry.status === 'error') ? 'broken' : sessions.some((entry) => entry.status === 'awaiting_input') ? 'awaiting' : null
  const go = (to: string) => { onNavigate(); navigate(to) }
  return (
    <span className="relative flex size-7 items-center justify-center">
      <span className="pointer-events-none absolute inset-0 flex items-center justify-center gap-1 transition-opacity group-hover/head:opacity-0 group-focus-within/head:opacity-0">
        {running ? <SessionStateDot state="working" labelled={false} /> : null}
        {demanding ? <SessionStateDot state={demanding} labelled={false} /> : null}
        {!running && !demanding && count !== null ? <span className="tabular-nums text-ink-faint">{count}</span> : null}
      </span>
      <Menu open={menu.open} onOpenChange={menu.onOpenChange} trigger={<IconButton label={t('sidebar.card.actions', { number: card.number })} size="sm" className="opacity-0 focus-visible:opacity-100 group-hover/head:opacity-100 data-[state=open]:opacity-100 pointer-coarse:opacity-100"><MoreHorizontal size={14} /></IconButton>}>
        <MenuItem icon={<ArrowUpRight size={14} />} onSelect={() => go(`/cartes/${card.projectId}/${card.number}`)}>{t('sidebar.card.open')}</MenuItem>
        <MenuItem icon={<Play size={14} />} onSelect={() => go(newSessionHref(card.projectId, { card: card.id }))}>{t('sidebar.card.newSession')}</MenuItem>
        <MenuItem icon={<Pin size={14} />} onSelect={() => pin.mutate({ id: card.id, projectId: card.projectId, pinned: !card.pinned })}>{t(card.pinned ? 'sidebar.card.unpin' : 'sidebar.card.pin')}</MenuItem>
        <MenuSeparator />
        {CARD_COLUMNS.map((column) => (
          <MenuItem key={column} icon={card.column === column ? <Check size={14} /> : <span className="size-3.5" />} disabled={card.column === column} onSelect={() => move.mutate({ id: card.id, projectId: card.projectId, column })}>
            {t(`sidebar.card.column.${column}`)}
          </MenuItem>
        ))}
        <MenuSeparator />
        <MenuItem icon={<Trash2 size={14} />} tone="critical" onSelect={() => setDeleting(true)}>{t('sidebar.card.delete')}</MenuItem>
      </Menu>
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={t('sidebar.card.delete.title', { number: card.number })}
        confirmLabel={t('sidebar.card.delete')}
        tone="critical"
        busy={remove.isPending}
        onConfirm={() => remove.mutate(card.id, { onSuccess: () => setDeleting(false) })}
      >
        <p>{t('sidebar.card.delete.body', { title: card.title })}</p>
      </ConfirmDialog>
    </span>
  )
}

/** Un projet qu'on déplace en glissant son en-tête ; « Sans projet » et un projet archivé ne bougent pas. */
function SortableProject({ id, fixed, header, children }: { id: string; fixed: boolean; header: ReactNode; children: ReactNode }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id, disabled: fixed })
  return (
    <li ref={setNodeRef} style={{ transform: CSS.Transform.toString(transform), transition }} className={cx(isDragging && 'relative z-10 opacity-80')}>
      {/* Seul l'en-tête sert de poignée : glisser une session ne déplace pas son projet. */}
      <div {...attributes} {...listeners}>{header}</div>
      {children}
    </li>
  )
}
