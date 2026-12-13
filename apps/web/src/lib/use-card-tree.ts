import { useMemo } from 'react'
import type { StatusOf } from './card-state'
import { buildCardTree, indexTree, type CardAddress, type CardNode, type TreeIndex } from './card-tree'
import { useAllCards } from './cards'
import { useLiveCardStatuses } from './live-card-statuses'
import { usePortfolioLive } from './portfolio'
import { usePortfolioPullRequests } from './pull-requests'
import { useInbox } from './use-inbox'

export interface CardTree {
  roots: CardNode[]
  index: TreeIndex
  statusOf: StatusOf
}

/**
 * L'arbre des cartes de tous les projets visibles, avec ce qui t'attend, les sessions
 * vivantes et les PR. `showDone` garde les cartes terminées parmi les enfants.
 * `keep` garde une carte même abandonnée. `isPending` tant que les projets ou leurs cartes se chargent.
 */
export function useCardTree({ showDone, keep = null }: { showDone: boolean; keep?: CardAddress | null }): CardTree & { isPending: boolean } {
  const { projects, isPending: projectsPending } = usePortfolioLive()
  const { cards, isPending: cardsPending } = useAllCards(projects)
  const statusOf = useLiveCardStatuses(cards)
  const inbox = useInbox({ portfolio: true })
  const { data: prs } = usePortfolioPullRequests(true)
  const pullRequests = useMemo(
    () => Object.fromEntries(Object.entries(prs?.projects ?? {}).map(([id, list]) => [id, list.available ? list.pullRequests : []])),
    [prs],
  )
  const keepProject = keep?.projectId
  const keepNumber = keep?.number
  const roots = useMemo(
    () => buildCardTree({ projects, cards, inbox, statusOf, pullRequests, showDone, keep: keepProject && keepNumber !== undefined ? { projectId: keepProject, number: keepNumber } : null }),
    [projects, cards, inbox, statusOf, pullRequests, showDone, keepProject, keepNumber],
  )
  const index = useMemo(() => indexTree(roots), [roots])
  // Les projets, puis leurs cartes : tant que l'un manque, une carte absente n'est pas encore une carte introuvable.
  return { roots, index, statusOf, isPending: projectsPending || cardsPending }
}
