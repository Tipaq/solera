import { useMemo } from 'react'
import type { ProjectDto } from '@solera/protocol'
import { useLiveConversations, type LiveConversation } from './activity'
import { useCards } from './cards'
import { codeDataOf, type CodeData, type CodeSession } from './code-model'
import { useAllConversations } from './conversations'
import { usePullRequests } from './pull-requests'
import { liveState } from './session-state'
import { useWorktreeStatuses } from './worktrees'

/** Une session vivante, telle que l'assemblage des arbres en a besoin. */
export function codeSessionOf(entry: LiveConversation): CodeSession & { projectId: string | null } {
  return {
    id: entry.conversation.id,
    title: entry.conversation.title,
    agent: entry.conversation.agent,
    worktreeId: entry.conversation.worktreeId,
    tone: liveState({ status: entry.status, busy: entry.running }),
    status: entry.status,
    at: entry.since,
    projectId: entry.conversation.projectId,
  }
}

/**
 * Les arbres d'un projet, jugés (`lib/code-model.ts`), à partir des requêtes que
 * l'Activité lit déjà : l'état des worktrees, les PR, les cartes et les sessions vivantes.
 * Aucune commande git ne part d'ici.
 */
export function useCodeData(projectId: string | undefined, project: ProjectDto | undefined): CodeData & { pending: boolean } {
  const git = Boolean(project?.git)
  const { data: statuses, isPending } = useWorktreeStatuses(git ? projectId : undefined)
  const { data: pullRequests } = usePullRequests(git ? projectId : undefined)
  const { data: cards } = useCards(projectId)
  const { data: conversations } = useAllConversations()
  const mine = useMemo(
    () => (conversations ?? []).filter((entry) => entry.projectId === projectId && entry.archivedAt === null),
    [conversations, projectId],
  )
  const live = useLiveConversations(mine)

  return useMemo(() => {
    const sessions = live.map(codeSessionOf)
    const data = project
      ? codeDataOf({ project, statuses, pullRequests, cards: cards ?? [], sessions, now: Date.now() })
      : { base: null, trees: [], branches: [], forge: false }
    return { ...data, pending: git && isPending }
  }, [live, project, statuses, pullRequests, cards, git, isPending])
}
