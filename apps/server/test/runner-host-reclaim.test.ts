import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { eq } from 'drizzle-orm'
import { conversations, openDatabase, permissionRequests, runMigrations, users } from '@solera/db'
import type { AgentRegistry } from '../src/agents/registry.js'
import type { AgentRunner, RunnerContext } from '../src/agents/types.js'
import type { Config } from '../src/config.js'
import { EventLog } from '../src/events/event-log.js'
import type { RunnerHosts } from '../src/runner-hosts/registry.js'
import type { SecretStore } from '../src/secrets/store.js'
import { SessionManager } from '../src/sessions/session-manager.js'

/**
 * La reprise au redémarrage vue du gestionnaire de sessions (#640) : une conversation
 * confiée à un hôte de runner attend son retour au lieu d'être marquée interrompue.
 */

async function harness(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'solera-reclaim-'))
  const { db, sqlite } = openDatabase(join(dir, 'test.sqlite'))
  runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
  t.after(async () => {
    sqlite.close()
    await rm(dir, { recursive: true, force: true })
  })
  db.insert(users).values({ id: 'owner', username: 'owner', displayName: 'owner', passwordHash: '', createdAt: 1 }).run()
  for (const id of ['hosted', 'local']) {
    db.insert(conversations)
      .values({ id, projectId: null, userId: 'owner', title: id, agent: 'claude', config: '{}', status: 'running', createdAt: 1, updatedAt: 1 })
      .run()
    db.insert(permissionRequests)
      .values({ id: `perm-${id}`, conversationId: id, seq: 1, toolName: 'Bash', input: '{}', status: 'pending', createdAt: 1 })
      .run()
  }
  const config = {
    paths: { threads: join(dir, 'threads') },
    limits: { maxConcurrentSessions: 4, sessionIdleTimeoutMin: 30 },
  } as unknown as Config
  const registry = { adapter: () => ({ steersImagesByPath: false }) } as unknown as AgentRegistry
  const log = new EventLog(db)
  const sessions = new SessionManager(db, log, config, registry, {} as SecretStore, {} as never, {} as never, {} as never)
  const forgotten: string[] = []
  const hosts = {
    reclaim: null,
    assigned: () => ['hosted'],
    forgetAssignment: (id: string) => void forgotten.push(id),
    close: () => undefined,
  } as unknown as RunnerHosts
  sessions.setRunnerHosts(hosts)
  // Le contexte d'une vraie conversation demande un projet et ses comptes : hors sujet ici.
  ;(sessions as unknown as { buildContext: () => RunnerContext }).buildContext = () => ({ environment: {} }) as RunnerContext
  const status = (id: string) => db.select().from(conversations).where(eq(conversations.id, id)).get()?.status
  const permission = (id: string) => db.select().from(permissionRequests).where(eq(permissionRequests.id, `perm-${id}`)).get()?.status
  return { db, log, sessions, hosts, forgotten, status, permission }
}

test('au démarrage, seule la conversation sans hôte est interrompue', async (t) => {
  const h = await harness(t)
  h.sessions.reclaimGraceMs = 60_000
  assert.deepEqual(h.sessions.recoverInterrupted(), ['local'])
  assert.equal(h.status('local'), 'interrupted')
  assert.equal(h.permission('local'), 'expired')
  assert.equal(h.status('hosted'), 'running')
  assert.equal(h.permission('hosted'), 'pending', 'la demande attend encore sa réponse')
})

test('l’hôte revenu reprend sa conversation, sans relance ni interruption', async (t) => {
  const h = await harness(t)
  h.sessions.reclaimGraceMs = 30
  h.sessions.recoverInterrupted()
  const runner = { conversationId: 'hosted' } as AgentRunner
  const reclaim = h.hosts.reclaim as NonNullable<RunnerHosts['reclaim']>
  assert.equal(reclaim('local', () => runner as never), false, 'pas confiée à un hôte')
  assert.equal(reclaim('hosted', () => runner as never), true)
  assert.equal(h.sessions.isWarm('hosted'), true)
  await new Promise((resolve) => setTimeout(resolve, 80))
  assert.equal(h.status('hosted'), 'running', 'le délai de grâce ne la touche plus')
  assert.deepEqual(h.forgotten, [])
})

test('sans retour de l’hôte dans le délai, la conversation est interrompue comme avant', async (t) => {
  const h = await harness(t)
  h.sessions.reclaimGraceMs = 20
  h.sessions.recoverInterrupted()
  await new Promise((resolve) => setTimeout(resolve, 80))
  assert.equal(h.status('hosted'), 'interrupted')
  assert.equal(h.permission('hosted'), 'expired')
  assert.deepEqual(h.forgotten, ['hosted'])
  const events = h.log.read('hosted', 0, 100).map((entry) => entry.event.type)
  assert.deepEqual(events.slice(-2), ['error', 'session.ended'])
  assert.equal((h.hosts.reclaim as NonNullable<RunnerHosts['reclaim']>)('hosted', () => ({}) as never), false, 'trop tard')
})
