import { useMemo } from 'react'
import type { StatusOf } from './card-state'
import { buildCardTree, indexTree, type CardNode, type TreeIndex } from './card-tree'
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
 */
export function useCardTree({ showDone }: { showDone: boolean }): CardTree {
  const { projects } = usePortfolioLive()
  const { cards } = useAllCards(projects)
  const statusOf = useLiveCardStatuses(cards)
  const inbox = useInbox({ portfolio: true })
  const { data: prs } = usePortfolioPullRequests(true)
  const pullRequests = useMemo(
    () => Object.fromEntries(Object.entries(prs?.projects ?? {}).map(([id, list]) => [id, list.available ? list.pullRequests : []])),
    [prs],
  )
  const roots = useMemo(
    () => buildCardTree({ projects, cards, inbox, statusOf, pullRequests, showDone }),
    [projects, cards, inbox, statusOf, pullRequests, showDone],
  )
  const index = useMemo(() => indexTree(roots), [roots])
  return { roots, index, statusOf }
}
