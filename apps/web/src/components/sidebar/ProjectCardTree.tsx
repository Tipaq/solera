import { ArrowUpRight, Check, ChevronDown, ChevronRight, MoreHorizontal, Play, Trash2 } from 'lucide-react'
import { useMemo, useState, useSyncExternalStore } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import type { ConversationDto, ProjectDto } from '@solera/protocol'
import { EmptyLine, IconButton, Menu, MenuItem, MenuSeparator, cx } from '@solera/ui'
import { ConversationLine } from './ConversationLine'
import { SessionStateDot } from '../sessions/SessionState'
import { leadSession, sheetSessions } from '../../lib/card-sheet'
import { useCards, useDeleteCard, useUpdateCard } from '../../lib/cards'
import { useConversation } from '../../lib/conversations'
import { conversationPath } from '../../lib/conversation-route'
import { newSessionHref } from '../../lib/hrefs'
import { useLiveCardStatuses } from '../../lib/milestones'
import { buildTaskTree, type TaskNode } from '../../lib/prototype/task-tree'
import { useInbox } from '../../lib/use-inbox'

/*
 * PROTOTYPE JETABLE (#352) — sous un projet de la colonne, ses cartes en arbre au lieu de
 * la liste de ses sessions. La ligne de projet, le mode « un projet » et tout le reste
 * sont ceux de `PlaceProjects` ; seule la bascule Sessions / Cartes s'ajoute.
 */

export type SidebarArrange = 'sessions' | 'cards'
const KEY = 'solera.proto352.arrange'
const listeners = new Set<() => void>()
const read = (): SidebarArrange => (localStorage.getItem(KEY) === 'sessions' ? 'sessions' : 'cards')

export function useSidebarArrange(): [SidebarArrange, (next: SidebarArrange) => void] {
  const value = useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    read,
    read,
  )
  return [value, (next) => {
    localStorage.setItem(KEY, next)
    listeners.forEach((listener) => listener())
  }]
}

export function ArrangeToggle() {
  const [arrange, setArrange] = useSidebarArrange()
  return (
    <div className="flex items-center gap-2 px-2.5 pt-1.5 pb-1">
      <span className="inline-flex rounded-md border border-line p-0.5">
        {(['sessions', 'cards'] as const).map((value) => (
          <button
            key={value}
            type="button"
            onClick={() => setArrange(value)}
            className={cx('rounded px-2 py-0.5 text-micro', arrange === value ? 'bg-surface-high font-medium text-ink' : 'text-ink-faint hover:text-ink')}
          >
            {value === 'sessions' ? 'Sessions' : 'Cartes'}
          </button>
        ))}
      </span>
    </div>
  )
}

function Dots({ node }: { node: TaskNode }) {
  const running = node.live.some((session) => session.status === 'running')
  const demanding = node.asks.some((item) => item.kind === 'session' && item.tone === 'broken')
    ? 'broken'
    : node.asks.some((item) => item.kind === 'session')
      ? 'awaiting'
      : node.asks.length
        ? 'review'
        : null
  if (!running && !demanding) return null
  return (
    <span className="flex shrink-0 items-center gap-1">
      {running ? <SessionStateDot state="working" labelled={false} /> : null}
      {demanding ? <SessionStateDot state={demanding} labelled={false} /> : null}
    </span>
  )
}

export function ProjectCardTree({ project, conversations, onNavigate }: { project: ProjectDto; conversations: ConversationDto[]; onNavigate: () => void }) {
  const navigate = useNavigate()
  const { data: raw } = useCards(project.id)
  const update = useUpdateCard(project.id)
  const remove = useDeleteCard(project.id)
  const cards = useMemo(() => (raw ?? []).map((card) => ({ ...card, project })), [raw, project])
  const statusOf = useLiveCardStatuses(cards)
  const inbox = useInbox({ projectId: project.id })
  const roots = useMemo(
    () => buildTaskTree({ projects: [project], cards, inbox, statusOf, pullRequests: {}, showDone: false }),
    [project, cards, inbox, statusOf],
  )
  const conversationId = /\/c\/([^/?#]+)/.exec(useLocation().pathname)?.[1]
  const { data: current } = useConversation(conversationId)
  const currentCard = current?.card?.id ?? null
  const [open, setOpen] = useState<Set<string>>(new Set())
  const [shut, setShut] = useState<Set<string>>(new Set())

  const toggle = (key: string, isOpen: boolean) => {
    const add = (set: Set<string>) => new Set(set).add(key)
    const remove = (set: Set<string>) => {
      const next = new Set(set)
      next.delete(key)
      return next
    }
    if (isOpen) {
      setOpen(remove)
      setShut(add)
    } else {
      setShut(remove)
      setOpen(add)
    }
  }
  const contains = (node: TaskNode, id: string | null): boolean => id !== null && (node.card?.id === id || node.children.some((child) => contains(child, id)))
  const isOpen = (node: TaskNode) => !shut.has(node.key) && (open.has(node.key) || node.asks.length > 0 || contains(node, currentCard))

  const openCard = (node: TaskNode) => {
    if (!node.card) return
    onNavigate()
    const lead = leadSession(sheetSessions(node.card), statusOf)
    if (node.children.length === 0 && lead) navigate(conversationPath({ id: lead.id, projectId: project.id }))
    else navigate(`/cartes/${project.id}/${node.card.number}`)
  }

  const row = (node: TaskNode, depth: number) => {
    const expandable = node.children.length > 0
    const opened = expandable && isOpen(node)
    const here = node.card !== null && node.card.id === currentCard
    return (
      <li key={node.key}>
        {/* Même gabarit qu'une ligne de session (`ConversationLine`) : hauteur, texte, case
            de droite où la pastille et le ⋯ s'échangent au survol. */}
        <div
          className={cx(
            'group/row flex h-8 items-center rounded-md pr-1 transition-colors pointer-coarse:h-11 pointer-coarse:pr-0',
            here ? 'bg-accent-wash text-ink' : 'text-ink-soft hover:bg-accent-wash/60 hover:text-ink',
          )}
          style={{ paddingLeft: `${10 + depth * 14}px` }}
        >
          {/* La colonne du chevron est celle de l'avatar du projet (16 px), le titre celle de son nom. */}
          <span className="mr-2.5 flex size-4 shrink-0 items-center justify-center">
            {expandable ? (
              <button type="button" aria-label={opened ? 'Replier' : 'Déplier'} onClick={() => toggle(node.key, opened)} className="flex size-4 items-center justify-center rounded text-ink-faint hover:text-ink">
                {opened ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              </button>
            ) : null}
          </span>
          <button type="button" onClick={() => openCard(node)} className="flex h-full min-w-0 flex-1 items-center pr-1 text-left text-xs">
            <span className="truncate">{node.title}</span>
          </button>
          <span className="relative flex size-7 shrink-0 items-center justify-center pointer-coarse:size-11">
            <span className="pointer-events-none absolute inset-0 flex items-center justify-center gap-1 transition-opacity group-hover/row:opacity-0 group-focus-within/row:opacity-0">
              <Dots node={node} />
            </span>
            <Menu trigger={
              <IconButton label={`Actions sur #${node.card?.number}`} size="sm" className="opacity-0 focus-visible:opacity-100 group-hover/row:opacity-100 data-[state=open]:opacity-100 pointer-coarse:opacity-100">
                <MoreHorizontal size={14} />
              </IconButton>
            }>
              <MenuItem icon={<ArrowUpRight size={14} />} onSelect={() => { onNavigate(); navigate(`/cartes/${project.id}/${node.card!.number}`) }}>Ouvrir la carte</MenuItem>
              <MenuItem icon={<Play size={14} />} onSelect={() => { onNavigate(); navigate(newSessionHref(project.id, { card: node.card!.id })) }}>Nouvelle session</MenuItem>
              <MenuItem icon={<Check size={14} />} disabled={node.card?.column === 'done'} onSelect={() => update.mutate({ id: node.card!.id, column: 'done' })}>Marquer terminée</MenuItem>
              <MenuSeparator />
              <MenuItem icon={<Trash2 size={14} />} tone="critical" onSelect={() => { if (window.confirm(`Supprimer #${node.card!.number} « ${node.title} » ?`)) remove.mutate(node.card!.id) }}>Supprimer</MenuItem>
            </Menu>
          </span>
        </div>
        {opened ? <ul>{node.children.map((child) => row(child, depth + 1))}</ul> : null}
      </li>
    )
  }

  // Les sessions du projet qui ne sont rattachées à aucune carte : un groupe à part, en bas.
  const loose = conversations.filter((entry) => !entry.card && !entry.archivedAt && !entry.scheduleId).sort((a, b) => b.updatedAt - a.updatedAt)
  const [looseOpen, setLooseOpen] = useState(false)
  const children = roots[0]?.children ?? []
  return (
    <>
      {children.length ? <ul>{children.map((node) => row(node, 0))}</ul> : <EmptyLine className="px-2.5 py-1">Aucune carte ouverte.</EmptyLine>}
      {loose.length ? (
        <div className="mt-1">
          <button type="button" onClick={() => setLooseOpen(!looseOpen)} className="flex h-8 w-full items-center gap-1.5 rounded-md px-1 text-left text-xs text-ink-faint hover:bg-accent-wash/60 hover:text-ink">
            {looseOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            Sans carte <span className="tabular-nums">{loose.length}</span>
          </button>
          {looseOpen ? <ul>{loose.slice(0, 15).map((conversation) => <ConversationLine key={conversation.id} conversation={conversation} onNavigate={onNavigate} />)}</ul> : null}
        </div>
      ) : null}
    </>
  )
}
