/**
 * La chaîne « bloque » d'une carte, que le graphe des vagues éclaire au survol, sans
 * React ni DOM, et testée seule (`apps/server/test/card-chain.test.ts`).
 */

/** Ce que la chaîne lit d'une carte. */
export interface ChainCard {
  id: string
  blockedBy: readonly { id: string }[]
}

/**
 * La chaîne d'une carte : elle, tout ce qui la bloque en remontant, tout ce qu'elle
 * bloque en descendant — pas ses voisines par un bloqueur commun. C'est ce qui
 * s'éclaire au survol. `null` au repos.
 */
export function chainOf(cards: readonly ChainCard[], id: string | null): ReadonlySet<string> | null {
  if (id === null) return null
  const byId = new Map(cards.map((card) => [card.id, card]))
  const blocks = new Map<string, string[]>()
  for (const card of cards) {
    for (const blocker of card.blockedBy) blocks.set(blocker.id, [...(blocks.get(blocker.id) ?? []), card.id])
  }
  const seen = new Set<string>([id])
  const walk = (next: (at: string) => string[]) => {
    const stack = [id]
    while (stack.length) {
      for (const other of next(stack.pop()!)) {
        if (seen.has(other)) continue
        seen.add(other)
        stack.push(other)
      }
    }
  }
  walk((at) => (byId.get(at)?.blockedBy ?? []).map((blocker) => blocker.id).filter((other) => byId.has(other)))
  walk((at) => blocks.get(at) ?? [])
  return seen
}
