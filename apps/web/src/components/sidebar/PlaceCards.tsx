import { ChevronDown, ChevronRight, Plus, Settings, Zap } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import type { ProjectDto } from '@solera/protocol'
import { cx } from '@solera/ui'
import { ProjectAvatar } from '../ProjectAvatar'
import { leadSession, sheetSessions } from '../../lib/card-sheet'
import { useAllCards } from '../../lib/cards'
import { useConversation } from '../../lib/conversations'
import { conversationPath } from '../../lib/conversation-route'
import { newSessionHref } from '../../lib/hrefs'
import { useLiveCardStatuses } from '../../lib/milestones'
import { setPanelOpen, setPanelTab } from '../../lib/panel'
import { buildTaskTree, type TaskNode, type TaskState } from '../../lib/prototype/task-tree'
import { useInbox } from '../../lib/use-inbox'

/*
 * PROTOTYPE JETABLE (#352) — le lieu *Cartes* de la colonne : l'arbre épuré des cartes,
 * proposé en option à côté de *Projets*. Une ligne par carte, rien d'autre : un point
 * d'état, le titre, ce qui t'attend. Un clic ouvre la conversation de la carte (sa
 * session, ou sa pilote si elle a des cartes) et sa fiche dans le panneau, comme
 * aujourd'hui. Un projet porte ses deux autres écrans : Actions et Réglages.
 */

const DOT: Record<TaskState, string> = {
  done: 'bg-positive', review: 'bg-accent/50', in_progress: 'bg-accent', clarify: 'bg-caution', todo: 'border border-ink-faint/60',
}

export function PlaceCards({ projects, onNavigate }: { projects: ProjectDto[]; onNavigate: () => void }) {
  const navigate = useNavigate()
  const visible = useMemo(() => projects.filter((project) => !project.archivedAt), [projects])
  const { cards } = useAllCards(visible)
  const statusOf = useLiveCardStatuses(cards)
  const inbox = useInbox({ portfolio: true })
  const roots = useMemo(
    () => buildTaskTree({ projects: visible, cards, inbox, statusOf, pullRequests: {}, showDone: false }),
    [visible, cards, inbox, statusOf],
  )
  // La colonne est hors des routes : l'identifiant se lit dans l'adresse.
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

  const go = (to: string) => {
    onNavigate()
    navigate(to)
  }
  /** Une carte qui a des cartes ouvre sa vue ; une carte seule, sa conversation et sa fiche au panneau. */
  const openCard = (node: TaskNode) => {
    if (!node.card) return
    const lead = leadSession(sheetSessions(node.card), statusOf)
    if (node.children.length === 0 && lead) {
      setPanelTab('project')
      setPanelOpen(true)
      go(conversationPath({ id: lead.id, projectId: node.project.id }))
    } else {
      go(`/cartes/${node.project.id}/${node.card.number}`)
    }
  }

  /** Ouvert par défaut : ce qui t'attend, ce qui tourne, et le chemin de la carte ouverte. */
  const contains = (node: TaskNode, id: string | null): boolean =>
    id !== null && (node.card?.id === id || node.children.some((child) => contains(child, id)))
  const isOpen = (node: TaskNode, depth: number) =>
    !shut.has(node.key) && (open.has(node.key) || depth === 0 || node.asks.length > 0 || contains(node, currentCard))

  const row = (node: TaskNode, depth: number) => {
    const expandable = node.children.length > 0
    const opened = expandable && isOpen(node, depth)
    const here = node.card !== null && node.card.id === currentCard
    const running = node.live.some((session) => session.status === 'running')
    return (
      <li key={node.key}>
        <div
          className={cx(
            'group/card flex h-8 items-center gap-1.5 rounded-md pr-2 text-sm transition-colors pointer-coarse:h-11',
            here ? 'bg-accent-wash text-ink' : 'text-ink-soft hover:bg-surface-high hover:text-ink',
          )}
          style={{ paddingLeft: `${depth * 12 + 4}px` }}
        >
          <button
            type="button"
            aria-label={opened ? 'Replier' : 'Déplier'}
            onClick={() => toggle(node.key, opened)}
            className={cx('flex size-4 shrink-0 items-center justify-center text-ink-faint', !expandable && 'invisible')}
          >
            {opened ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          </button>
          <button type="button" onClick={() => openCard(node)} className="flex min-w-0 flex-1 items-center gap-2 text-left">
            <span className={cx('size-2 shrink-0 rounded-full', DOT[node.state], running && 'animate-pulse')} />
            <span className="truncate">{node.title}</span>
          </button>
          {node.asks.length ? (
            <span className="shrink-0 rounded-full bg-caution px-1.5 text-micro font-semibold text-canvas" title={`${node.asks.length} t’attend`}>{node.asks.length}</span>
          ) : expandable ? (
            <span className="shrink-0 text-micro tabular-nums text-ink-faint">{node.done}/{node.total}</span>
          ) : null}
        </div>
        {opened ? <ul>{node.children.map((child) => row(child, depth + 1))}</ul> : null}
      </li>
    )
  }

  return (
    <nav aria-label="Cartes" className="px-2 py-1.5">
      {roots.map((root) => {
        const opened = !shut.has(root.key)
        return (
          <div key={root.key} className="mb-1">
            <div className="group/project flex h-9 items-center gap-1.5 rounded-md pr-1 text-sm font-medium text-ink hover:bg-surface-high pointer-coarse:h-11">
              <button type="button" onClick={() => toggle(root.key, opened)} className="flex size-4 shrink-0 items-center justify-center text-ink-faint" aria-label={opened ? 'Replier' : 'Déplier'}>
                {opened ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              </button>
              <button type="button" onClick={() => go(`/cartes/${root.project.id}`)} className="flex min-w-0 flex-1 items-center gap-2 text-left">
                <ProjectAvatar project={root.project} className="size-4 shrink-0" />
                <span className="truncate">{root.project.name}</span>
                {root.asks.length ? <span className="shrink-0 rounded-full bg-caution px-1.5 text-micro font-semibold text-canvas">{root.asks.length}</span> : null}
              </button>
              <span className="flex shrink-0 items-center opacity-0 transition-opacity group-hover/project:opacity-100 pointer-coarse:opacity-100">
                <button type="button" title="Nouvelle tâche" onClick={() => go(newSessionHref(root.project.id))} className="flex size-6 items-center justify-center rounded text-ink-faint hover:bg-surface hover:text-ink"><Plus size={14} /></button>
                <button type="button" title="Actions du projet" onClick={() => go(`/p/${root.project.id}/actions`)} className="flex size-6 items-center justify-center rounded text-ink-faint hover:bg-surface hover:text-ink"><Zap size={14} /></button>
                <button type="button" title="Réglages du projet" onClick={() => go(`/p/${root.project.id}/settings`)} className="flex size-6 items-center justify-center rounded text-ink-faint hover:bg-surface hover:text-ink"><Settings size={14} /></button>
              </span>
            </div>
            {opened ? <ul>{root.children.map((child) => row(child, 1))}</ul> : null}
          </div>
        )
      })}
    </nav>
  )
}
