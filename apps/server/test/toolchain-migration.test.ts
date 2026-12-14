import assert from 'node:assert/strict'
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { conversations, openDatabase, projects, runMigrations } from '@solera/db'

const MIGRATIONS = fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url))

/** Le dossier des migrations, arrêté juste avant `tag` : une base d'avant. */
async function migrationsBefore(dir: string, tag: string): Promise<string> {
  const folder = join(dir, 'migrations')
  await cp(MIGRATIONS, folder, { recursive: true })
  const journalPath = join(folder, 'meta', '_journal.json')
  const journal = JSON.parse(await readFile(journalPath, 'utf8')) as { entries: { tag: string }[] }
  const cut = journal.entries.findIndex((entry) => entry.tag === tag)
  assert.notEqual(cut, -1, `migration ${tag} introuvable`)
  const kept = journal.entries.slice(0, cut)
  await writeFile(journalPath, JSON.stringify({ ...journal, entries: kept }, null, 2))
  for (const name of await readdir(folder)) {
    if (name.endsWith('.sql') && !kept.some((entry) => `${entry.tag}.sql` === name)) await rm(join(folder, name))
  }
  return folder
}

/** Les quatre clés d'avant D1, et ce qu'elles deviennent. */
const KEYS = [
  { where: 'host', confined: 0, toolchain: 'machine', profile: 'open' },
  { where: 'host', confined: 1, toolchain: 'machine', profile: 'workspace' },
  { where: 'devcontainer', confined: 0, toolchain: 'devcontainer', profile: 'open' },
  { where: 'devcontainer', confined: 1, toolchain: 'devcontainer', profile: 'workspace' },
] as const

test('migration 0094 : les quatre environnements des projets et des sessions deviennent chaîne d\'outils × profil', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'solera-toolchain-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { db, sqlite } = openDatabase(join(dir, 'solera.db'))
  t.after(() => sqlite.close())
  runMigrations(db, await migrationsBefore(dir, '0094_toolchain_profil'))
  sqlite.exec(`INSERT INTO users (id, username, display_name, password_hash, is_admin, created_at) VALUES ('owner', 'owner', 'owner', '', 0, 1)`)
  const project = sqlite.prepare(
    `INSERT INTO projects (id, name, workspace_path, owner_id, visibility, created_at, environment_where, environment_confined)
     VALUES (?, ?, ?, 'owner', 'private', 1, ?, ?)`,
  )
  const conversation = sqlite.prepare(
    `INSERT INTO conversations (id, user_id, title, agent, config, status, created_at, updated_at, environment_where, environment_confined)
     VALUES (?, 'owner', 't', 'claude', '{}', 'idle', 1, 1, ?, ?)`,
  )
  KEYS.forEach((key, index) => {
    project.run(`p${index}`, `p${index}`, join(dir, `p${index}`), key.where, key.confined)
    conversation.run(`c${index}`, key.where, key.confined)
  })

  runMigrations(db, MIGRATIONS)

  KEYS.forEach((key, index) => {
    const p = db.select().from(projects).all().find((row) => row.id === `p${index}`)!
    const c = db.select().from(conversations).all().find((row) => row.id === `c${index}`)!
    assert.deepEqual([p.toolchain, p.profile], [key.toolchain, key.profile], `projet ${key.where}/${key.confined}`)
    assert.deepEqual([c.toolchain, c.profile], [key.toolchain, key.profile], `session ${key.where}/${key.confined}`)
    // Pas encore passée par le résolveur : son premier démarrage écrira son moteur.
    assert.deepEqual([c.engineId, c.engineVersion, c.engineGuarantees], [null, null, null])
  })
})
