import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { openDatabase, runMigrations } from '@solera/db'
import { EventLog } from '../src/events/event-log.js'

/**
 * Le relevé des questions ouvertes est appelé à chaque sondage des demandes en attente.
 * Sur un journal d'un million de lignes, un SCAN de `events` bloquait la boucle
 * d'événements près d'une seconde, assez pour que la sonde de santé tue le serveur (#428).
 */
test('les questions ouvertes se relèvent par index, sans parcourir le journal', () => {
  const { db, sqlite } = openDatabase(':memory:')
  try {
    runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))

    const statements: string[] = []
    const prepare = sqlite.prepare.bind(sqlite)
    sqlite.prepare = ((source: string) => {
      statements.push(source)
      return prepare(source)
    }) as typeof sqlite.prepare
    try {
      new EventLog(db).openAsyncQuestionConversationIds()
    } finally {
      sqlite.prepare = prepare
    }

    assert.equal(statements.length, 1)
    const plan = prepare(`EXPLAIN QUERY PLAN ${statements[0]}`).all() as { detail: string }[]
    const details = plan.map((row) => row.detail)
    assert.ok(details.some((detail) => detail.includes('idx_events_type')), details.join('\n'))
    assert.ok(!details.some((detail) => /^SCAN /.test(detail)), details.join('\n'))
  } finally {
    sqlite.close()
  }
})
