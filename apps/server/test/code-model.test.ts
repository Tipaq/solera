import assert from 'node:assert/strict'
import { test } from 'node:test'
import { type CardDto, type LooseBranchDto, type ProjectPullRequestDto, type WorktreeStatusDto } from '@solera/protocol'
import type { TreeFields, TreeRow, CodeSession } from '../../web/src/lib/code-model.js'

const { VERDICT_ORDER, verdictOf, sortTrees, codeDataOf } = await import('../../web/src/lib/code-model.js')
const { pluralIn } = await import('../../web/src/lib/i18n/plural.js')

const DAY = 86_400_000
const NOW = 1_800_000_000_000

const fields = (over: Partial<TreeFields> = {}): TreeFields => ({
  key: '/w/feat',
  root: false,
  id: 'w1',
  name: 'feat/12-truc',
  branch: 'feat/12-truc',
  path: '/w/feat',
  external: false,
  state: 'unmerged',
  sessions: [],
  anySessionId: null,
  card: null,
  pr: null,
  ahead: 2,
  behind: 0,
  uncommitted: 0,
  conflicts: false,
  unmergedCommits: true,
  sizeBytes: null,
  lastUsedAt: NOW - DAY,
  ...over,
})

const row = (over: Partial<TreeFields> = {}): TreeRow => {
  const base = fields(over)
  return { ...base, ...verdictOf(base, NOW) }
}

const session = (tone: CodeSession['tone'], id = `s-${tone}`) => ({ id, title: id, agent: 'claude' as const, tone: tone! })
const pr = (state: ProjectPullRequestDto['state'], number = 7) => ({ number, url: `https://forge/pr/${number}`, state })

/* ------------------------------------------------------------------ T-10.1 */

test('verdict : chaque cas, avec sa raison', () => {
  const cases: [string, Partial<TreeFields>, string, { id: string; count?: number }][] = [
    ['racine propre', { root: true, state: 'root', uncommitted: 0 }, 'root', { id: 'root' }],
    ['racine sale', { root: true, state: 'root', uncommitted: 3 }, 'root', { id: 'rootDirty', count: 3 }],
    ['dossier disparu', { state: 'missing' }, 'missing', { id: 'missing' }],
    ['illisible', { state: 'unreadable' }, 'missing', { id: 'unreadable' }],
    ['session qui attend', { sessions: [session('awaiting')] }, 'waiting', { id: 'waiting' }],
    ['session en erreur', { sessions: [session('broken')] }, 'waiting', { id: 'waiting' }],
    ['session qui tourne', { sessions: [session('working')] }, 'active', { id: 'active' }],
    ['fusionné avec du non commité', { state: 'dirty', pr: pr('merged'), uncommitted: 2 }, 'merged-dirty', { id: 'mergedDirty', count: 2 }],
    ['fusionné propre', { state: 'merged', unmergedCommits: false }, 'clean', { id: 'clean' }],
    ['PR fusionnée, contenu pas encore', { state: 'unmerged', pr: pr('merged') }, 'clean', { id: 'clean' }],
    ['PR ouverte', { pr: pr('checks') }, 'review', { id: 'review' }],
    ['PR en brouillon', { pr: pr('draft') }, 'review', { id: 'draft' }],
    ['abandonné', { lastUsedAt: NOW - 20 * DAY }, 'stale', { id: 'stale', count: 20 }],
    ['vide', { state: 'empty', ahead: 0, unmergedCommits: false }, 'empty', { id: 'empty' }],
    ['en suspens', {}, 'wip', { id: 'wip' }],
  ]
  for (const [label, over, verdict, reason] of cases) {
    const result = verdictOf(fields(over), NOW)
    assert.equal(result.verdict, verdict, label)
    assert.deepEqual(result.reason, reason, label)
  }
})

test('verdict : le plus urgent l’emporte, dans l’ordre de T-10.1', () => {
  // La racine reste la racine, même quand une session y attend.
  assert.equal(verdictOf(fields({ root: true, state: 'root', sessions: [session('awaiting')] }), NOW).verdict, 'root')
  // Un dossier disparu prime sur la session qui y attendait.
  assert.equal(verdictOf(fields({ state: 'missing', sessions: [session('awaiting')] }), NOW).verdict, 'missing')
  // Attendre prime sur tourner.
  assert.equal(verdictOf(fields({ sessions: [session('working'), session('awaiting')] }), NOW).verdict, 'waiting')
  // Une session qui tourne prime sur la fusion.
  assert.equal(verdictOf(fields({ state: 'merged', sessions: [session('working')] }), NOW).verdict, 'active')
  // Fusionné prime sur la PR ouverte et sur l'abandon.
  assert.equal(verdictOf(fields({ state: 'merged', lastUsedAt: NOW - 90 * DAY }), NOW).verdict, 'clean')
  // Une PR ouverte prime sur l'abandon.
  assert.equal(verdictOf(fields({ pr: pr('ready'), lastUsedAt: NOW - 90 * DAY }), NOW).verdict, 'review')
  // L'abandon prime sur le vide.
  assert.equal(verdictOf(fields({ state: 'empty', lastUsedAt: NOW - 90 * DAY }), NOW).verdict, 'stale')
})

test('verdict : abandonné au-delà de 14 jours seulement, jamais sans date', () => {
  assert.equal(verdictOf(fields({ lastUsedAt: NOW - 14 * DAY }), NOW).verdict, 'wip')
  assert.equal(verdictOf(fields({ lastUsedAt: NOW - 14 * DAY - 1 }), NOW).verdict, 'stale')
  assert.equal(verdictOf(fields({ lastUsedAt: null }), NOW).verdict, 'wip')
})

test('arbres : triés dans l’ordre d’affichage, puis le plus récent d’abord', () => {
  const trees = [
    row({ key: 'clean', state: 'merged' }),
    row({ key: 'wip-old', lastUsedAt: NOW - 3 * DAY }),
    row({ key: 'root', root: true, state: 'root' }),
    row({ key: 'wip-new', lastUsedAt: NOW - DAY }),
    row({ key: 'missing', state: 'missing' }),
    row({ key: 'waiting', sessions: [session('awaiting')] }),
  ]
  assert.deepEqual(sortTrees(trees).map((tree) => tree.key), ['root', 'waiting', 'wip-new', 'wip-old', 'clean', 'missing'])
  assert.deepEqual(VERDICT_ORDER, ['root', 'waiting', 'active', 'review', 'merged-dirty', 'stale', 'wip', 'empty', 'clean', 'missing'])
})

/* ------------------------------------------------------------------ rattachement au fil */

const conversations = [
  { id: 'c-root', worktreeId: null, card: null },
  { id: 'c-tree', worktreeId: 'w1', card: { number: 40 } },
  { id: 'c-other', worktreeId: 'w2', card: { number: 41 } },
]

test('pluriel : la règle de la langue, 0 au singulier en français (#270)', () => {
  assert.deepEqual([0, 1, 1.5, 2, 40].map((count) => pluralIn('fr', count)), ['one', 'one', 'one', 'other', 'other'])
  assert.deepEqual([0, 1, 2, 40].map((count) => pluralIn('en', count)), ['other', 'one', 'other', 'other'])
})

/* ------------------------------------------------------------------ l'assemblage */

const status = (over: Partial<WorktreeStatusDto>): WorktreeStatusDto => ({
  id: 'w1', name: 'feat/12-truc', path: '/w/feat', branch: 'feat/12-truc', external: false, state: 'unmerged',
  ahead: 1, behind: 2, modified: 1, untracked: 2, conflicts: false, unmergedCommits: true, mergedPullRequest: null,
  head: 'abc', lastCommitAt: NOW - 3 * DAY, lastEditAt: NOW - 2 * DAY, conversations: [], sizeBytes: null, card: null, cardSource: null, ...over,
})

const card = (number: number, over: Partial<CardDto> = {}): CardDto =>
  ({ id: `k${number}`, number, title: `Carte ${number}`, parent: null, children: [], column: 'in_progress', ...over }) as CardDto

test('assemblage : la racine sur sa vraie branche, les arbres jugés, les tailles mesurées, rien de simulé', () => {
  const cards = [card(164), card(12, { parent: { id: 'k164', number: 164, title: 'Carte 164', column: 'in_progress' } }), card(30)]
  const sessions: CodeSession[] = [
    { id: 's-root', title: 'r', agent: 'claude', worktreeId: null, tone: 'working', at: NOW - 1000 },
    { id: 's-old', title: 'o', agent: 'codex', worktreeId: 'w1', tone: null, at: NOW - 5 * DAY },
    { id: 's-new', title: 'n', agent: 'claude', worktreeId: 'w1', tone: 'awaiting', at: NOW - DAY },
  ]
  const data = codeDataOf({
    project: { workspacePath: '/p', git: { branch: 'feat/repointage', changedFiles: 3 } },
    statuses: {
      base: 'main', computedAt: NOW, fresh: true, rootSizeBytes: 2_000_000_000, sizesPending: true,
      worktrees: [
        // Le serveur a tranché : la carte de l'arbre est celle de sa session.
        status({ sizeBytes: 450_000_000, card: { id: 'k12', number: 12 }, cardSource: 'session' }),
        status({ id: null, name: 'jalon/164-x', path: '/w/j', branch: 'jalon/164-x', external: true, state: 'merged', mergedPullRequest: 9, unmergedCommits: false, modified: 0, untracked: 0, card: { id: 'k164', number: 164 }, cardSource: 'name' }),
      ],
      branches: [loose('feat/77-y', false)],
      branchesPending: false,
    },
    pullRequests: { available: true, fetchedAt: NOW, pullRequests: [{ number: 5, url: 'u5', title: 't', branch: 'feat/12-truc', base: 'main', state: 'ready', checks: { passed: 1, pending: 0, failed: [] }, review: null, updatedAt: NOW }] },
    cards,
    sessions,
    now: NOW,
  })

  assert.equal(data.base, 'main')
  assert.equal(data.forge, true)
  const [root, tree, jalon] = data.trees
  assert.equal(root!.root, true)
  assert.equal(root!.branch, 'feat/repointage')
  assert.equal(root!.uncommitted, 3)
  assert.equal(root!.sizeBytes, 2_000_000_000)
  assert.deepEqual(root!.sessions.map((entry) => entry.id), ['s-root'])

  assert.equal(tree!.verdict, 'waiting')
  assert.deepEqual(tree!.sessions.map((entry) => entry.id), ['s-new'])
  assert.equal(tree!.anySessionId, 's-new')
  assert.deepEqual(tree!.card, { id: 'k12', number: 12, title: 'Carte 12', milestone: { id: 'k164', number: 164, title: 'Carte 164' }, source: 'session' })
  assert.deepEqual(tree!.pr, { number: 5, url: 'u5', state: 'ready' })
  assert.equal(tree!.uncommitted, 3)
  assert.equal(tree!.lastUsedAt, NOW - DAY)
  assert.equal(tree!.sizeBytes, 450_000_000)

  assert.equal(jalon!.verdict, 'clean')
  assert.equal(jalon!.key, '/w/j')
  assert.deepEqual(jalon!.pr, { number: 9, url: null, state: 'merged' })
  assert.deepEqual(jalon!.card, { id: 'k164', number: 164, title: 'Carte 164', milestone: null, source: 'name' })
  assert.equal(jalon!.sizeBytes, null, 'pas encore mesuré')

  assert.deepEqual(data.branches, [loose('feat/77-y', false)])
})

test("assemblage : la carte d'un arbre est celle du serveur, rien n'est deviné du nom", () => {
  const data = codeDataOf({
    project: { workspacePath: '/p', git: null },
    statuses: {
      base: 'main', computedAt: NOW, fresh: true,
      worktrees: [
        status({ id: 'w1', path: '/w/a', branch: 'feat/12-truc', card: null, cardSource: null }),
        status({ id: 'w2', path: '/w/b', branch: 'feat/x', card: { id: 'k30', number: 30 }, cardSource: 'created' }),
        // Une carte que la liste du client ne connaît pas (encore) : rien plutôt qu'une carte vide.
        status({ id: 'w3', path: '/w/c', branch: 'feat/y', card: { id: 'k99', number: 99 }, cardSource: 'session' }),
      ],
      branches: [],
      branchesPending: false,
    },
    pullRequests: undefined,
    cards: [card(12), card(30)],
    sessions: [{ id: 's', title: 's', agent: 'claude', worktreeId: 'w1', tone: null, at: NOW }],
    now: NOW,
  })
  const byKey = new Map(data.trees.map((tree) => [tree.key, tree.card]))
  assert.equal(byKey.get('/w/a'), null)
  assert.deepEqual(byKey.get('/w/b'), { id: 'k30', number: 30, title: 'Carte 30', milestone: null, source: 'created' })
  assert.equal(byKey.get('/w/c'), null)
})

test('assemblage : hors dépôt, ni racine ni arbres', () => {
  const data = codeDataOf({ project: { workspacePath: '/p', git: null }, statuses: undefined, pullRequests: undefined, cards: [], sessions: [], now: NOW })
  assert.deepEqual(data.trees, [])
  assert.equal(data.base, null)
  assert.equal(data.forge, false)
})

function loose(name: string, merged: boolean, extra: Partial<LooseBranchDto> = {}): LooseBranchDto {
  return {
    name, merged, remoteOnly: false, head: 'h', subject: null, lastCommitAt: null, ahead: null, behind: null, recentCommits: [], card: null, cardSource: null,
    ...extra,
  }
}
