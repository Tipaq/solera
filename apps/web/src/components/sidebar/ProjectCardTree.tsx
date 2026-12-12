import { ChevronDown, ChevronRight, FileText, Layers } from 'lucide-react'
import { useMemo, useState, useSyncExternalStore } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import type { ConversationDto, ProjectDto } from '@solera/protocol'
import { EmptyLine, cx } from '@solera/ui'
import { ConversationLine } from './ConversationLine'
import { SessionStateDot } from '../sessions/SessionState'
import { leadSession, sheetSessions } from '../../lib/card-sheet'
import { useCards } from '../../lib/cards'
import { useConversation } from '../../lib/conversations'
import { conversationPath } from '../../lib/conversation-route'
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
        <div
          className={cx(
            'group/card flex h-8 items-center gap-1.5 rounded-md pr-2 text-sm transition-colors pointer-coarse:h-11',
            here ? 'bg-accent-wash text-ink' : 'text-ink-soft hover:bg-accent-wash/60 hover:text-ink',
          )}
          style={{ paddingLeft: `${depth * 14 + 4}px` }}
        >
          <button type="button" onClick={() => openCard(node)} className="flex min-w-0 flex-1 items-center gap-2 text-left">
            <span className="flex size-4 shrink-0 items-center justify-center text-ink-faint">{expandable ? <Layers size={13} /> : <FileText size={12} />}</span>
            <span className="truncate">{node.title}</span>
          </button>
          <Dots node={node} />
          {expandable ? (
            <button type="button" aria-label={opened ? 'Replier' : 'Déplier'} onClick={() => toggle(node.key, opened)} className="flex size-5 shrink-0 items-center justify-center rounded text-ink-faint hover:text-ink">
              {opened ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            </button>
          ) : null}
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
