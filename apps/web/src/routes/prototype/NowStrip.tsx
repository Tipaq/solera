import { ArrowUpRight, ChevronDown, ChevronRight, GitBranch } from 'lucide-react'
import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import type { ConversationStatus, ProjectDto, WorktreeStatusDto } from '@solera/protocol'
import { cx } from '@solera/ui'
import { AgentIcon } from '../../components/AgentIcon'
import type { StatusOf } from '../../lib/card-state'
import { useAllConversations } from '../../lib/conversations'
import { conversationPath } from '../../lib/conversation-route'
import { usePortfolioPullRequests } from '../../lib/pull-requests'
import { useWorktreeStatuses } from '../../lib/worktrees'

/*
 * PROTOTYPE JETABLE (#352) — « Hors cartes » : ce que la liste des cartes ne montre pas.
 * Une session ou un worktree rattaché à une carte se lit sur la ligne de sa carte ; ici ne
 * reste que ce qui n'en a pas : les sessions vivantes sans carte, et les worktrees sans
 * carte qui demandent un regard (une PR, du travail laissé sans session). Un groupe comme
 * les autres, au gabarit des lignes de carte ; un clic reste dans Solera (la session), la
 * PR ne s'ouvre que par sa petite flèche.
 */

const LIVE: ConversationStatus[] = ['running', 'awaiting_input', 'error']
const PR_TEXT = { draft: 'PR brouillon', checks: 'PR, checks en cours', failing: 'PR en échec', ready: 'PR prête', merged: 'PR fusionnée' } as const

interface Row { key: string; icon: React.ReactNode; title: string; mono?: boolean; status: string; tone: string; edge: string; to?: string; pr?: string }

export function NowStrip({ project, statusOf, closedCards }: { project: ProjectDto; statusOf: StatusOf; closedCards: ReadonlySet<string> }) {
  const navigate = useNavigate()
  const { data: conversations } = useAllConversations()
  const { data: worktreeList } = useWorktreeStatuses(project.git !== null ? project.id : undefined)
  const { data: prs } = usePortfolioPullRequests(true)
  const pullRequests = prs?.projects[project.id]?.available ? prs.projects[project.id]!.pullRequests : []

  const mine = (conversations ?? []).filter((entry) => entry.projectId === project.id && !entry.archivedAt && !entry.scheduleId)
  const liveIds = new Set(mine.filter((entry) => LIVE.includes(statusOf(entry))).map((entry) => entry.id))
  const rank = (status: ConversationStatus) => (status === 'awaiting_input' ? 0 : status === 'error' ? 1 : 2)

  const sessions: Row[] = mine
    .filter((entry) => entry.card === null && liveIds.has(entry.id))
    .sort((a, b) => rank(statusOf(a)) - rank(statusOf(b)) || b.updatedAt - a.updatedAt)
    .map((entry) => {
      const status = statusOf(entry)
      return {
        key: entry.id,
        icon: <AgentIcon agent={entry.agent} size={14} decorative />,
        title: entry.title,
        status: status === 'awaiting_input' ? 't’attend' : status === 'error' ? 'session en erreur' : 'travaille',
        tone: status === 'awaiting_input' ? 'text-caution' : status === 'error' ? 'text-critical' : 'text-accent',
        edge: status === 'awaiting_input' ? 'border-l-[3px] border-l-caution' : status === 'error' ? 'border-l-[3px] border-l-critical' : 'border-l-[3px] border-l-accent',
        to: conversationPath({ id: entry.id, projectId: project.id }),
      }
    })

  const treeRow = (tree: WorktreeStatusDto): Row | null => {
    // Un arbre de carte ouverte se lit sur la ligne de sa carte ; celui d'une carte close vient ici.
    const closed = tree.card !== null && closedCards.has(tree.card.id)
    if (tree.card && !closed) return null
    const pr = tree.branch ? pullRequests.find((entry) => entry.branch === tree.branch && entry.state !== 'merged') : undefined
    const working = tree.conversations.some((link) => liveIds.has(link.id))
    const files = tree.modified + tree.untracked
    const status = pr
      ? `${PR_TEXT[pr.state]} #${pr.number}`
      : closed && tree.conflicts
        ? 'conflit avec la base'
        : tree.state === 'dirty' && !working
        ? `${files} fichier${files > 1 ? 's' : ''} non commité${files > 1 ? 's' : ''}, aucune session`
        : tree.state === 'unmerged' && !working
          ? `${tree.ahead} commit${tree.ahead > 1 ? 's' : ''} sans PR`
          : null
    if (!status) return null
    const session = tree.conversations[0]
    return {
      key: tree.path,
      icon: <GitBranch size={14} />,
      title: `${tree.branch ?? tree.name}${closed ? ` · carte #${tree.card!.number} close` : ''}`,
      mono: true,
      status,
      tone: pr?.state === 'failing' ? 'text-critical' : pr?.state === 'ready' ? 'text-positive' : 'text-ink-soft',
      edge: pr?.state === 'failing' ? 'border-l-[3px] border-l-critical' : '',
      to: session ? conversationPath({ id: session.id, projectId: project.id }) : undefined,
      pr: pr?.url,
    }
  }
  const trees = (worktreeList?.worktrees ?? []).flatMap((tree) => {
    const row = treeRow(tree)
    return row ? [row] : []
  })
  // Les branches sans carte en conflit, sans PR ni session : à nettoyer, réunies en une ligne.
  const stale = (worktreeList?.worktrees ?? []).filter((tree) => !tree.card && tree.conflicts && !trees.some((row) => row.key === tree.path))
  const [showStale, setShowStale] = useState(false)
  const rows = [...sessions, ...trees, ...(showStale ? stale.map((tree): Row => ({
    key: tree.path,
    icon: <GitBranch size={14} />,
    title: tree.branch ?? tree.name,
    mono: true,
    status: 'conflit avec la base, ni PR ni session',
    tone: 'text-ink-faint',
    edge: '',
    to: tree.conversations[0] ? conversationPath({ id: tree.conversations[0].id, projectId: project.id }) : undefined,
  })) : [])]
  // Ouvert d'office seulement si une session tourne ou attend : des arbres seuls peuvent attendre.
  const [open, setOpen] = useState<boolean | null>(null)
  const shown = open ?? sessions.length > 0
  if (rows.length === 0 && stale.length === 0) return null

  return (
    <div className="flex flex-col gap-1.5">
      <button type="button" onClick={() => setOpen(!shown)} className="flex items-center gap-1.5 self-start text-xs font-medium text-ink-soft hover:text-ink">
        {shown ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        Hors cartes <span className="tabular-nums text-ink-faint">{sessions.length + trees.length + stale.length}</span>
      </button>
      {shown ? (
        <div className="flex flex-col gap-1.5">
          {rows.map((row) => (
            <div
              key={row.key}
              role={row.to ? 'button' : undefined}
              tabIndex={row.to ? 0 : undefined}
              onClick={() => row.to && navigate(row.to)}
              className={cx('flex min-w-0 items-center gap-3 rounded-lg border border-line bg-canvas py-2 pr-3 pl-[34px] transition', row.edge, row.to && 'cursor-pointer hover:bg-accent-wash/50')}
            >
              <span className="flex size-5 shrink-0 items-center justify-center text-ink-faint">{row.icon}</span>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className={cx('truncate text-sm font-medium text-ink', row.mono && 'font-mono text-[13px] font-normal')}>{row.title}</span>
                <span className={cx('truncate text-xs', row.tone)}>{row.status}</span>
              </span>
              {row.pr ? (
                <a href={row.pr} target="_blank" rel="noreferrer" onClick={(event) => event.stopPropagation()} title="Ouvrir la PR sur GitHub" className="flex size-6 shrink-0 items-center justify-center rounded text-ink-faint hover:bg-surface-high hover:text-ink">
                  <ArrowUpRight size={13} />
                </a>
              ) : null}
            </div>
          ))}
          {stale.length ? (
            <button type="button" onClick={() => setShowStale(!showStale)} className="flex items-center gap-1.5 self-start pl-[34px] text-xs text-ink-soft hover:text-ink">
              {showStale ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              {showStale ? 'Replier les branches à nettoyer' : `${stale.length} branche${stale.length > 1 ? 's' : ''} à nettoyer (conflit, ni PR ni session)`}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
