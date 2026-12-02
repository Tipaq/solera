import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  cards,
  claudeAccounts,
  conversations,
  events,
  openDatabase,
  projects,
  runMigrations,
  users,
} from '@solera/db'
import { transcriptFolderName } from '../src/agents/claude/transcript.js'
import { importInstance } from '../src/relocate/import-instance.js'

const migrations = fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url))

/** Une instance de test : sa base, son dossier de données, son home Claude. */
function instance(t: TestContext, root: string, name: string, userId: string) {
  const home = join(root, name)
  const dataDir = join(home, '.local/share/solera')
  mkdirSync(dataDir, { recursive: true })
  const { db, sqlite } = openDatabase(join(dataDir, 'solera.db'))
  runMigrations(db, migrations)
  t.after(() => sqlite.close())
  db.insert(users).values({ id: userId, username: 'Tipaq', displayName: 'Tipaq', passwordHash: '', createdAt: 1 }).run()
  return { db, sqlite, home, dataDir, claudeHome: join(home, '.claude') }
}

function account(id: string, ownerId: string, email: string) {
  return { id, ownerId, email, ciphertext: 'x', iv: 'x', authTag: 'x', createdAt: 1, updatedAt: 1 }
}

test('une instance se verse dans une autre : projet commun fondu, utilisateur et compte retrouvés', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'solera-import-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const target = instance(t, root, 'pc', 'user-pc')
  const source = instance(t, root, 'serveur', 'user-serveur')
  const repo = '/home/node/workspace/solera'

  // La cible : le projet Solera, déjà avec sa conversation et son compte Claude.
  target.db.insert(projects).values({ id: 'p-pc', name: 'Solera', workspacePath: repo, ownerId: 'user-pc', visibility: 'private', createdAt: 1 }).run()
  target.db.insert(claudeAccounts).values(account('acc-pc', 'user-pc', 'tim@example.com')).run()

  // La source : le même dépôt sous un autre identifiant, un projet à elle, une
  // conversation hors projet, les fichiers qui vont avec.
  source.db.insert(projects).values([
    { id: 'p-srv', name: 'Solera', workspacePath: repo, ownerId: 'user-serveur', visibility: 'private', createdAt: 1 },
    { id: 'p-neuf', name: 'Neuf', workspacePath: '/home/node/workspace/neuf', ownerId: 'user-serveur', visibility: 'private', createdAt: 1 },
  ]).run()
  source.db.insert(claudeAccounts).values(account('acc-srv', 'user-serveur', 'tim@example.com')).run()
  const conversation = (id: string, projectId: string | null) => ({
    id, projectId, userId: 'user-serveur', title: id, agent: 'claude' as const,
    config: JSON.stringify({ agent: 'claude', account: 'acc-srv' }), status: 'idle' as const, createdAt: 1, updatedAt: 1,
  })
  source.db.insert(conversations).values([conversation('c-cv', null), conversation('c-projet', 'p-srv')]).run()
  source.db.insert(events).values({ conversationId: 'c-cv', seq: 1, ts: 1, type: 'user_message', payload: '{"text":"mon CV"}' }).run()
  source.sqlite.prepare(`INSERT INTO search_messages (text, conversation_id, seq, role, ts) VALUES ('mon CV', 'c-cv', 1, 'user', 1)`).run()

  const write = (path: string, text: string) => {
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, text)
  }
  write(join(source.dataDir, 'threads/c-cv/out/cv.pdf'), 'pdf')
  write(join(source.dataDir, 'memory/projects/p-srv/note.md'), 'du serveur')
  write(join(source.dataDir, 'memory/threads/user-serveur/MEMORY.md'), 'mémoire serveur')
  write(join(target.dataDir, 'memory/threads/user-pc/MEMORY.md'), '- mémoire PC\n')
  write(join(source.dataDir, 'memory/projects/p-srv/MEMORY.md'), '- [Note](note.md) du serveur\n')
  write(join(target.dataDir, 'memory/projects/p-pc/MEMORY.md'), '- [Autre](autre.md) du PC\n')

  // Une carte #1 de chaque côté, dans le projet qui fond : celle de la source prend #2.
  const card = (id: string, projectId: string, userId: string) => ({
    id, projectId, number: 1, title: id, column: 'todo' as const, createdBy: userId, createdAt: 1, updatedAt: 1,
  })
  target.db.insert(cards).values(card('carte-pc', 'p-pc', 'user-pc')).run()
  source.db.insert(cards).values(card('carte-srv', 'p-srv', 'user-serveur')).run()
  source.sqlite
    .prepare(
      `INSERT INTO scheduled_tasks (id, project_id, user_id, name, agent, config, prompt, max_duration_minutes, created_at, updated_at)
       VALUES ('tache', 'p-srv', 'user-serveur', 'tâche', 'claude', ?, 'go', 30, 1, 1)`,
    )
    .run(JSON.stringify({ agent: 'claude', account: 'acc-srv' }))
  const cwd = join(source.dataDir, 'threads/c-cv').replace(source.home, '/home/node')
  write(join(source.claudeHome, 'projects', transcriptFolderName(cwd), 's.jsonl'), '{}\n')

  const sources = { sqlite: source.sqlite, dataDir: source.dataDir, claudeHomes: [source.claudeHome] }
  const targets = { sqlite: target.sqlite, dataDir: target.dataDir, claudeHome: target.claudeHome }

  const dry = importInstance(sources, targets, { dryRun: true })
  assert.deepEqual(dry.errors, [])
  assert.equal(target.sqlite.prepare(`SELECT count(*) FROM conversations`).pluck().get(), 0)
  assert.ok(!existsSync(join(target.dataDir, 'threads/c-cv')))

  const report = importInstance(sources, targets)
  assert.deepEqual(report.errors, [])
  assert.deepEqual(
    report.projects.map((p) => [p.name, p.merged]),
    [['Solera', true], ['Neuf', false]],
  )

  // Le projet commun n'existe qu'une fois, et la conversation y est rattachée.
  const rows = target.sqlite.prepare(`SELECT id, project_id, user_id, config FROM conversations ORDER BY id`).all() as {
    id: string; project_id: string | null; user_id: string; config: string
  }[]
  assert.deepEqual(rows.map((r) => [r.id, r.project_id, r.user_id]), [['c-cv', null, 'user-pc'], ['c-projet', 'p-pc', 'user-pc']])
  assert.equal(JSON.parse(rows[0]!.config).account, 'acc-pc')
  assert.deepEqual(target.sqlite.prepare(`SELECT id FROM projects ORDER BY id`).pluck().all(), ['p-neuf', 'p-pc'])
  assert.equal(target.sqlite.prepare(`SELECT owner_id FROM projects WHERE id = 'p-neuf'`).pluck().get(), 'user-pc')
  assert.equal(target.sqlite.prepare(`SELECT count(*) FROM events`).pluck().get(), 1)
  assert.equal(target.sqlite.prepare(`SELECT count(*) FROM search_messages WHERE search_messages MATCH 'CV'`).pluck().get(), 1)
  // Les comptes ne voyagent pas : chiffrés par la clé de chaque instance.
  assert.deepEqual(target.sqlite.prepare(`SELECT id FROM claude_accounts`).pluck().all(), ['acc-pc'])

  // Les fichiers suivent, rangés sous les identifiants de la cible, sans rien écraser.
  assert.equal(readFileSync(join(target.dataDir, 'threads/c-cv/out/cv.pdf'), 'utf8'), 'pdf')
  assert.equal(readFileSync(join(target.dataDir, 'memory/projects/p-pc/note.md'), 'utf8'), 'du serveur')
  // Les index de mémoire se réunissent : l'agent voit les fiches des deux côtés.
  assert.equal(readFileSync(join(target.dataDir, 'memory/threads/user-pc/MEMORY.md'), 'utf8'), '- mémoire PC\n\nmémoire serveur\n')
  assert.equal(
    readFileSync(join(target.dataDir, 'memory/projects/p-pc/MEMORY.md'), 'utf8'),
    '- [Autre](autre.md) du PC\n\n- [Note](note.md) du serveur\n',
  )
  assert.deepEqual(
    target.sqlite.prepare(`SELECT id, number FROM cards ORDER BY number`).all(),
    [{ id: 'carte-pc', number: 1 }, { id: 'carte-srv', number: 2 }],
  )
  assert.match(report.notes.join('\n'), /#1 déjà pris, devient #2/)
  assert.equal(
    JSON.parse(target.sqlite.prepare(`SELECT config FROM scheduled_tasks`).pluck().get() as string).account,
    'acc-pc',
  )
  assert.ok(existsSync(join(target.claudeHome, 'projects', transcriptFolderName(cwd), 's.jsonl')))

  // Rejoué, l'import n'ajoute rien, index plein texte compris.
  const again = importInstance(sources, targets)
  assert.deepEqual(again.errors, [])
  assert.ok(again.tables.every((t) => t.inserted === 0))
  assert.equal(again.files.copied, 0)
  assert.equal(again.files.merged, 0)
  assert.equal(target.sqlite.prepare(`SELECT count(*) FROM search_messages`).pluck().get(), 1)
})

test('un utilisateur absent de la cible bloque l’import, sans rien écrire', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'solera-import-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const target = instance(t, root, 'pc', 'user-pc')
  const source = instance(t, root, 'serveur', 'user-serveur')
  source.sqlite.prepare(`UPDATE users SET username = 'autre'`).run()
  source.db.insert(conversations).values({
    id: 'c', projectId: null, userId: 'user-serveur', title: 'c', agent: 'claude', config: '{}', status: 'idle', createdAt: 1, updatedAt: 1,
  }).run()

  const report = importInstance(
    { sqlite: source.sqlite, dataDir: source.dataDir, claudeHomes: [] },
    { sqlite: target.sqlite, dataDir: target.dataDir, claudeHome: target.claudeHome },
  )
  assert.match(report.errors.join('\n'), /« autre » absent/)
  assert.equal(target.sqlite.prepare(`SELECT count(*) FROM conversations`).pluck().get(), 0)
})
