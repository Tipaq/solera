import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { CardDto, CardLinkDto, JournalEntryDto, CardRunDto, ProjectDto } from '@solera/protocol'
const { projectSummaries } = await import('../../web/src/lib/portfolio-overview.js')

/*
 * L'Aperçu du portefeuille (#237, `coque.md` PF-8 à PF-13) : ce que chaque projet
 * résume dans sa carte, les arbres du code en cours de tous les projets, et les derniers
 * événements, chacun avec son projet.
 */

const NOW = 1_800_000_000_000
const DAY = 86_400_000

const project = (id: string, name = id): ProjectDto => ({ id, name, image: null, color: null, archivedAt: null }) as ProjectDto

const link = (card: Pick<CardDto, 'id' | 'number' | 'title' | 'column'>): CardLinkDto => ({
  id: card.id,
  number: card.number,
  title: card.title,
  column: card.column,
})

const card = (projectId: string, number: number, extra: Partial<CardDto> = {}): CardDto =>
  ({
    id: `${projectId}-${number}`,
    projectId,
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

/** Un jalon et ses enfants, rattachés dans les deux sens. */
function milestone(projectId: string, number: number, kids: CardDto[], extra: Partial<CardDto> = {}): CardDto[] {
  const parent = card(projectId, number, extra)
  for (const kid of kids) kid.parent = link(parent)
  parent.children = kids.map(link)
  return [parent, ...kids]
}

const event = (projectId: string, at: number, id = `${projectId}-${at}`): JournalEntryDto =>
  ({ id, kind: 'note', at, title: id, projectId, cardNumber: null, source: null }) as JournalEntryDto

/* ------------------------------------------------------------------ PF-10 */

test('une carte par projet : ce qui attend, les sessions vivantes, les cartes ouvertes, le dernier événement', () => {
  const [summary] = projectSummaries({
    projects: [project('a')],
    cards: [
      card('a', 1),
      card('a', 2, { column: 'in_progress' }),
      card('a', 3, { column: 'done' }),
      card('a', 4, { column: 'abandoned' }),
      card('b', 5),
    ],
    runs: [],
    sessions: [
      { projectId: 'a', tone: 'awaiting' },
      { projectId: 'a', tone: 'broken' },
      { projectId: 'a', tone: 'working' },
      { projectId: 'a', tone: null },
      { projectId: 'b', tone: 'awaiting' },
    ],
    events: [event('a', NOW - 3 * DAY), event('a', NOW - DAY), event('b', NOW)],
  })
  assert.equal(summary?.waiting, 2, 'en attente ou en erreur : les deux te réclament')
  assert.equal(summary?.live, 3, 'une session au repos ne compte pas')
  assert.equal(summary?.open, 2, 'ni les faites ni les abandonnées, ni les cartes d’un autre projet')
  assert.equal(summary?.lastAt, NOW - DAY)
})

test('une parente ne compte pas dans les cartes ouvertes : ses enfants portent le travail', () => {
  const [summary] = projectSummaries({
    projects: [project('a')],
    cards: milestone('a', 1, [card('a', 2), card('a', 3)]),
    runs: [],
    sessions: [],
    events: [],
  })
  assert.equal(summary?.open, 2)
})

test('le jalon en cours : le premier non livré du phare, avec son avancement et son échéance', () => {
  const due = NOW + 5 * DAY
  const done = card('a', 11, { column: 'done' })
  const cards = [
    // Livré : toutes ses enfants sont faites.
    ...milestone('a', 1, [card('a', 2, { column: 'done' })], { column: 'done' }),
    ...milestone('a', 10, [done, card('a', 12), card('a', 13, { column: 'abandoned' })], { dueAt: due }),
  ]
  const [summary] = projectSummaries({ projects: [project('a')], cards, runs: [], sessions: [], events: [] })
  assert.deepEqual(summary?.milestone, { number: 10, title: 'carte 10', done: 1, total: 2, dueAt: due })
})

test('un jalon lancé passe devant un jalon prêt, comme au phare du projet', () => {
  const cards = [...milestone('a', 5, [card('a', 6)]), ...milestone('a', 8, [card('a', 9)])]
  const run = { cardId: 'a-8', state: 'running', concurrency: 2, createdAt: NOW - DAY } as CardRunDto
  const [ready] = projectSummaries({ projects: [project('a')], cards, runs: [], sessions: [], events: [] })
  const [launched] = projectSummaries({ projects: [project('a')], cards, runs: [run], sessions: [], events: [] })
  assert.equal(ready?.milestone?.number, 5)
  assert.equal(launched?.milestone?.number, 8)
})

test('sans jalon ouvert, la carte le dit', () => {
  const [summary] = projectSummaries({ projects: [project('a')], cards: [card('a', 1)], runs: [], sessions: [], events: [] })
  assert.equal(summary?.milestone, null)
  assert.equal(summary?.lastAt, null)
})

test('l’ordre des cartes : ce qui attend, puis ce qui tourne, puis l’activité, puis le nom', () => {
  const order = projectSummaries({
    projects: [project('calme', 'Calme'), project('vieux', 'Vieux'), project('tourne'), project('attend'), project('aube', 'Aube')],
    cards: [],
    runs: [],
    sessions: [
      { projectId: 'tourne', tone: 'working' },
      { projectId: 'tourne', tone: 'working' },
      { projectId: 'attend', tone: 'awaiting' },
    ],
    events: [event('vieux', NOW - 9 * DAY), event('calme', NOW - DAY)],
  }).map((entry) => entry.project.id)
  assert.deepEqual(order, ['attend', 'tourne', 'calme', 'vieux', 'aube'])
})

/* ------------------------------------------------------------------ PF-28 à PF-31 */

const projects = [project('a', 'Solera'), project('b', 'Atelier')]
