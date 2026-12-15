import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { eq } from 'drizzle-orm'
import { conversations, openDatabase, projects, runMigrations, users } from '@solera/db'
import { transcriptFolderName } from '../src/agents/claude/transcript.js'
import type { Paths } from '../src/config.js'
import { leaveTheHost } from '../src/environments/kubernetes/leave-host.js'

test("dans le cluster, projets et sessions quittent la machine, et une session Claude ouverte retrouve son transcript dans le pod (#408)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'solera-leave-host-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { db, sqlite } = openDatabase(join(dir, 'test.sqlite'))
  t.after(() => sqlite.close())
  runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
  const hostClaude = join(dir, 'host-claude')
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = hostClaude
  t.after(() => {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
  })

  const workspace = join(dir, 'workspace', 'shop')
  db.insert(users).values({ id: 'u1', username: 'u1', displayName: 'u1', passwordHash: '', createdAt: 1 }).run()
  db.insert(projects).values({ id: 'p1', name: 'shop', workspacePath: workspace, ownerId: 'u1', visibility: 'private', createdAt: 1 }).run()
  db.insert(projects)
    .values({ id: 'p2', name: 'web', workspacePath: '/w/web', ownerId: 'u1', visibility: 'private', createdAt: 1, toolchain: 'devcontainer' })
    .run()
  const session = (id: string, values: Partial<typeof conversations.$inferInsert> = {}) =>
    db.insert(conversations)
      .values({ id, projectId: 'p1', userId: 'u1', title: id, agent: 'claude', config: '{}', status: 'idle', createdAt: 1, updatedAt: 1, ...values })
      .run()
  session('open', { agentSessionId: 'cli-1', config: JSON.stringify({ account: 'acc-1' }) })
  session('confined', { profile: 'workspace', agentSessionId: 'cli-2' })
  session('codex', { agent: 'codex', agentSessionId: 'cli-3' })
  session('task', { projectId: null, place: 'instance' })
  session('knowledge', { projectId: null, place: 'vault', config: JSON.stringify({ account: 'acc-1' }) })
  session('pod', { toolchain: 'devcontainer' })

  const folder = join(hostClaude, 'projects', transcriptFolderName(workspace))
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'cli-1.jsonl'), '{}\n')
  const paths = { data: dir, containerHomes: join(dir, 'container-homes') } as Paths

  const left = await leaveTheHost(db, paths, () => workspace)
  // Sans compte de Solera, une session Claude n'atteint plus sa connexion : signalée.
  assert.deepEqual(left, { projects: 1, conversations: 4, transcripts: 1, withoutClaudeAccount: ['confined'] })
  const toolchainOf = (id: string) => db.select().from(conversations).where(eq(conversations.id, id)).get()!.toolchain
  // Le vault se monte dans le pod des fils (#729) : une tâche Savoir y passe.
  assert.deepEqual(['open', 'confined', 'codex', 'pod', 'knowledge'].map(toolchainOf), ['devcontainer', 'devcontainer', 'devcontainer', 'devcontainer', 'devcontainer'])
  // Le lieu d'une tâche Instance n'est pas monté : elle reste sur la machine, que le résolveur refuse.
  assert.equal(toolchainOf('task'), 'machine')
  assert.ok(db.select().from(projects).all().every((project) => project.toolchain === 'devcontainer'))
  // Le profil ne bouge pas.
  assert.equal(db.select().from(conversations).where(eq(conversations.id, 'confined')).get()!.profile, 'workspace')
  assert.ok(existsSync(join(dir, 'container-homes', 'u1', 'claude', 'projects', transcriptFolderName(workspace), 'cli-1.jsonl')))

  // Une seconde fois, il n'y a plus rien à faire.
  assert.deepEqual(await leaveTheHost(db, paths, () => workspace), { projects: 0, conversations: 0, transcripts: 0, withoutClaudeAccount: [] })
})
