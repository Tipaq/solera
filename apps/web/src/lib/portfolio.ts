import { useMemo } from 'react'
import { type CardDto, type ProjectDto } from '@solera/protocol'
import { useLiveConversations, type LiveConversation } from './activity'
import { useAllConversations } from './conversations'
import { useProjects } from './projects'

/** Une carte du portefeuille, qui sait d'où elle vient. */
export type PortfolioCard = CardDto & { project: ProjectDto }

/** Les projets visibles du portefeuille, et leurs conversations vivantes. */
export function usePortfolioLive(): { projects: ProjectDto[]; live: LiveConversation[]; isPending: boolean } {
  const { data: projects, isPending } = useProjects()
  const { data: conversations } = useAllConversations()
  const visible = useMemo(() => (projects ?? []).filter((project) => !project.archivedAt), [projects])
  const mine = useMemo(() => {
    const ids = new Set(visible.map((project) => project.id))
    return (conversations ?? []).filter((entry) => entry.projectId !== null && ids.has(entry.projectId))
  }, [conversations, visible])
  return { projects: visible, live: useLiveConversations(mine), isPending }
}
