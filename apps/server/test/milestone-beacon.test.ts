import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { CardDto, CardLinkDto, CardRefinementDto, CardRunDto } from '@solera/protocol'

const { horizonOf } = await import('../../web/src/lib/milestone-model.js')
const { beaconOf, beaconProgress, MATURITY_RANK } = await import(
  '../../web/src/lib/milestone-beacon.js'
)

/* ------------------------------------------------------------------ fixtures */

const NOW = new Date(2026, 10, 12, 10).getTime()
const DAY = 86_400_000

const link = (card: Pick<CardDto, 'id' | 'number' | 'title' | 'column'>): CardLinkDto => ({
  id: card.id,
  number: card.number,
  title: card.title,
  column: card.column,
})

const card = (number: number, extra: Partial<CardDto> = {}): CardDto =>
  ({
    id: `c-${number}`,
    projectId: 'p',
    number,
    title: `carte ${number}`,
    column: 'todo',
    dueAt: null,
    parent: null,
    children: [],
    branch: null,
    branchPr: null,
    refinement: null,
    acceptedAt: NOW - 10 * DAY,
    toClarifySince: null,
    createdAt: NOW - 10 * DAY,
    conversations: [],
    blocks: [],
    blockedBy: [],
    ...extra,
  }) as CardDto

function milestone(number: number, kids: CardDto[], extra: Partial<CardDto> = {}): CardDto[] {
  const parent = card(number, extra)
  for (const kid of kids) kid.parent = link(parent)
  parent.children = kids.map(link)
  return [parent, ...kids]
}

const refining: CardRefinementDto = {
  conversationId: 'split-1', title: 'Affinage', status: 'running', mode: 'questions', createdAt: NOW - DAY, draft: null, change: null,
}

const run = (cardId: string, extra: Partial<CardRunDto> = {}) =>
  ({ id: `run-${cardId}`, cardId, state: 'running', mode: 'auto', concurrency: 2, createdAt: NOW - 3 * DAY, cards: [], ...extra }) as CardRunDto

/** Un jalon de chaque étape, numérotés à rebours de leur rang pour que le tri se voie. */
function horizon() {
  const cards = [
    ...milestone(10, []), // idée
    ...milestone(11, [], { refinement: refining }), // à affiner
    ...milestone(12, [card(120, { toClarifySince: NOW - DAY })]), // à régler
    ...milestone(13, [card(130)]), // prêt
    ...milestone(14, [card(140)]), // lancé
    ...milestone(15, [card(150)]), // lancé, après le 14
    ...milestone(16, [card(160, { column: 'done' })]), // livré
    ...milestone(17, [card(170, { column: 'done' })]), // livré
  ]
  return horizonOf({ cards, runs: [run('c-15'), run('c-14')], requests: new Map() })
}

const numbers = (entries: { card: CardDto }[]) => entries.map((entry) => entry.card.number)

/* ------------------------------------------------------------------ A-3.3, A-3.9 */

test('A-3.3 : le rang suit la maturité, du lancé à l’idée', () => {
  const order = (['launched', 'ready', 'split', 'refine', 'idea'] as const).map((maturity) => MATURITY_RANK[maturity])
  assert.deepEqual(order, [...order].sort((a, b) => a - b))
  assert.equal(new Set(order).size, order.length)
})

test('A-3.3 : le jalon courant est le premier non livré par rang, puis par numéro', () => {
  const { current } = beaconOf(horizon())
  assert.equal(current?.card.number, 14)
})

// Sans drapeau (#449), une carte sans enfant n'est plus un jalon : l'idée et l'à affiner
// sans cartes ne paraissent plus, et Plus tard reste vide.
test('A-3.9 : Ensuite prend le lancé au-delà du premier, le prêt et l’à régler', () => {
  const { next, later, delivered } = beaconOf(horizon())
  assert.deepEqual(numbers(next), [15, 13, 12])
  assert.deepEqual(numbers(later), [])
  assert.equal(delivered, 2)
})

test('A-3.1 : sans jalon ouvert, pas de jalon courant ; les livrés se comptent quand même', () => {
  const cards = milestone(16, [card(160, { column: 'done' })])
  const beacon = beaconOf(horizonOf({ cards, runs: [], requests: new Map() }))
  assert.equal(beacon.current, null)
  assert.deepEqual(beacon.next, [])
  assert.deepEqual(beacon.later, [])
  assert.equal(beacon.delivered, 1)
})

/* ------------------------------------------------------------------ A-3.4 */

test('A-3.4 : l’avancement compte les faites sur les cartes non abandonnées', () => {
  const cards = milestone(90, [
    card(91, { column: 'done' }),
    card(92, { column: 'done' }),
    card(93, { column: 'done' }),
    card(94, { column: 'abandoned' }),
  ])
  const [entry] = horizonOf({ cards, runs: [], requests: new Map() })
  assert.deepEqual(beaconProgress(entry!), { done: 3, total: 3, share: 1 })
})
