import { useMemo } from 'react'
import { CARDS, PROJECT } from '../board/card-fixtures'
import { loadedStatus } from '../../lib/card-state'
import { buildCardTree, indexTree, type CardNode } from '../../lib/card-tree'
import type { CardTree } from '../../lib/use-card-tree'
import type { SessionUsage } from './CardSessions'

/** Le board de démonstration en arbre, pour les stories de la page carte. */
export function useDemoTree(): CardTree {
  return useMemo(() => {
    const roots = buildCardTree({ projects: [PROJECT], cards: CARDS.map((card) => ({ ...card, project: PROJECT })), inbox: [], statusOf: loadedStatus, pullRequests: {}, showDone: true })
    return { roots, index: indexTree(roots), statusOf: loadedStatus }
  }, [])
}

/** Le nœud d'une carte du board de démonstration. */
export function demoNode(tree: CardTree, number: number): CardNode {
  return [...tree.index.byKey.values()].find((entry) => entry.card?.number === number)!
}

const HOUR = 60 * 60 * 1000

/** Des jetons et une dernière activité pour les sessions du board de démonstration. */
export const DEMO_USAGE: SessionUsage = new Map([
  ['c-old', { tokens: 184_000, createdAt: Date.now() - 140 * HOUR, updatedAt: Date.now() - 120 * HOUR }],
  ['c-here', { tokens: 57_000, createdAt: Date.now() - 2 * HOUR, updatedAt: Date.now() - 60_000 }],
])
