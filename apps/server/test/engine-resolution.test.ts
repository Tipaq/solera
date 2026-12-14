import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { eq } from 'drizzle-orm'
import { conversations, openDatabase, projects, runMigrations, users, type ConversationRow } from '@solera/db'
import { defaultConfigFor } from '@solera/protocol'
import type { AgentRegistry } from '../src/agents/registry.js'
import { dataPaths, type Config } from '../src/config.js'
import { EventLog } from '../src/events/event-log.js'
import type { SecretStore } from '../src/secrets/store.js'
import { engineColumns, engineOf, NO_ENGINE } from '../src/environments/environments.js'
import { ENGINES } from '../src/environments/engines.js'
import { SessionManager } from '../src/sessions/session-manager.js'

test('D3 : le lancement d\'une session écrit sur sa conversation le moteur retenu, et le récrit à chaque démarrage', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'solera-engine-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { db, sqlite } = openDatabase(join(dir, 'test.sqlite'))
  runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
  t.after(() => sqlite.close())
  db.insert(users).values({ id: 'owner', username: 'owner', displayName: 'Owner', passwordHash: '', createdAt: 1 }).run()
  const workspace = join(dir, 'project')
  await mkdir(workspace)
  db.insert(projects).values({ id: 'project', name: 'Projet', workspacePath: workspace, ownerId: 'owner', visibility: 'private', createdAt: 1 }).run()
  const registry = {
    adapter: () => ({ rawFormat: 'test@1', binary: 'claude', cli: { managedDir: join(dir, 'agents') } }),
  } as unknown as AgentRegistry
  const config = {
    server: { host: '0.0.0.0', port: 7517, publicUrl: '', agentUrl: '' },
    paths: { ...dataPaths(dir), threads: join(dir, 'threads'), memory: join(dir, 'memory'), attachments: join(dir, 'attachments'), skillLibrary: join(dir, 'skills') },
    limits: { maxConcurrentSessions: 2, sessionIdleTimeoutMin: 30 },
    mcp: { soleraServer: true, agentMemory: false, projectFiling: false, cardFiling: true, decisions: true },
    skills: {},
  } as unknown as Config
  const sessions = new SessionManager(db, new EventLog(db), config, registry, {} as SecretStore, {} as never, {} as never, {} as never)

  // Une conversation d'avant le résolveur : aucun moteur noté, et un moteur périmé pour l'autre cas.
  db.insert(conversations).values({
    id: 'c', projectId: 'project', userId: 'owner', title: 'c', agent: 'claude',
    config: JSON.stringify({ ...defaultConfigFor('claude'), account: null }), status: 'idle', createdAt: 1, updatedAt: 1,
  }).run()
  const row = () => db.select().from(conversations).where(eq(conversations.id, 'c')).get()!
  assert.equal(row().engineId, null)
  const launch = () => (sessions as unknown as { buildContext(row: ConversationRow): unknown }).buildContext(row())

  launch()
  assert.deepEqual([row().engineId, row().engineVersion, row().engineGuarantees], [
    'process', 1, { files: 'host', credentials: 'user', network: 'open', processes: 'detached', host: 'full' },
  ])

  db.update(conversations).set({ engineId: 'ancien', engineVersion: 0 }).run()
  launch()
  assert.deepEqual([row().engineId, row().engineVersion], ['process', 1])
})

test('D3 : l\'API rend le moteur que la conversation garde, null avant le résolveur', () => {
  const pod = ENGINES.find((engine) => engine.id === 'pod-machine')!
  assert.deepEqual(engineOf(engineColumns(pod)), { id: 'pod-machine', version: 1, guarantees: pod.guarantees })
  assert.equal(engineOf(NO_ENGINE), null)
})
