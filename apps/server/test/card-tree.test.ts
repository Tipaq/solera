import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { CardConversationDto, CardDto, CardLinkDto, ProjectDto } from '@solera/protocol'

const { buildCardTree, flattenTree, indexTree, ancestorsOf, projectKey } = await import('../../web/src/lib/card-tree.js')

const project = { id: 'p1', name: 'Solera' } as ProjectDto
const link = (card: CardDto): CardLinkDto => ({ id: card.id, number: card.number, title: card.title, column: card.column })
const card = (number: number, column: CardDto['column'], extra: Partial<CardDto> = {}) =>
  ({
    id: `c-${number}`, projectId: 'p1', project, number, title: `carte ${number}`, description: '', column, dueAt: null,
    parent: null, children: [], branch: null, branchPr: null, toClarifySince: null, conversations: [], blocks: [], blockedBy: [],
    ...extra,
  }) as unknown as CardDto & { project: ProjectDto }
const loaded = (entry: CardConversationDto) => entry.status
const build = (cards: ReturnType<typeof card>[], showDone = true) =>
  buildCardTree({ projects: [project], cards, inbox: [], statusOf: loaded, pullRequests: {}, showDone })

test('arbre : une mère prend l’état de ses enfants et compte ses feuilles', () => {
  const a = card(2, 'done')
  const b = card(3, 'todo', { toClarifySince: 1 })
  const mother = card(1, 'todo', { children: [link(a), link(b)] })
  const [root] = build([mother, { ...a, parent: link(mother) }, { ...b, parent: link(mother) }])
  const node = root!.children[0]!
  assert.equal(node.state, 'clarify')
  assert.equal(node.leaf, false)
  assert.deepEqual([node.done, node.total], [1, 2])
  assert.deepEqual(node.children.map((child) => child.card?.number), [3, 2])
})

test('arbre : les abandonnées disparaissent, les terminées seulement sans showDone', () => {
  const cards = [card(1, 'abandoned'), card(2, 'done'), card(3, 'review')]
  assert.deepEqual(build(cards)[0]!.children.map((node) => node.card?.number), [3, 2])
  assert.deepEqual(build(cards, false)[0]!.children.map((node) => node.card?.number), [3])
})

test('arbre : une feuille qui a une session au travail est en cours', () => {
  const running = { id: 's1', status: 'running', archivedAt: null, createdAt: 0 } as CardConversationDto
  const [root] = build([card(1, 'todo', { conversations: [running] })])
  assert.equal(root!.children[0]!.state, 'in_progress')
  assert.equal(root!.children[0]!.live.length, 1)
})

test('arbre : une feuille que seule sa session de découpage fait tourner n’est pas en cours (#474)', () => {
  const splitting = { id: 's1', status: 'running', archivedAt: null, createdAt: 0, split: true } as CardConversationDto
  const [root] = build([card(1, 'todo', { conversations: [splitting] })])
  assert.equal(root!.children[0]!.state, 'todo')
  assert.deepEqual(root!.children[0]!.live, [])
  // Elle reste listée parmi les sessions de la carte.
  assert.deepEqual(root!.children[0]!.sessions.map((entry) => entry.id), ['s1'])
})

test('arbre : un projet sans carte ouverte ni demande n’a pas de nœud', () => {
  assert.equal(build([card(1, 'done')], false).length, 0)
})

test('arbre : l’index retrouve les ancêtres d’une sous-carte', () => {
  const child = card(2, 'todo')
  const mother = card(1, 'todo', { children: [link(child)] })
  const roots = build([mother, { ...child, parent: link(mother) }])
  const index = indexTree(roots)
  assert.deepEqual(ancestorsOf('c-2', index.parentOf).map((node) => node.key), [projectKey('p1'), 'c-1'])
  assert.equal(flattenTree(roots).length, 3)
})

test('arbre : une carte dont la parente n’est pas chargée reste visible, à la racine', () => {
  const orphan = card(5, 'todo', { parent: { id: 'ailleurs', number: 99, title: 'ailleurs', column: 'todo' } })
  assert.deepEqual(build([orphan])[0]!.children.map((node) => node.card?.number), [5])
})

test('arbre : un cycle de parentes ne déborde pas la pile', () => {
  const a = card(1, 'todo')
  const b = card(2, 'todo')
  const cards = [{ ...a, children: [link(b)] }, { ...b, parent: link(a), children: [link(a)] }]
  assert.doesNotThrow(() => build(cards))
})

test('arbre : keep garde une abandonnée, à sa place sous sa mère, et close', () => {
  const dropped = card(2, 'abandoned')
  const mother = card(1, 'in_progress', { children: [link(dropped)] })
  const cards = [mother, { ...dropped, parent: link(mother) }]
  assert.equal(indexTree(build(cards)).byKey.has('c-2'), false)
  const roots = buildCardTree({ projects: [project], cards, inbox: [], statusOf: loaded, pullRequests: {}, showDone: true, keep: { projectId: 'p1', number: 2 } })
  const index = indexTree(roots)
  assert.equal(index.byKey.get('c-2')?.state, 'done')
  assert.equal(index.parentOf.get('c-2')?.key, 'c-1')
})
