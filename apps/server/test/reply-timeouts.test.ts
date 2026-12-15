import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { apiTaskOptions, conversations, openDatabase, projects, runMigrations, users, type ConversationRow, type Db } from '@solera/db'
import { DEFAULT_CLAUDE_CONFIG, type SoleraEvent, type TaskReplyBody } from '@solera/protocol'
import { EventLog } from '../src/events/event-log.js'
import { createScheduledTask } from '../src/scheduler/tasks.js'
import type { SessionManager } from '../src/sessions/session-manager.js'
import { ReplyTimeouts } from '../src/sessions/reply-timeouts.js'

/**
 * Le délai de refus (D15, #687) : une demande restée sans réponse dans une session
 * autonome est refusée au bout du délai, et le run s'arrête. 15 min pour une session
 * déléguée, le réglage de la tâche pour un tir, plafonné par sa durée maximale.
 */

const MINUTE = 60_000

async function harness(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'solera-reply-timeouts-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { db, sqlite } = openDatabase(join(dir, 'test.sqlite'))
  runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
  t.after(() => sqlite.close())
  db.insert(users).values({ id: 'owner', username: 'owner', displayName: 'owner', passwordHash: '', createdAt: 1 }).run()
  db.insert(projects).values({ id: 'project', name: 'project', workspacePath: dir, ownerId: 'owner', visibility: 'private', createdAt: 1 }).run()

  const replies: { conversationId: string; requestId: string; body: TaskReplyBody }[] = []
  const terminated: string[] = []
  /** Le genre de la demande ouverte : le vrai gestionnaire ne répond qu'au bon. */
  let pendingKind: TaskReplyBody['kind'] = 'permission'
  const sessions = {
    async reply(conversationId: string, requestId: string, body: TaskReplyBody) {
      if (body.kind !== pendingKind) return false
      replies.push({ conversationId, requestId, body })
      return true
    },
    async terminate(conversationId: string) {
      terminated.push(conversationId)
    },
  } as unknown as SessionManager

  const log = new EventLog(db)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const timeouts = new ReplyTimeouts(db, log, sessions)
  timeouts.start()
  t.after(() => timeouts.stop())

  /** Le temps passe, puis les promesses du refus se déroulent. */
  const elapse = async (ms: number) => {
    t.mock.timers.tick(ms)
    for (let i = 0; i < 5; i++) await new Promise((done) => setImmediate(done))
  }
  const request = (conversationId: string, requestId: string, event?: Partial<SoleraEvent>) =>
    log.append(conversationId, {
      type: 'permission.requested',
      requestId,
      toolName: 'Bash',
      input: { command: 'rm -rf build' },
      title: null,
      description: null,
      displayName: null,
      suggestions: [],
      ...event,
    } as SoleraEvent)

  return {
    db,
    log,
    replies,
    terminated,
    elapse,
    request,
    setPendingKind: (kind: TaskReplyBody['kind']) => (pendingKind = kind),
  }
}

function conversation(db: Db, id: string, fields: Partial<ConversationRow> = {}): ConversationRow {
  const row = {
    id, projectId: 'project', worktreeId: null, cardId: null, userId: 'owner', title: id,
    titleSetByUser: false, agent: 'claude', toolchain: 'machine', profile: 'open', agentSessionId: null, forkedFromId: null,
    handoffFromId: null, createdByTokenId: null, originLabel: null, scheduleId: null, autonomous: false,
    config: JSON.stringify(DEFAULT_CLAUDE_CONFIG), status: 'awaiting_input',
    backgroundCount: 0, loopCount: 0, lastSeq: 0, lastNotableSeq: 0, turnCount: 0,
    journalBytes: 0, contextUsedTokens: null, contextMaxTokens: null, model: null,
    costUsd: 0, inputTokens: 0, outputTokens: 0, pinned: false, position: 0,
    archivedAt: null, createdAt: 1, updatedAt: 1,
    ...fields,
  } as ConversationRow
  db.insert(conversations).values(row).run()
  return row
}

function task(db: Db, maxDurationMinutes: number, replyTimeoutMinutes?: number) {
  return createScheduledTask(
    db,
    { projectId: 'project', userId: 'owner' },
    {
      name: 'Veille', agent: 'claude', config: DEFAULT_CLAUDE_CONFIG, prompt: 'Sonde les CLI.',
      cadence: null, overlapPolicy: 'skip', maxDurationMinutes, replyTimeoutMinutes, enabled: true,
    },
  )
}

test('une session déléguée sans réponse : la demande est refusée au bout de 15 min, et le run s’arrête', async (t) => {
  const h = await harness(t)
  conversation(h.db, 'delegated', { autonomous: true })
  h.request('delegated', 'req-1')

  await h.elapse(15 * MINUTE - 1)
  assert.deepEqual(h.replies, [], 'pas avant le délai')
  assert.deepEqual(h.terminated, [])

  await h.elapse(1)
  assert.deepEqual(h.replies, [
    { conversationId: 'delegated', requestId: 'req-1', body: { kind: 'permission', decision: 'denied', scope: 'once' } },
  ])
  assert.deepEqual(h.terminated, ['delegated'])
  // Le fil dit pourquoi il s'est arrêté : personne n'était là pour le voir.
  const [error] = h.log.latest('delegated', ['error'], 1)
  assert.equal(error?.event.type, 'error')
  assert.equal(error.event.type === 'error' && error.event.code, 'reply_timeout')
  assert.match(error.event.type === 'error' ? error.event.message : '', /15 min/)
})

test('une réponse donnée à temps désarme le délai', async (t) => {
  const h = await harness(t)
  conversation(h.db, 'delegated', { autonomous: true })
  h.request('delegated', 'req-1')
  await h.elapse(10 * MINUTE)
  h.log.append('delegated', { type: 'permission.resolved', requestId: 'req-1', decision: 'allowed', scope: 'once', decidedBy: 'owner' })

  await h.elapse(30 * MINUTE)
  assert.deepEqual(h.replies, [])
  assert.deepEqual(h.terminated, [])
})

test('un tir prend le délai de sa tâche, plafonné par sa durée maximale', async (t) => {
  const h = await harness(t)
  const short = task(h.db, 30, 5)
  const capped = task(h.db, 20, 40)
  const byDefault = task(h.db, 60)
  conversation(h.db, 'short', { autonomous: true, scheduleId: short.id })
  conversation(h.db, 'capped', { autonomous: true, scheduleId: capped.id })
  conversation(h.db, 'default', { autonomous: true, scheduleId: byDefault.id })
  h.request('short', 'req-short')
  h.request('capped', 'req-capped')
  h.request('default', 'req-default')

  await h.elapse(5 * MINUTE)
  assert.deepEqual(h.terminated, ['short'])
  await h.elapse(10 * MINUTE)
  assert.deepEqual(h.terminated, ['short', 'default'])
  await h.elapse(5 * MINUTE)
  assert.deepEqual(h.terminated, ['short', 'default', 'capped'])
})

test('une session ouverte par une personne attend aussi longtemps qu’il le faut', async (t) => {
  const h = await harness(t)
  conversation(h.db, 'human')
  h.request('human', 'req-1')
  await h.elapse(24 * 60 * MINUTE)
  assert.deepEqual(h.replies, [])
  assert.deepEqual(h.terminated, [])
})

test('une tâche de l’API garde l’échéance choisie par l’appelant, 0 compris', async (t) => {
  const h = await harness(t)
  conversation(h.db, 'api', { autonomous: true, createdByTokenId: null })
  h.db.insert(apiTaskOptions).values({ conversationId: 'api', webhookUrl: null, replyDeadlineSec: 90 }).run()
  conversation(h.db, 'api-patient', { autonomous: true })
  h.db.insert(apiTaskOptions).values({ conversationId: 'api-patient', webhookUrl: null, replyDeadlineSec: 0 }).run()
  h.request('api', 'req-api')
  h.request('api-patient', 'req-patient')

  await h.elapse(90_000)
  assert.deepEqual(h.terminated, ['api'])
  const [error] = h.log.latest('api', ['error'], 1)
  assert.match(error?.event.type === 'error' ? error.event.message : '', /90 s/)
  await h.elapse(24 * 60 * MINUTE)
  assert.deepEqual(h.terminated, ['api'], 'sans échéance, on attend')
})

test('une question, un plan ou une élicitation sans réponse sont refusés de même ; une question non bloquante n’arme rien', async (t) => {
  const h = await harness(t)
  conversation(h.db, 'delegated', { autonomous: true })
  h.log.append('delegated', { type: 'question.requested', requestId: 'aside', questions: [], blocking: false })
  await h.elapse(30 * MINUTE)
  assert.deepEqual(h.terminated, [])

  h.setPendingKind('question')
  h.log.append('delegated', { type: 'question.requested', requestId: 'q-1', questions: [], blocking: true })
  await h.elapse(15 * MINUTE)
  assert.deepEqual(h.replies.map((reply) => reply.body), [{ kind: 'question', status: 'cancelled', answers: {} }])
  assert.deepEqual(h.terminated, ['delegated'])
})

test('une demande déjà close à l’échéance n’arrête rien', async (t) => {
  const h = await harness(t)
  conversation(h.db, 'delegated', { autonomous: true })
  // Le runner s'est arrêté sans que la résolution arrive au journal : plus personne n'attend.
  h.setPendingKind('none' as TaskReplyBody['kind'])
  h.request('delegated', 'req-1')
  await h.elapse(15 * MINUTE)
  assert.deepEqual(h.terminated, [])
  assert.deepEqual(h.log.latest('delegated', ['error'], 1), [])
})
