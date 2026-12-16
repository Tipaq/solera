import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { eq } from 'drizzle-orm'
import { agentRequests, conversations, openDatabase, projects, runMigrations, users } from '@solera/db'
import { DEFAULT_CLAUDE_CONFIG } from '@solera/protocol'
import type { AgentRegistry } from '../src/agents/registry.js'
import type { Config } from '../src/config.js'
import { EventLog } from '../src/events/event-log.js'
import { AgentRequests } from '../src/sessions/agent-requests.js'
import type { SessionManager } from '../src/sessions/session-manager.js'

/**
 * `move_conversation` désigne son projet par identifiant ou par nom : un nom se résout
 * sans tenir compte de la casse, parmi les projets non archivés que le propriétaire du
 * fil voit, et seulement s'il n'y en a qu'un.
 */
async function harness(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'solera-move-by-name-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { db, sqlite } = openDatabase(join(dir, 'test.sqlite'))
  runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
  t.after(() => sqlite.close())

  for (const id of ['owner', 'other']) {
    db.insert(users).values({ id, username: id, displayName: id, passwordHash: '', createdAt: 1 }).run()
  }
  const project = (id: string, name: string, extra: { ownerId?: string; archivedAt?: number } = {}) =>
    db
      .insert(projects)
      .values({ id, name, workspacePath: dir, ownerId: extra.ownerId ?? 'owner', visibility: 'private', createdAt: 1, ...(extra.archivedAt ? { archivedAt: extra.archivedAt } : {}) })
      .run()
  project('source', 'Source')
  project('target', 'Atelier')
  project('twin-a', 'Jumeau')
  project('twin-b', 'jumeau')
  project('old', 'Ancien', { archivedAt: 5 })
  project('hidden', 'Cachée', { ownerId: 'other' })
  db.insert(conversations)
    .values({
      id: 'session', projectId: 'source', userId: 'owner', title: 'Session', agent: 'claude',
      config: JSON.stringify({ ...DEFAULT_CLAUDE_CONFIG, projectFiling: 'ask' }), status: 'running',
      createdAt: 1, updatedAt: 1,
    })
    .run()

  const ctx = { db, config: { mcp: { projectFiling: true } } as unknown as Config }
  const requests = new AgentRequests(ctx, { statusBus: new EventEmitter() } as unknown as SessionManager, {} as AgentRegistry, new EventLog(db))

  return async (destination: string) => {
    // Une seule demande en attente à la fois : on repart d'une session sans demande.
    db.delete(agentRequests).where(eq(agentRequests.conversationId, 'session')).run()
    return requests.perform({ conversationId: 'session', projectId: 'source', userId: null }, 'move_conversation', { project: destination })
  }
}

test('move_conversation : un nom se résout sans la casse, un identifiant tel quel', async (t) => {
  const move = await harness(t)
  for (const wanted of ['Atelier', 'atelier', 'ATELIER', 'target']) {
    const outcome = await move(wanted)
    assert.equal(outcome.isError, false, `${wanted} : ${outcome.text}`)
    assert.match(outcome.text, /« Atelier »/)
  }
})

test('move_conversation : deux projets du même nom, un archivé, un invisible ou inconnu sont refusés', async (t) => {
  const move = await harness(t)
  for (const [wanted, refusal] of [
    ['Jumeau', /Plusieurs projets s'appellent « Jumeau » \(twin-a, twin-b\)/],
    ['Ancien', /Aucun projet « Ancien »/],
    ['Cachée', /Aucun projet « Cachée »/],
    ['Inconnu', /Aucun projet « Inconnu »/],
  ] as const) {
    const outcome = await move(wanted)
    assert.equal(outcome.isError, true, wanted)
    assert.match(outcome.text, refusal)
  }
})
