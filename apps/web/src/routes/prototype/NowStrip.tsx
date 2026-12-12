import { ChevronDown, ChevronRight, GitBranch, GitPullRequest } from 'lucide-react'
import { useState } from 'react'
import { Link } from 'react-router-dom'
import type { ConversationStatus, ProjectDto, WorktreeStatusDto } from '@solera/protocol'
import { cx } from '@solera/ui'
import { AgentIcon } from '../../components/AgentIcon'
import { SessionStateDot } from '../../components/sessions/SessionState'
import type { StatusOf } from '../../lib/card-state'
import { useAllConversations } from '../../lib/conversations'
import { conversationPath } from '../../lib/conversation-route'
import { usePortfolioPullRequests } from '../../lib/pull-requests'
import { useWorktreeStatuses } from '../../lib/worktrees'

/*
 * PROTOTYPE JETABLE (#352) — « En ce moment », en tête de la page projet : ce que la vue
 * par cartes ne montre pas, et seulement ce qui demande un regard. Les sessions qui
 * travaillent, t'attendent ou sont en erreur, avec ou sans carte ; les worktrees à
 * surveiller (du travail non commité sans session vivante, une PR ouverte, des commits
 * sans PR, un conflit). Rien à signaler : la bande disparaît. À l'essai, pour savoir si
 * c'est un besoin.
 */

const LIVE: ConversationStatus[] = ['running', 'awaiting_input', 'error']
const PR_TEXT = { draft: 'PR brouillon', checks: 'PR, checks en cours', failing: 'PR en échec', ready: 'PR prête', merged: 'PR fusionnée' } as const

export function NowStrip({ project, statusOf }: { project: ProjectDto; statusOf: StatusOf }) {
  const [open, setOpen] = useState(true)
  const { data: conversations } = useAllConversations()
  const { data: worktreeList } = useWorktreeStatuses(project.git !== null ? project.id : undefined)
  const { data: prs } = usePortfolioPullRequests(true)
  const pullRequests = prs?.projects[project.id]?.available ? prs.projects[project.id]!.pullRequests : []

  const mine = (conversations ?? []).filter((entry) => entry.projectId === project.id && !entry.archivedAt && !entry.scheduleId)
  const rank = (status: ConversationStatus) => (status === 'awaiting_input' ? 0 : status === 'error' ? 1 : 2)
  const live = mine
    .filter((entry) => LIVE.includes(statusOf(entry)))
    .sort((a, b) => rank(statusOf(a)) - rank(statusOf(b)) || b.updatedAt - a.updatedAt)
  const liveIds = new Set(live.map((entry) => entry.id))

  /** Ce qu'un worktree a à dire, ou null s'il n'y a rien à surveiller. */
  const noteOf = (tree: WorktreeStatusDto): { text: string; tone: string; pr?: string } | null => {
    const pr = tree.branch ? pullRequests.find((entry) => entry.branch === tree.branch && entry.state !== 'merged') : undefined
    if (tree.conflicts) return { text: 'conflit avec la base', tone: 'text-critical' }
    if (pr) return { text: `${PR_TEXT[pr.state]} #${pr.number}`, tone: pr.state === 'failing' ? 'text-critical' : pr.state === 'ready' ? 'text-positive' : 'text-ink-soft', pr: pr.url }
    const working = tree.conversations.some((link) => liveIds.has(link.id))
    if (tree.state === 'dirty' && !working) return { text: `${tree.modified + tree.untracked} fichier${tree.modified + tree.untracked > 1 ? 's' : ''} non commité${tree.modified + tree.untracked > 1 ? 's' : ''}, aucune session`, tone: 'text-caution' }
    if (tree.state === 'unmerged' && !working) return { text: `${tree.ahead} commit${tree.ahead > 1 ? 's' : ''} sans PR`, tone: 'text-ink-soft' }
    return null
  }
  const noted = (worktreeList?.worktrees ?? []).flatMap((tree) => {
    const note = noteOf(tree)
    return note ? [{ tree, note }] : []
  })
  /*
    Une bande, pas une liste : une ligne par chose qui compte (PR, conflit), et les arbres
    simplement laissés en plan réunis en une ligne qu'on déplie. Sans quoi un projet aux
    cinquante worktrees oubliés remplissait la page.
  */
  const quiet = noted.filter(({ note }) => !note.pr && note.tone !== 'text-critical')
  const trees = noted.filter((entry) => !quiet.includes(entry))
  const [showQuiet, setShowQuiet] = useState(false)

  if (live.length === 0 && noted.length === 0) return null
  const waiting = live.filter((entry) => statusOf(entry) === 'awaiting_input').length

  return (
    <section className="flex flex-col gap-1.5">
      <button type="button" onClick={() => setOpen(!open)} className="flex items-center gap-1.5 self-start text-xs font-medium text-ink-soft hover:text-ink">
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        En ce moment
        <span className="font-normal text-ink-faint">
          {[live.length && `${live.length} session${live.length > 1 ? 's' : ''}${waiting ? `, dont ${waiting} t'attend${waiting > 1 ? 'ent' : ''}` : ''}`, noted.length && `${noted.length} worktree${noted.length > 1 ? 's' : ''} à surveiller`].filter(Boolean).join(' · ')}
        </span>
      </button>
      {open ? (
        <div className="grid gap-x-6 gap-y-0.5 rounded-lg border border-line bg-canvas px-2 py-1.5 lg:grid-cols-2">
          {live.length ? (
            <ul className="flex min-w-0 flex-col">
              {live.map((entry) => {
                const status = statusOf(entry)
                return (
                  <li key={entry.id}>
                    <Link to={conversationPath({ id: entry.id, projectId: project.id })} className="flex h-8 min-w-0 items-center gap-2 rounded-md px-1.5 text-sm hover:bg-accent-wash/60">
                      <SessionStateDot state={status === 'awaiting_input' ? 'awaiting' : status === 'error' ? 'broken' : 'working'} labelled={false} />
                      <AgentIcon agent={entry.agent} size={12} decorative />
                      <span className="min-w-0 flex-1 truncate text-ink">{entry.title}</span>
                      {entry.card ? <span className="shrink-0 text-xs text-ink-faint tabular-nums">#{entry.card.number}</span> : <span className="shrink-0 text-xs text-ink-faint">sans carte</span>}
                      <span className={cx('shrink-0 text-xs', status === 'awaiting_input' ? 'text-caution' : status === 'error' ? 'text-critical' : 'text-accent')}>
                        {status === 'awaiting_input' ? 't’attend' : status === 'error' ? 'en erreur' : 'travaille'}
                      </span>
                    </Link>
                  </li>
                )
              })}
            </ul>
          ) : null}
          {noted.length ? (
            <ul className="flex min-w-0 flex-col">
              {(showQuiet ? [...trees, ...quiet] : trees).map(({ tree, note }) => {
                const session = tree.conversations[0]
                const row = (
                  <>
                    {note.pr ? <GitPullRequest size={13} className="shrink-0 text-ink-faint" /> : <GitBranch size={13} className="shrink-0 text-ink-faint" />}
                    <span className="min-w-0 flex-1 truncate font-mono text-xs text-ink">{tree.branch ?? tree.name}</span>
                    {tree.card ? <span className="shrink-0 text-xs text-ink-faint tabular-nums">#{tree.card.number}</span> : null}
                    <span className={cx('shrink-0 text-xs', note.tone)}>{note.text}</span>
                  </>
                )
                const className = 'flex h-8 min-w-0 items-center gap-2 rounded-md px-1.5 hover:bg-accent-wash/60'
                return (
                  <li key={tree.path}>
                    {note.pr ? (
                      <a href={note.pr} target="_blank" rel="noreferrer" className={className}>{row}</a>
                    ) : session ? (
                      <Link to={conversationPath({ id: session.id, projectId: project.id })} className={className}>{row}</Link>
                    ) : (
                      <div className={className}>{row}</div>
                    )}
                  </li>
                )
              })}
              {quiet.length ? (
                <li>
                  <button type="button" onClick={() => setShowQuiet(!showQuiet)} className="flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-1.5 text-left text-xs text-ink-soft hover:bg-accent-wash/60 hover:text-ink">
                    {showQuiet ? <ChevronDown size={13} className="shrink-0 text-ink-faint" /> : <ChevronRight size={13} className="shrink-0 text-ink-faint" />}
                    <span className="truncate">{showQuiet ? 'Replier' : `${quiet.length} worktree${quiet.length > 1 ? 's' : ''} laissé${quiet.length > 1 ? 's' : ''} en plan (modifications ou commits, aucune session)`}</span>
                  </button>
                </li>
              ) : null}
            </ul>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
