import { Archive, ArchiveRestore, FolderInput, MoreHorizontal, Pencil, Pin, SquareKanban, Trash2, Unlink } from 'lucide-react'
import { useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import type { ConversationDto, ConversationStatus, ProjectDto } from '@solera/protocol'
import { IconButton, Menu, MenuItem, MenuSeparator, cx } from '@solera/ui'
import type { StatusOf } from '../../lib/card-state'
import { cardPageHref } from '../../lib/card-tree'
import { useCards } from '../../lib/cards'
import { conversationPath } from '../../lib/conversation-route'
import {
  useAllConversations,
  useArchiveConversation,
  useAttachCard,
  useDeleteConversation,
  usePinConversation,
  useRenameConversation,
} from '../../lib/conversations'
import { shortAgo } from '../../lib/dates'
import { newSessionHref } from '../../lib/hrefs'
import { useTranslate, type MessageKey } from '../../lib/i18n'
import { useProjects } from '../../lib/projects'
import { AgentIcon } from '../AgentIcon'
import { useGuardedArchive } from '../ArchiveRequestsDialog'
import { useArrangeConversation } from '../ArrangeConversation'
import { CardGroup } from '../cards/CardRows'
import { CardPickerDialog } from '../cards/CardPickerDialog'
import { CreateButton, ListBar, ListFilter, ListSearch } from '../page/ListBar'
import { ProjectAvatar } from '../ProjectAvatar'
import { RenameInput } from '../sidebar/RenameInput'

const LIVE: ConversationStatus[] = ['running', 'awaiting_input', 'error']
const DAY = 86_400_000
const rowClass = 'flex min-w-0 items-center gap-3 rounded-lg border border-line bg-canvas py-2 pr-3 pl-3 transition'

interface Filter {
  key: string
  label: MessageKey
  test: (entry: ConversationDto) => boolean
  dot?: string
}

/** Les sessions d'un projet, ou de tous (`'all'`), archivées comprises, et leurs filtres rapides. */
export function useSessionList(project: ProjectDto | 'all', statusOf: StatusOf) {
  const { data: conversations } = useAllConversations()
  // Archivées comprises : elles ont leur groupe replié et leur filtre, le reste les écarte.
  const sessions = (conversations ?? []).filter((entry) => !entry.scheduleId && (project === 'all' || entry.projectId === project.id))
  const filters: Filter[] = [
    { key: 'asks', label: 'sessionsBrowser.filter.asks', test: (entry) => statusOf(entry) === 'awaiting_input', dot: 'bg-caution' },
    { key: 'live', label: 'sessionsBrowser.filter.live', test: (entry) => statusOf(entry) === 'running', dot: 'animate-pulse bg-accent' },
    { key: 'error', label: 'sessionsBrowser.filter.error', test: (entry) => statusOf(entry) === 'error', dot: 'bg-critical' },
    { key: 'loose', label: 'sessionsBrowser.filter.loose', test: (entry) => entry.card === null && !entry.archivedAt },
    { key: 'archived', label: 'sessionsBrowser.filter.archived', test: (entry) => Boolean(entry.archivedAt) },
  ]
  return { sessions, filters }
}

/**
 * La liste des sessions avec sa barre (recherche, filtres, nouvelle session) : l'onglet
 * Sessions d'un projet, et pour tous les projets (`'all'`), avec le projet sur chaque ligne.
 */
export function SessionsBrowser({ statusOf, project, initialQuery = '' }: { statusOf: StatusOf; project: ProjectDto | 'all'; initialQuery?: string }) {
  const t = useTranslate()
  const navigate = useNavigate()
  const [query, setQuery] = useState(initialQuery)
  const [filterKey, setFilterKey] = useState<string | null>(null)
  const { sessions, filters } = useSessionList(project, statusOf)
  const filter = filters.find((entry) => entry.key === filterKey) ?? null
  return (
    <div className="flex flex-col">
      <ListBar>
        <ListSearch value={query} onChange={setQuery} placeholder={t('sessionsBrowser.search')} />
        <span className="flex flex-wrap gap-1">
          {filters.map((entry) => {
            const count = sessions.filter(entry.test).length
            return (
              <ListFilter key={entry.key} active={filterKey === entry.key} onClick={() => setFilterKey(filterKey === entry.key ? null : entry.key)}>
                {entry.dot && count ? <span className={cx('size-1.5 rounded-full', entry.dot)} /> : null}
                {t(entry.label)} <span className="tabular-nums text-ink-faint">{count}</span>
              </ListFilter>
            )
          })}
        </span>
        <CreateButton onClick={() => navigate(newSessionHref(project === 'all' ? null : project.id))}>{t('sessionsBrowser.new')}</CreateButton>
      </ListBar>
      <div className="flex min-w-0 flex-col gap-5 px-3 py-4 md:px-5">
        <SessionGroups sessions={sessions} showProject={project === 'all'} statusOf={statusOf} query={query} filter={filter} />
      </div>
    </div>
  )
}

/** Les sessions retenues, par groupe : ce qui t'attend, ce qui casse, ce qui travaille, puis le repos par âge. */
function SessionGroups({ sessions, showProject, statusOf, query, filter }: { sessions: ConversationDto[]; showProject: boolean; statusOf: StatusOf; query: string; filter: Filter | null }) {
  const t = useTranslate()
  const { data: projects } = useProjects()
  const q = query.trim().toLowerCase().replace(/^#/, '')
  const shown = sessions.filter((entry) => (!filter || filter.test(entry)) && (!q || entry.title.toLowerCase().includes(q) || String(entry.card?.number ?? '') === q))
  if (!shown.length) return <span className="text-sm text-ink-faint">{t('sessionsBrowser.none')}</span>
  // Au repos, coupé par l'âge : la semaine se lit d'office, le reste se déplie. Sans quoi
  // un projet calme n'offrait qu'une ligne repliée.
  const week = Date.now() - 7 * DAY
  const resting = (entry: ConversationDto) => !entry.archivedAt && !LIVE.includes(statusOf(entry))
  const groups: { key: string; title: MessageKey; open: boolean; test: (entry: ConversationDto) => boolean }[] = [
    { key: 'asks', title: 'sessionsBrowser.group.asks', open: true, test: (entry) => !entry.archivedAt && statusOf(entry) === 'awaiting_input' },
    { key: 'error', title: 'sessionsBrowser.group.error', open: true, test: (entry) => !entry.archivedAt && statusOf(entry) === 'error' },
    { key: 'live', title: 'sessionsBrowser.group.live', open: true, test: (entry) => !entry.archivedAt && statusOf(entry) === 'running' },
    { key: 'week', title: 'sessionsBrowser.group.week', open: true, test: (entry) => resting(entry) && entry.updatedAt >= week },
    { key: 'older', title: 'sessionsBrowser.group.older', open: false, test: (entry) => resting(entry) && entry.updatedAt < week },
    { key: 'archived', title: 'sessionsBrowser.group.archived', open: false, test: (entry) => Boolean(entry.archivedAt) },
  ]
  const projectOf = (entry: ConversationDto) => projects?.find((item) => item.id === entry.projectId) ?? null
  return (
    <section className="flex flex-col gap-3">
      {groups.map((group) => {
        const list = shown.filter(group.test).sort((a, b) => b.updatedAt - a.updatedAt)
        if (!list.length) return null
        return (
          <CardGroup key={group.key} title={t(group.title)} count={list.length} startOpen={group.open || q !== '' || filter !== null}>
            {list.slice(0, 200).map((entry) => (
              <SessionRow key={entry.id} entry={entry} project={projectOf(entry)} showProject={showProject} status={statusOf(entry)} />
            ))}
          </CardGroup>
        )
      })}
    </section>
  )
}

/**
 * Une session de la liste, avec les gestes de sa ligne dans la colonne : renommer
 * (double-clic ou menu), épingler, rattacher ou changer de carte, détacher, déplacer,
 * archiver ou désarchiver, supprimer.
 */
function SessionRow({ entry, project, status, showProject }: { entry: ConversationDto; project: ProjectDto | null; status: ConversationStatus; /** Pour tous les projets : le projet de chaque ligne. */ showProject: boolean }) {
  const t = useTranslate()
  const navigate = useNavigate()
  const [editing, setEditing] = useState(false)
  const [pickingCard, setPickingCard] = useState(false)
  const rename = useRenameConversation()
  const remove = useDeleteConversation()
  const setArchived = useArchiveConversation()
  const setPinned = usePinConversation()
  const guarded = useGuardedArchive()
  const arrange = useArrangeConversation(entry)
  const attach = useAttachCard(project?.id ?? '')
  const archived = entry.archivedAt !== null
  const open = () => navigate(conversationPath({ id: entry.id, projectId: entry.projectId }))
  const tone =
    status === 'awaiting_input' ? { edge: 'border-l-[3px] border-l-caution', text: 'text-caution', label: t('sessionsBrowser.state.asks') }
    : status === 'error' ? { edge: 'border-l-[3px] border-l-critical', text: 'text-critical', label: t('sessionsBrowser.state.error') }
    : status === 'running' && !archived ? { edge: 'border-l-[3px] border-l-accent', text: 'text-accent', label: t('sessionsBrowser.state.live') }
    : { edge: '', text: 'text-ink-faint', label: t(archived ? 'sessionsBrowser.state.archived' : 'sessionsBrowser.state.resting') }
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => !editing && open()}
      onKeyDown={(event) => {
        if (event.key === 'Enter' && event.target === event.currentTarget && !editing) open()
      }}
      className={cx(rowClass, 'group/row cursor-pointer hover:bg-accent-wash/50', tone.edge)}
    >
      <span className="flex size-5 shrink-0 items-center justify-center">
        <AgentIcon agent={entry.agent} size={14} decorative />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        {editing ? (
          <span onClick={(event) => event.stopPropagation()}>
            <RenameInput
              value={entry.title}
              onCommit={(draft) => {
                setEditing(false)
                if (draft.trim() && draft.trim() !== entry.title) rename.mutate({ id: entry.id, title: draft.trim() })
              }}
              onCancel={() => setEditing(false)}
              className="h-7 w-full rounded-md border border-accent bg-sunken px-2 text-sm text-ink outline-none"
            />
          </span>
        ) : (
          <span
            className="flex min-w-0 items-center gap-1.5"
            onDoubleClick={(event) => {
              event.stopPropagation()
              if (entry.isOwner) setEditing(true)
            }}
          >
            {entry.pinned ? <Pin size={11} className="shrink-0 fill-current text-ink-faint" /> : null}
            <span className="truncate text-sm font-medium text-ink">{entry.title}</span>
          </span>
        )}
        <span className="truncate text-xs">
          <span className={tone.text}>{tone.label}</span>
          <span className="text-ink-faint"> · {shortAgo(entry.updatedAt)}</span>
        </span>
      </span>
      {showProject ? (
        project ? (
          <Link to={`/cartes/${project.id}`} onClick={(event) => event.stopPropagation()} className="flex shrink-0 items-center gap-1.5 text-xs text-ink-faint hover:text-ink hover:underline">
            <ProjectAvatar project={project} className="size-3.5" />
            {project.name}
          </Link>
        ) : (
          <span className="shrink-0 text-xs text-ink-faint">{t('sessionsBrowser.noProject')}</span>
        )
      ) : null}
      {entry.card && project ? (
        <Link to={cardPageHref(project.id, entry.card.number)} onClick={(event) => event.stopPropagation()} className="shrink-0 text-xs text-ink-faint tabular-nums hover:text-ink hover:underline">
          #{entry.card.number}
        </Link>
      ) : project ? (
        <span className="shrink-0 text-xs text-ink-faint">{t('sessionsBrowser.noCard')}</span>
      ) : null}
      <span onClick={(event) => event.stopPropagation()} className="shrink-0">
        <Menu
          trigger={
            <IconButton label={t('sessionsBrowser.menu')} size="sm" className="opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 pointer-coarse:opacity-100">
              <MoreHorizontal size={14} />
            </IconButton>
          }
        >
          <MenuItem icon={<Pencil size={14} />} disabled={!entry.isOwner} onSelect={() => setEditing(true)}>{t('sessionsBrowser.rename')}</MenuItem>
          <MenuItem icon={<Pin size={14} />} disabled={!entry.isOwner} onSelect={() => setPinned.mutate({ id: entry.id, pinned: !entry.pinned })}>
            {t(entry.pinned ? 'sessionsBrowser.unpin' : 'sessionsBrowser.pin')}
          </MenuItem>
          {/* Deux gestes nets au lieu d'un sous-menu « Ranger » : la carte, puis le projet. */}
          {entry.isOwner && entry.scheduleId === null ? (
            <>
              {project ? (
                <MenuItem icon={<SquareKanban size={14} />} onSelect={() => setPickingCard(true)}>
                  {t(entry.card ? 'sessionsBrowser.changeCard' : 'sessionsBrowser.attachCard')}
                </MenuItem>
              ) : null}
              {entry.card ? (
                <MenuItem icon={<Unlink size={14} />} onSelect={() => attach.mutate({ id: entry.id, cardId: null })}>
                  {t('sessionsBrowser.detach', { number: entry.card.number })}
                </MenuItem>
              ) : null}
              <MenuItem icon={<FolderInput size={14} />} onSelect={arrange.openFreeThread}>{t('sessionsBrowser.move')}</MenuItem>
            </>
          ) : null}
          <MenuItem
            icon={archived ? <ArchiveRestore size={14} /> : <Archive size={14} />}
            disabled={!entry.isOwner}
            onSelect={() => (archived ? setArchived.mutate({ id: entry.id, archived: false }) : guarded.archive([entry.id]))}
          >
            {t(archived ? 'sessionsBrowser.unarchive' : 'sessionsBrowser.archive')}
          </MenuItem>
          <MenuSeparator />
          <MenuItem
            icon={<Trash2 size={14} />}
            tone="critical"
            disabled={!entry.isOwner}
            onSelect={() => {
              if (window.confirm(t('sessionsBrowser.deleteConfirm', { title: entry.title }))) remove.mutate(entry.id)
            }}
          >
            {t('sessionsBrowser.delete')}
          </MenuItem>
        </Menu>
      </span>
      {/* Les fenêtres sont en portail, mais leurs clics remontent l'arbre React jusqu'à la ligne. */}
      <span onClick={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()} className="contents">
        {arrange.dialogs}
        {guarded.dialog}
        {project ? (
          <CardPickDialog
            open={pickingCard}
            onOpenChange={setPickingCard}
            project={project}
            current={entry.card?.id ?? null}
            onPick={(cardId) => {
              setPickingCard(false)
              attach.mutate({ id: entry.id, cardId })
            }}
          />
        ) : null}
      </span>
    </div>
  )
}

/** Choisir la carte d'une session, parmi les cartes ouvertes de son projet. */
function CardPickDialog({ open, onOpenChange, project, current, onPick }: { open: boolean; onOpenChange: (open: boolean) => void; project: ProjectDto; current: string | null; onPick: (cardId: string) => void }) {
  const t = useTranslate()
  const { data: cards } = useCards(open ? project.id : undefined)
  const list = (cards ?? []).filter((card) => card.id !== current && card.column !== 'done' && card.column !== 'abandoned').sort((a, b) => b.updatedAt - a.updatedAt)
  return <CardPickerDialog title={t('sessionsBrowser.attachCard.title')} cards={list} open={open} onOpenChange={onOpenChange} onPick={onPick} withIcon />
}
