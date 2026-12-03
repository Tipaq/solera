import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { openDatabase, runMigrations } from '@solera/db'
import type { AgentRegistry } from '../src/agents/registry.js'
import type { AgentRunner, OutgoingAttachment } from '../src/agents/types.js'
import type { Config } from '../src/config.js'
import { EventLog } from '../src/events/event-log.js'
import type { SecretStore } from '../src/secrets/store.js'
import { SessionManager } from '../src/sessions/session-manager.js'

/**
 * Les pièces jointes d'un steer (#367) : le steer de Grok nomme les images par leur
 * chemin, qui doit donc être celui que l'agent lit dans son environnement.
 */

async function harness(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'solera-steer-attachments-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { db, sqlite } = openDatabase(join(dir, 'test.sqlite'))
  runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
  t.after(() => sqlite.close())
  const config = { paths: { threads: join(dir, 'threads') }, limits: { maxConcurrentSessions: 1, sessionIdleTimeoutMin: 30 } } as unknown as Config
  const sessions = new SessionManager(db, new EventLog(db), config, {} as AgentRegistry, {} as SecretStore, {} as never, {} as never)
  // Un environnement dont l'intérieur se lit sous `/inside`, comme un dev container.
  const environment = { pathInside: (path: string) => `/inside${path}` }
  const internals = sessions as unknown as {
    runners: Map<string, unknown>
    steerAttachments(conversationId: string, runner: AgentRunner, attachments: OutgoingAttachment[]): Promise<OutgoingAttachment[]>
  }
  internals.runners.set('conv', { environment })
  return internals
}

const image: OutgoingAttachment = { id: 'img', filename: 'capture.png', mimeType: 'image/png', sizeBytes: 4, path: '/data/attachments/img.png', inlineImage: true }
const file: OutgoingAttachment = { id: 'doc', filename: 'notes.txt', mimeType: 'text/plain', sizeBytes: 4, path: '/data/attachments/doc.txt', inlineImage: false }

test('un runner qui nomme les images par leur chemin les reçoit lisibles, toujours marquées en ligne', async (t) => {
  const internals = await harness(t)
  const shared = await internals.steerAttachments('conv', { steersImagesByPath: true } as AgentRunner, [image, file])
  assert.deepEqual(shared, [
    { ...image, path: '/inside/data/attachments/img.png' },
    { ...file, path: '/inside/data/attachments/doc.txt' },
  ])
})

test('les autres runners gardent leurs images sur l\'hôte : ils les envoient par leur contenu', async (t) => {
  const internals = await harness(t)
  const shared = await internals.steerAttachments('conv', {} as AgentRunner, [image, file])
  assert.deepEqual(shared, [image, { ...file, path: '/inside/data/attachments/doc.txt' }])
})
