import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { eq } from 'drizzle-orm'
import {
  attachments,
  cardBlocks,
  cardIssues,
  cardNotes,
  cardRefs,
  cardRelations,
  cards,
  conversations,
  events,
  instructions,
  projectActions,
  projects,
  worktrees,
} from '@solera/db'
import { listComponentsTool } from '../src/design-system/mcp-tools.js'
import type { McpToolContext } from '../src/mcp/tools.js'
import { indexConversation } from '../src/search/search-index.js'
import { directCall, git, harness, sameCall, sameMerged, sameCatalog } from './mcp-legacy-responses.js'
import { sessionScope } from './session-mcp-support.js'

/**
 * Les outils de lecture portés dans le serveur (#363, ADR 0004) rendent ce que rendait
 * l'ancien `.mjs`, sur la même base : catalogue par portée, puis réponses.
 */

type Harness = Awaited<ReturnType<typeof harness>>

const MINUTE = 60_000

/** Un message du fil, journalisé comme le fait le serveur, et indexé pour la recherche. */
function message(h: Harness, conversationId: string, seq: number, role: 'user' | 'assistant', text: string, extra: object = {}) {
  h.db.insert(events).values({
    conversationId,
    seq,
    ts: Date.UTC(2026, 11, 1) + seq * 1000,
    type: 'message.completed',
    payload: JSON.stringify({ type: 'message.completed', role, blocks: [{ type: 'text', text }], ...extra }),
  }).run()
}

function edit(h: Harness, conversationId: string, seq: number, path: string, ago: number, action = 'modified') {
  h.db.insert(events).values({
    conversationId,
    seq,
    ts: Date.now() - ago,
    type: 'file.edited',
    payload: JSON.stringify({ type: 'file.edited', path, action }),
  }).run()
}

function card(h: Harness, number: number, values: Partial<typeof cards.$inferInsert> = {}) {
  h.db.insert(cards).values({
    id: `card-${number}`, projectId: 'project', number, title: `Carte ${number}`, column: 'todo', position: number,
    createdBy: 'owner', createdAt: 1, updatedAt: 1, acceptedAt: 1, ...values,
  } as typeof cards.$inferInsert).run()
}

test('lectures : le même catalogue, mémoire, design system et fil libre compris', async (t) => {
  const h = await harness(t)
  h.conversation('author')
  h.conversation('free', { projectId: null })
  const memoryDir = join(h.dir, 'memory')

  const plain = await sameCatalog(h.session(sessionScope({ projectId: 'project', conversationId: 'author' })))
  for (const name of ['search_history', 'read_conversation', 'list_sessions', 'list_cards', 'read_card', 'list_actions', 'read_instructions']) {
    assert.ok(plain.includes(name), name)
  }
  assert.ok(!plain.includes('read_memory') && !plain.includes('list_components'))
  const full = await sameCatalog(
    h.session(sessionScope({ projectId: 'project', conversationId: 'author', memoryDir, designSystemState: join(h.dir, 'ds.json') })),
  )
  for (const name of ['read_memory', 'list_components', 'read_component', 'show_prototype']) assert.ok(full.includes(name), name)
  // Un fil libre lit la mémoire de ses fils libres, et la partie globale de SOLERA.md sans `scope`.
  const free = await sameCatalog(h.session(sessionScope({ conversationId: 'free', memoryDir, designSystemState: join(h.dir, 'ds.json') })))
  assert.deepEqual(free.filter((name) => name.startsWith('read_')).sort(), ['read_instructions', 'read_memory'])
})

test('search_history et read_conversation : mêmes réponses, fil long compris', async (t) => {
  const h = await harness(t)
  h.conversation('author')
  h.conversation('other', { title: 'La migration des jetons', createdAt: Date.UTC(2026, 10, 30) })
  h.conversation('archived', { archivedAt: 1 })
  h.conversation('empty')
  h.db.insert(projects).values({ id: 'elsewhere', name: 'Ailleurs', workspacePath: h.dir, ownerId: 'owner', visibility: 'private', createdAt: 1 }).run()
  h.conversation('foreign', { projectId: 'elsewhere' })
  message(h, 'other', 1, 'user', 'Migrer les jetons vers argon2, sans casser les sessions.')
  message(h, 'other', 2, 'assistant', 'Fait : les jetons sont migrés.')
  message(h, 'other', 3, 'assistant', 'Un sous-agent', { parentToolCallId: 'tool-1' })
  message(h, 'archived', 1, 'user', 'Les jetons archivés.')
  message(h, 'author', 1, 'user', 'Mes propres jetons.')
  message(h, 'foreign', 1, 'user', 'Des jetons ailleurs.')
  // Un fil plus long que la borne de lecture : le compte des élidés ne doit pas en souffrir.
  h.conversation('long')
  message(h, 'long', 1, 'user', `La demande. ${'d'.repeat(6000)}`)
  for (let seq = 2; seq <= 620; seq++) message(h, 'long', seq, seq % 2 ? 'user' : 'assistant', `Message ${seq} ${'x'.repeat(seq === 619 ? 7000 : 90)}`)
  for (const id of ['other', 'archived', 'author', 'foreign', 'long']) indexConversation(h.db, id)

  const author = h.session(sessionScope({ projectId: 'project', conversationId: 'author' }))
  assert.match((await sameCall(author, 'search_history', { query: 'jetons' })).text, /^1 session\(s\) pour « jetons »/)
  await sameCall(author, 'search_history', { query: 'jetons "argon2' })
  await sameCall(author, 'search_history', { query: 'message', limit: 0 })
  await sameCall(author, 'search_history', { query: 'message', limit: 2.5 })
  await sameCall(author, 'search_history', { query: 'introuvable' })
  await sameCall(author, 'search_history', { query: '  ' })

  assert.match((await sameCall(author, 'read_conversation', { id: 'other' })).text, /## Agent\nFait : les jetons sont migrés\.$/)
  await sameCall(author, 'read_conversation', { id: ' session:other ' })
  await sameCall(author, 'read_conversation', { id: 'foreign' })
  await sameCall(author, 'read_conversation', { id: 'empty' })
  await sameCall(author, 'read_conversation', { id: 'other', before: 1 })
  await sameCall(author, 'read_conversation', { id: 'empty', before: 3 })
  const long = await sameCall(author, 'read_conversation', { id: 'long' })
  const cursor = Number(/before=(\d+)/.exec(long.text)?.[1])
  assert.ok(cursor > 2, long.text.slice(0, 300))
  await sameCall(author, 'read_conversation', { id: 'long', before: cursor })
  await sameCall(author, 'read_conversation', { id: 'long', before: 3 })
  await sameCall(author, 'read_conversation', { id: 'long', before: 1.5 })
})

test('list_sessions, find_file_edits et count_active_sessions : mêmes réponses', async (t) => {
  const h = await harness(t)
  h.conversation('author')
  const tree = join(h.dir, 'tree')
  git(h.repo, 'worktree', 'add', '-q', '-b', 'feat/x', tree)
  await writeFile(join(tree, 'dirty.txt'), 'x')
  h.db.insert(worktrees).values({ id: 'tree', projectId: 'project', name: 'feat/x', path: tree, baseRef: 'main', createdBy: 'owner', createdAt: 1 }).run()
  h.conversation('busy', { status: 'running', updatedAt: Date.now() - 3 * 60 * MINUTE })
  h.conversation('looping', { loopCount: 2, backgroundCount: 1, updatedAt: Date.now() - 2 * 60 * MINUTE })
  h.conversation('recent', { worktreeId: 'tree', updatedAt: Date.now() - 5 * MINUTE })
  h.conversation('old', { updatedAt: Date.now() - 30 * MINUTE })
  h.conversation('gone', { archivedAt: 1, status: 'running' })
  h.conversation('waiting', { status: 'awaiting_input', projectId: null })

  const author = h.session(sessionScope({ projectId: 'project', conversationId: 'author' }))
  await sameMerged(author, 'list_sessions', {}, 'list_sessions', { within_minutes: 15 })
  assert.match((await sameMerged(author, 'list_sessions', { within_minutes: 60 }, 'list_sessions', { within_minutes: 60 })).text, /worktree feat\/x, branche feat\/x, 1 fichier\(s\) modifié\(s\)/)
  await sameCall(author, 'list_sessions', { within_minutes: 0 })
  await sameMerged(author, 'count_active_sessions', {}, 'list_sessions', { count: true })
  h.db.update(conversations).set({ status: 'running' }).where(eq(conversations.id, 'author')).run()
  await sameMerged(author, 'count_active_sessions', {}, 'list_sessions', { count: true })
  h.db.update(conversations).set({ status: 'idle', loopCount: 0, backgroundCount: 0 }).run()
  await sameMerged(author, 'count_active_sessions', {}, 'list_sessions', { count: true })
  h.db.update(projects).set({ workspacePath: join(h.dir, 'absent') }).run()
  await sameCall(author, 'list_sessions', { within_minutes: 1440 })

  // Les éditions : celles du même arbre seulement, par chemin, par nom, ou toutes.
  edit(h, 'busy', 1, 'src/a.ts', 10 * MINUTE)
  edit(h, 'busy', 2, 'src/a.ts', 5 * MINUTE)
  // Une seconde d'écart : à la même milliseconde, l'ordre de la liste serait celui de SQLite.
  for (let i = 0; i < 10; i++) edit(h, 'old', 1 + i, `src/f${i}.ts`, 20 * MINUTE + i * 1000, i ? 'modified' : 'created')
  edit(h, 'recent', 1, 'src/a.ts', MINUTE)
  edit(h, 'looping', 1, 'docs/ancien.md', 5 * 60 * MINUTE, 'deleted')
  await sameMerged(author, 'find_file_edits', {}, 'list_sessions', { file: '*' })
  await sameMerged(author, 'find_file_edits', { path: './src/a.ts' }, 'list_sessions', { file: './src/a.ts' })
  await sameMerged(author, 'find_file_edits', { path: 'a.ts' }, 'list_sessions', { file: 'a.ts' })
  await sameMerged(author, 'find_file_edits', { path: 'docs/ancien.md' }, 'list_sessions', { file: 'docs/ancien.md' })
  await sameMerged(author, 'find_file_edits', { path: 'docs/ancien.md', within_minutes: 600 }, 'list_sessions', { file: 'docs/ancien.md', within_minutes: 600 })
  await sameMerged(author, 'find_file_edits', { path: 'rien.ts' }, 'list_sessions', { file: 'rien.ts' })
  h.db.update(conversations).set({ status: 'idle' }).run()
  await sameMerged(author, 'find_file_edits', { within_minutes: 30 }, 'list_sessions', { file: '*', within_minutes: 30 })
  for (let i = 0; i < 45; i++) h.conversation(`many-${i}`)
  for (let i = 0; i < 45; i++) edit(h, `many-${i}`, 1, 'src/a.ts', MINUTE + (i + 1) * 1000)
  assert.match((await sameMerged(author, 'find_file_edits', { path: 'src/a.ts' }, 'list_sessions', { file: 'src/a.ts' })).text, /Liste plafonnée à 40/)
  // Une session inconnue n'a pas d'arbre : elle voit tous ceux du projet.
  await sameMerged(h.session(sessionScope({ projectId: 'project', conversationId: 'stranger' })), 'find_file_edits', { path: 'src/a.ts' }, 'list_sessions', { file: 'src/a.ts' })
})

test('list_cards et read_card : mêmes réponses, liens et notes compris', async (t) => {
  const h = await harness(t)
  const day = 86_400_000
  card(h, 2, { title: 'Le jalon', dueAt: Date.now() - 2 * day, column: 'in_progress' })
  card(h, 1, { column: 'in_progress', description: 'Le travail, en détail.\n\n'.repeat(20), parentId: 'card-2', dueAt: Date.now() + 3 * day })
  card(h, 3, { acceptedAt: null })
  card(h, 4, { toClarifySince: Date.now() - 90 * MINUTE })
  card(h, 5, { column: 'done', description: '' })
  card(h, 6, { column: 'abandoned' })
  h.conversation('author', { cardId: 'card-1' })
  h.conversation('helper', { cardId: 'card-1', status: 'running', worktreeId: null, title: 'Aide' })
  h.db.insert(worktrees).values({ id: 'tree', projectId: 'project', name: 'feat/y', path: h.dir, baseRef: 'main', createdBy: 'owner', createdAt: 1 }).run()
  h.conversation('treed', { cardId: 'card-1', worktreeId: 'tree', loopCount: 1 })
  h.db.insert(cardIssues).values({ cardId: 'card-1', projectId: 'project', provider: 'github', externalId: '7', url: 'https://example.test/issues/7', state: 'closed', createdAt: 1, updatedAt: 1 }).run()
  h.db.insert(cardBlocks).values([
    { sourceId: 'card-4', targetId: 'card-1', createdAt: 1 },
    { sourceId: 'card-1', targetId: 'card-5', createdAt: 1 },
  ]).run()
  h.db.insert(cardRelations).values([
    { sourceId: 'card-6', targetId: 'card-1', kind: 'related', createdAt: 1 },
    { sourceId: 'card-1', targetId: 'card-3', kind: 'duplicate_of', createdAt: 1 },
    { sourceId: 'card-5', targetId: 'card-1', kind: 'duplicate_of', createdAt: 1 },
  ]).run()
  h.db.insert(cardRefs).values([{ sourceId: 'card-1', targetId: 'card-4' }, { sourceId: 'card-6', targetId: 'card-1' }]).run()
  h.db.insert(cardNotes).values([
    { id: 'n1', cardId: 'card-1', conversationId: 'helper', body: 'Note de l’aide.', createdAt: Date.now() - 2 * 60 * MINUTE },
    { id: 'n2', cardId: 'card-1', conversationId: 'author', body: 'Ma note.', createdAt: Date.now() - MINUTE },
    { id: 'n3', cardId: 'card-1', userId: 'owner', body: 'Note de Owner.', createdAt: Date.now() },
    { id: 'n4', cardId: 'card-1', conversationId: 'disparue', body: 'Orpheline.', createdAt: Date.now() },
  ]).run()
  h.db.insert(attachments).values({
    id: 'att', cardId: 'card-1', userId: 'owner', filename: 'maquette.png', mimeType: 'image/png', sizeBytes: 1234, storagePath: '/data/att/maquette.png', createdAt: 1,
  }).run()

  const author = h.session(sessionScope({ projectId: 'project', conversationId: 'author' }))
  assert.match((await sameCall(author, 'list_cards', {})).text, /#1 \[en cours\] Carte 1, échéance .*, enfant de #2 « Le jalon », 3 session\(s\) <- celle de cette session/)
  await sameCall(author, 'list_cards', { column: 'todo' })
  await sameCall(author, 'list_cards', { column: 'review' })
  await sameCall(author, 'list_cards', { column: 'nulle-part' })
  for (const number of [1, 2, 3, 4, 5, 6]) await sameCall(author, 'read_card', { number })
  await sameCall(author, 'read_card', { number: 99 })
  await sameCall(author, 'read_card', { number: 1.5 })
  for (let number = 10; number < 50; number++) card(h, number)
  assert.match((await sameCall(author, 'list_cards', {})).text, /carte\(s\) de plus ne sont pas rendues\. Filtrer par colonne/)
  // Une autre session du projet ne voit pas la carte comme la sienne.
  h.conversation('plain')
  await sameCall(h.session(sessionScope({ projectId: 'project', conversationId: 'plain' })), 'read_card', { number: 1 })
})

test('list_actions, read_memory et read_instructions : mêmes réponses', async (t) => {
  const h = await harness(t)
  h.conversation('author')
  h.conversation('free', { projectId: null })
  const memoryDir = join(h.dir, 'memory')
  const author = h.session(sessionScope({ projectId: 'project', conversationId: 'author', memoryDir }))
  const free = h.session(sessionScope({ conversationId: 'free', memoryDir }))

  await sameCall(author, 'list_actions', {})
  const action = (id: string, values: Partial<typeof projectActions.$inferInsert>) =>
    h.db.insert(projectActions).values({ id, projectId: 'project', label: id, kind: 'task', command: 'pnpm test', createdAt: Number(id.slice(1)), updatedAt: 1, ...values }).run()
  action('a1', { approvedAt: 1, subdir: 'apps/web', description: 'Les tests.', command: 'pnpm i\npnpm test' })
  action('a2', { kind: 'service', url: 'http://127.0.0.1:{port}', placement: 'per-worktree' })
  action('a3', { kind: 'service', placement: 'branch', pinnedBranch: 'main', cadence: JSON.stringify({ kind: 'cron', expression: '0 8 * * *' }), scheduleEnabled: true, nextRunAt: Date.UTC(2026, 11, 4, 8), stopCadence: JSON.stringify({ kind: 'interval', minutes: 60 }) })
  action('a4', { cadence: JSON.stringify({ kind: 'once', at: Date.UTC(2026, 11, 5) }), onDemand: false })
  action('a5', { cadence: '{illisible', kind: 'service', placement: 'root' })
  assert.match((await sameCall(author, 'list_actions', {})).text, /placement `branch` : toujours sur `main`/)

  await sameCall(author, 'read_memory', {})
  await mkdir(memoryDir)
  await sameCall(author, 'read_memory', {})
  await writeFile(join(memoryDir, 'port.md'), '---\nname: port\n---\n5174.')
  await writeFile(join(memoryDir, 'notes.txt'), 'ignoré')
  await sameCall(author, 'read_memory', {})
  await writeFile(join(memoryDir, 'MEMORY.md'), '- [port](port.md)\n\n')
  await writeFile(join(memoryDir, 'a.md'), 'A.')
  assert.match((await sameCall(author, 'read_memory', {})).text, /Notes : a\.md, port\.md\.$/)
  await sameCall(free, 'read_memory', {})
  await sameCall(author, 'read_memory', { file: 'port.md' })
  await sameCall(author, 'read_memory', { file: ' absent.md ' })
  await sameCall(author, 'read_memory', { file: '../secret.md' })
  await sameCall(h.session(sessionScope({ projectId: 'project', conversationId: 'author', memoryDir: join(h.dir, 'nulle-part') })), 'read_memory', {})

  await sameCall(author, 'read_instructions', {})
  h.db.insert(instructions).values([
    { id: 'project', projectId: 'project', content: '- Répondre court.', updatedAt: 1 },
    { id: 'global', projectId: null, content: '- Tutoyer.', updatedAt: 1 },
  ]).run()
  await sameCall(author, 'read_instructions', {})
  await sameCall(author, 'read_instructions', { scope: 'global' })
  await sameCall(free, 'read_instructions', {})
  await sameCall(free, 'read_instructions', { scope: 'project' })
  h.db.update(projects).set({ instructionsMode: 'repo' }).run()
  await sameCall(author, 'read_instructions', {})
  await sameCall(author, 'read_instructions', { scope: 'global' })
  h.db.update(projects).set({ instructionsMode: null }).run()
  await sameCall(author, 'read_instructions', {})
})

/** Un faux Storybook : ses manifestes, son index, et le fichier d'état que le serveur tiendrait. */
async function storybook(t: TestContext, h: Harness) {
  const ds = join(h.dir, 'ds')
  const prototypes = join(h.dir, 'prototypes')
  const own = join(prototypes, 'project')
  await mkdir(join(ds, 'src'), { recursive: true })
  await mkdir(own, { recursive: true })
  await mkdir(join(prototypes, 'other'), { recursive: true })
  await writeFile(
    join(ds, 'src', 'Button.tsx'),
    "import type { Size } from './types'\n\n/** La variante. */\nexport type Variant = 'primary' | 'ghost'\n\nexport function Button() {}\n",
  )
  await writeFile(join(ds, 'src', 'types.ts'), "/** Une taille. */\nexport interface Size {\n  value: Tone\n}\n\nexport type Tone = 'a' | 'b';\n")
  await writeFile(join(own, 'Card.stories.tsx'), 'export default {}')
  await writeFile(join(own, 'Broken.stories.tsx'), 'export default {')
  await writeFile(join(prototypes, 'other', 'X.stories.tsx'), 'export default {}')

  const components = {
    'primitives-button': {
      id: 'primitives-button', name: 'Button', path: './src/Button.stories.tsx',
      import: "import { Icon } from '@ds/icons';\nimport {\n  Button,\n} from '@ds/ui';",
      description: 'Un bouton.\nSur deux lignes. Puis une autre phrase.',
      jsDocTags: { summary: ['Le bouton'], deprecated: 'non' },
      reactDocgen: {
        description: 'Le bouton du DS.',
        definedInFile: join(ds, 'src', 'Button.tsx'),
        exportName: 'Button',
        props: {
          variant: { required: true, tsType: { name: 'Variant' }, description: ' La variante. ' },
          size: { type: { name: 'Size' }, defaultValue: { value: "'md'" } },
          onClick: { tsType: { raw: '(event: MouseEvent) => void', name: 'signature' } },
        },
        composes: ['HTMLButtonElement'],
      },
      stories: [{ name: 'Défaut', description: 'Le défaut.', snippet: '<Button variant="primary" />' }, { name: 'Nu' }],
    },
    broken: { id: 'broken', name: 'Broken', path: join(own, 'Broken.stories.tsx'), error: { message: 'SyntaxError: fin inattendue\nligne 2' } },
    'proto-card': { id: 'proto-card', name: 'ProtoCard', path: join(own, 'Card.stories.tsx') },
    'other-x': { id: 'other-x', name: 'X', path: join(prototypes, 'other', 'X.stories.tsx') },
  }
  const docs = {
    'principes--docs': {
      id: 'principes--docs', title: 'Principes', path: './docs/principes.mdx',
      content: "import { Meta } from '@storybook/blocks'\n\n<Meta title=\"Principes\" />\n\n# Principes\n\nLa sobriété d'abord. Ensuite le reste.\n\nSuite.",
    },
  }
  const story = (name: string, exportName: string, tags: string[] = []) => ({
    id: `proto-card--${exportName.toLowerCase()}`, type: 'story', name, title: 'Proto/Card', exportName, importPath: join(own, 'Card.stories.tsx'), tags,
  })
  const index = { entries: { a: story('Défaut', 'Default', ['candidate']), b: story('Autre', 'Other'), c: { ...story('Doc', 'Doc'), type: 'docs' } } }
  let docsStatus = 200
  const server = createServer((request, response) => {
    const body = request.url === '/manifests/components.json' ? { components } : request.url === '/manifests/docs.json' ? docs : request.url === '/index.json' ? index : null
    const status = request.url === '/manifests/docs.json' ? docsStatus : body ? 200 : 404
    response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => server.close())
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const file = join(h.dir, 'storybook.json')
  const state = (values: object = {}) =>
    writeFile(file, JSON.stringify({ path: ds, status: 'ready', url, pid: null, error: null, log: join(ds, 'storybook.log'), base: '/ds/jeton/', prototypes, hooked: true, updatedAt: 1, ...values }))
  await state()
  return { file, state, setDocsStatus: (status: number) => (docsStatus = status) }
}

test('outils du design system : mêmes réponses, prototypes compris', async (t) => {
  const h = await harness(t)
  h.conversation('author')
  const sb = await storybook(t, h)
  const author = h.session(sessionScope({ projectId: 'project', conversationId: 'author', designSystemState: sb.file }))

  const list = await sameCall(author, 'list_components', {})
  assert.match(list.text, /## Candidats de ce projet\n.*\n- `proto-card` \*\*ProtoCard\*\*/)
  assert.ok(!list.text.includes('other-x'))
  const button = await sameCall(author, 'read_component', { id: 'button' })
  assert.match(button.text, /## Types cités par les props\n```ts\n\/\*\* La variante\. \*\/\nexport type Variant/)
  assert.match(button.text, /export type Tone = 'a' \| 'b'/)
  await sameCall(author, 'read_component', { id: 'proto-card' })
  // `read_component` lit aussi les pages (#366) : l'absente n'est ni l'un ni l'autre. Le
  // manifeste de pages servi ici n'a pas de clé `docs` : aucune page ne s'y trouve.
  const unknown = (id: string) => `Aucun composant ni page « ${id} » dans le design system. list_components donne les identifiants.`
  await directCall(author, 'read_component', { id: 'other-x' }, { isError: true, text: unknown('other-x') })
  await sameCall(author, 'read_component', { id: ' ' })
  await directCall(author, 'read_component', { id: 'principes--docs' }, { isError: true, text: unknown('principes--docs') })
  await directCall(author, 'read_component', { id: 'absente' }, { isError: true, text: unknown('absente') })

  assert.match((await sameCall(author, 'show_prototype', { file: 'Card.stories.tsx' })).text, /URL: \/ds\/jeton\/iframe\.html\?id=proto-card--default&viewMode=story/)
  await sameCall(author, 'show_prototype', { file: join(h.dir, 'prototypes', 'project', 'Card.stories.tsx'), story: 'Autre' })
  await sameCall(author, 'show_prototype', { file: 'Card.stories.tsx', story: 'Nope' })
  await sameCall(author, 'show_prototype', { file: '../other/X.stories.tsx' })
  await sameCall(author, 'show_prototype', { file: 'Absent.stories.tsx' })
  await sameCall(author, 'show_prototype', { file: ' ' })
  // Un fichier que Storybook n'indexe pas : l'outil attend l'index, puis lit l'erreur au
  // manifeste. Seul le serveur : l'attente dépasse celle du banc pour l'ancien `.mjs`.
  const broken = await author.served.call('show_prototype', { file: 'Broken.stories.tsx' })
  assert.equal(broken.isError, true)
  assert.match(broken.text, /^Aucune story dans `.*Broken\.stories\.tsx`\. Storybook n'a pas su le lire :\n\nSyntaxError: fin inattendue\nligne 2\n\nLe journal du Storybook est /)

  // Les pages absentes du manifeste ne cassent pas la liste ; un Storybook en échec ou sans prototypes le dit.
  // Sans manifeste de pages, un composant se lit encore, et l'identifiant inconnu le dit.
  sb.setDocsStatus(404)
  await sameCall(author, 'list_components', {})
  await directCall(author, 'read_component', { id: 'principes--docs' }, {
    isError: true,
    text: "Aucun composant « principes--docs » dans le design system, et ses pages ne se lisent pas. Le Storybook du design system (<dir>/ds) ne publie pas de manifeste de pages. Il faut Storybook 10.3 ou plus et `features: { componentsManifest: true }` dans son `.storybook/main.ts`.",
  })
  assert.match((await directCall(author, 'read_component', { id: 'button' }, { text: /^# Button/ })).text, /## Props/)
  sb.setDocsStatus(500)
  await directCall(author, 'read_component', { id: 'principes--docs' }, {
    isError: true,
    text: 'Aucun composant « principes--docs » dans le design system, et ses pages ne se lisent pas. Le Storybook du design system a répondu 500.',
  })
  await sb.state({ hooked: false })
  await sameCall(author, 'show_prototype', { file: 'Card.stories.tsx' })
  await sb.state({ base: '' })
  await sameCall(author, 'show_prototype', { file: 'Card.stories.tsx' })
  await sb.state({ status: 'failed', error: 'EADDRINUSE' })
  await sameCall(author, 'list_components', {})
  await sb.state({ url: 'http://127.0.0.1:1' })
  await directCall(author, 'read_component', { id: 'principes--docs' }, {
    isError: true,
    text: 'Le Storybook du design system (http://127.0.0.1:1) ne répond pas : fetch failed',
  })
})

test("l'attente d'un Storybook qui démarre cède à l'annulation", async (t) => {
  const h = await harness(t)
  const sb = await storybook(t, h)
  await sb.state({ status: 'starting' })
  const controller = new AbortController()
  const ctx = {
    caller: { kind: 'session', grant: { id: 'g', conversationId: 'author', scope: sessionScope({ projectId: 'project', conversationId: 'author', designSystemState: sb.file }) } },
    app: { db: h.db },
    services: {},
    signal: controller.signal,
  } as unknown as McpToolContext
  const started = Date.now()
  setTimeout(() => controller.abort(), 200)
  await assert.rejects(Promise.resolve(listComponentsTool.handler({}, ctx)), { name: 'AbortError' })
  assert.ok(Date.now() - started < 5000)
})
