import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import Fastify from 'fastify'
import { eq } from 'drizzle-orm'
import {
  conversations,
  openDatabase,
  permissionRequests,
  projects,
  runMigrations,
  scheduledTaskGrants,
  users,
} from '@solera/db'
import {
  DEFAULT_CLAUDE_CONFIG,
  MAX_TASK_GRANTS,
  taskGrantCovers,
  taskGrantFor,
  type SoleraEvent,
  type TaskGrantRule,
} from '@solera/protocol'
import { PendingInteractions } from '../src/agents/interactions.js'
import { describePermission } from '../src/agents/opencode/tools.js'
import type { AgentRegistry } from '../src/agents/registry.js'
import type { PermissionDecision, RunnerContext } from '../src/agents/types.js'
import type { AttachmentStore } from '../src/attachments/store.js'
import type { Config } from '../src/config.js'
import { EventLog } from '../src/events/event-log.js'
import { registerErrorHandler } from '../src/http/errors.js'
import { registerConversationRoutes } from '../src/http/routes/conversations.js'
import { registerScheduleRoutes } from '../src/http/routes/schedules.js'
import { grantsForConversation } from '../src/scheduler/task-grants.js'
import type { TaskScheduler } from '../src/scheduler/task-scheduler.js'
import { createScheduledTask, tasksToDto } from '../src/scheduler/tasks.js'
import type { SessionManager } from '../src/sessions/session-manager.js'
import type { WebhookService } from '../src/webhooks/service.js'

/** Les accords durables d'une tâche planifiée (D15, #689). */

test('un accord est étroit : la commande, le chemin ou l’URL exacte, jamais tout le shell ni toutes les éditions', () => {
  assert.deepEqual(taskGrantFor('Bash', { command: 'pnpm test' }), { toolName: 'Bash', match: 'pnpm test' })
  assert.deepEqual(taskGrantFor('Bash', { command: ['git', 'status'] }), { toolName: 'Bash', match: 'git status' })
  assert.deepEqual(taskGrantFor('Edit', { file_path: '/repo/a.ts', old_string: 'x' }), { toolName: 'Edit', match: '/repo/a.ts' })
  assert.deepEqual(taskGrantFor('WebFetch', { url: 'https://example.com' }), { toolName: 'WebFetch', match: 'https://example.com' })
  // Un outil MCP de Solera en lecture seule s'accorde en entier, sous ses deux noms.
  assert.deepEqual(taskGrantFor('mcp__solera__read_card', { number: 3 }), { toolName: 'mcp__solera__read_card', match: null })
  // `manage_actions` ne lit que lorsque tous ses changements sont des `list`.
  assert.deepEqual(taskGrantFor('mcp__solera__manage_actions', { changes: [{ type: 'list' }] }), { toolName: 'mcp__solera__manage_actions', match: null })
  assert.notEqual(taskGrantFor('mcp__solera__manage_actions', { changes: [{ type: 'list' }, { type: 'remove', id: 'a' }] })?.match, null)
  assert.deepEqual(taskGrantFor('solera/list_cards', {}), { toolName: 'solera/list_cards', match: null })
  // Tout autre outil MCP, pour ses arguments exacts seulement : clés triées.
  assert.deepEqual(taskGrantFor('mcp__github__list_prs', { state: 'open', repo: 'x' }), { toolName: 'mcp__github__list_prs', match: '{"repo":"x","state":"open"}' })
  assert.deepEqual(taskGrantFor('mcp__solera__push_branch', {}), { toolName: 'mcp__solera__push_branch', match: '{}' })

  // Sans cible, un outil qui exécute ou écrit ne s'accorde pas : ce serait un mode.
  assert.equal(taskGrantFor('Bash', {}), null)
  assert.equal(taskGrantFor('Bash', { command: '   ' }), null)
  assert.equal(taskGrantFor('Edit', { reason: 'hors du dossier', grantRoot: '/' }), null)
  // Un outil inconnu, ou mal nommé par l'adaptateur, exige une cible : liste blanche.
  assert.equal(taskGrantFor('doom_loop', { patterns: ['*'] }), null)
  assert.equal(taskGrantFor('SomeNewWriter', { content: 'x' }), null)
  assert.deepEqual(taskGrantFor('Grep', { pattern: 'TODO' }), { toolName: 'Grep', match: null })
  // Un patch sur plusieurs fichiers n'a pas de cible exacte.
  assert.equal(taskGrantFor('Edit', { file_path: '/repo/a.ts', patterns: ['/repo/a.ts', '/repo/b.ts'] }), null)
  assert.deepEqual(taskGrantFor('Edit', { file_path: '/repo/a.ts', patterns: ['/repo/a.ts'] }), { toolName: 'Edit', match: '/repo/a.ts' })
  // Un élargissement du sandbox, ou une sortie de plan, jamais.
  assert.equal(taskGrantFor('Permissions', { permissions: { network: { enabled: true } } }), null)
  assert.equal(taskGrantFor('ExitPlanMode', { plan: 'x' }), null)
})

test('un outil MCP inconnu n’est couvert que pour les mêmes arguments', () => {
  const grants = [taskGrantFor('db/query', { sql: 'select 1', limit: 5 })!]
  assert.equal(taskGrantCovers(grants, 'db/query', { limit: 5, sql: 'select 1' }), true)
  assert.equal(taskGrantCovers(grants, 'db/query', { sql: 'drop table users', limit: 5 }), false)
  assert.equal(taskGrantCovers(grants, 'db/query', { sql: 'select 1' }), false)
  assert.equal(taskGrantFor('db/query', { sql: 'x'.repeat(3000) }), null)
})

test('un accord ne couvre que la même commande, à la lettre', () => {
  const grants: TaskGrantRule[] = [{ toolName: 'Bash', match: 'pnpm test' }]
  assert.equal(taskGrantCovers(grants, 'Bash', { command: 'pnpm test' }), true)
  assert.equal(taskGrantCovers(grants, 'Bash', { command: 'pnpm test && rm -rf ~' }), false)
  assert.equal(taskGrantCovers(grants, 'Bash', { command: 'pnpm test ' }), false)
  assert.equal(taskGrantCovers(grants, 'Edit', { file_path: 'pnpm test' }), false)
  assert.equal(taskGrantCovers(grants, 'Bash', {}), false)
})

function interactions(grants: TaskGrantRule[] | undefined) {
  const emitted: SoleraEvent[] = []
  const opened: string[] = []
  const statuses: string[] = []
  const ctx = {
    emit: (event: SoleraEvent) => emitted.push(event),
    setStatus: (status: string) => statuses.push(status),
    openPermissionRequest: (toolName: string) => {
      opened.push(toolName)
      return `req-${opened.length}`
    },
    closePermissionRequest: () => undefined,
    ...(grants ? { taskGrants: () => grants } : {}),
  } as unknown as RunnerContext
  return { pending: new PendingInteractions(ctx), emitted, opened, statuses }
}

test('une demande couverte par un accord de la tâche est accordée sans être posée, et dite dans le fil', async () => {
  const { pending, emitted, opened, statuses } = interactions([{ toolName: 'Bash', match: 'pnpm test' }])
  const decisions: (PermissionDecision | null)[] = []
  pending.requestPermission({ toolName: 'Bash', input: { command: 'pnpm test' } }, (decision) => decisions.push(decision))

  // La réponse part au tour suivant : le runner range d'abord l'identifiant rendu.
  assert.deepEqual(decisions, [])
  await Promise.resolve()
  assert.deepEqual(decisions, [{ decision: 'allowed', scope: 'once', decidedBy: null }])
  assert.deepEqual(opened, [], 'aucune demande enregistrée')
  assert.deepEqual(statuses, [], 'la session ne passe pas en attente')
  assert.equal(emitted.some((event) => event.type === 'permission.requested'), false, 'personne n’est prévenu')
  const notice = emitted.find((event) => event.type === 'agent.notice')
  assert.ok(notice && notice.type === 'agent.notice' && notice.code === 'task_grant_applied')
  assert.match(notice.message, /pnpm test/)
})

test('une demande que les accords ne couvrent pas est posée comme avant', async () => {
  for (const grants of [undefined, [{ toolName: 'Bash', match: 'pnpm test' }]]) {
    const { pending, emitted, opened } = interactions(grants)
    let answered = false
    pending.requestPermission({ toolName: 'Bash', input: { command: 'pnpm build' } }, () => {
      answered = true
    })
    await Promise.resolve()
    assert.equal(answered, false)
    assert.deepEqual(opened, ['Bash'])
    assert.ok(emitted.some((event) => event.type === 'permission.requested'))
  }
})

async function harness(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'solera-task-grants-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { db, sqlite } = openDatabase(join(dir, 'test.sqlite'))
  runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
  t.after(() => sqlite.close())

  for (const id of ['owner', 'other']) {
    db.insert(users).values({ id, username: id, displayName: id, passwordHash: '', createdAt: 1 }).run()
  }
  db.insert(projects)
    .values({ id: 'project', name: 'project', workspacePath: dir, ownerId: 'owner', visibility: 'shared', createdAt: 1 })
    .run()
  const task = createScheduledTask(db, { projectId: 'project', userId: 'owner' }, {
    name: 'Revue', agent: 'claude', config: DEFAULT_CLAUDE_CONFIG, prompt: 'Relis.', cadence: null,
    overlapPolicy: 'skip', maxDurationMinutes: 30, enabled: true, onDemand: true,
  })
  const thread = (id: string, scheduleId: string | null, userId = 'owner') =>
    db.insert(conversations)
      .values({
        id, projectId: 'project', userId, title: id, agent: 'claude', config: JSON.stringify(DEFAULT_CLAUDE_CONFIG),
        status: 'awaiting_input', scheduleId, autonomous: scheduleId !== null, createdAt: 1, updatedAt: 1,
      })
      .run()
  thread('run-1', task.id)
  thread('run-2', task.id)
  thread('free', null)
  thread('theirs', task.id, 'other')

  let seq = 0
  const ask = (conversationId: string, toolName: string, input: unknown) => {
    const id = `req-${++seq}`
    db.insert(permissionRequests)
      .values({
        id, conversationId, seq, toolName, input: JSON.stringify(input), status: 'pending',
        decisionScope: null, decidedBy: null, createdAt: seq, decidedAt: null,
      })
      .run()
    return id
  }

  const replies: { conversationId: string; scope: string; decision: string }[] = []
  let replyWorks = true
  const sessions = {
    statusBus: new EventEmitter(),
    hasPendingPermission: () => true,
    reply: async (conversationId: string, _requestId: string, reply: { scope: string; decision: string }) => {
      if (!replyWorks) return false
      replies.push({ conversationId, scope: reply.scope, decision: reply.decision })
      return true
    },
  } as unknown as SessionManager

  let as = 'owner'
  const app = Fastify()
  app.addHook('preHandler', async (request) => {
    request.user = db.select().from(users).where(eq(users.id, as)).get()
  })
  registerErrorHandler(app)
  const ctx = { db, config: { mcp: {}, paths: { threads: join(dir, 'threads') } } as unknown as Config }
  registerConversationRoutes(app, ctx, new EventLog(db), sessions, {} as AgentRegistry, {} as AttachmentStore, {} as WebhookService)
  registerScheduleRoutes(app, ctx as never, sessions, {} as AgentRegistry, {} as TaskScheduler)
  t.after(() => app.close())

  const decide = async (conversationId: string, requestId: string, scope: string, user = 'owner', decision = 'allowed') => {
    as = user
    const response = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conversationId}/permissions/${requestId}`,
      payload: { decision, scope },
    })
    return { status: response.statusCode, code: (response.json() as { error?: { code: string } }).error?.code }
  }
  const revoke = async (grantId: string, user = 'owner') => {
    as = user
    return (await app.inject({ method: 'DELETE', url: `/api/schedules/${task.id}/grants/${grantId}` })).statusCode
  }
  const grants = () => tasksToDto(db, [task])[0]!.grants
  return { db, task, ask, decide, revoke, grants, replies, breakReplies: () => { replyWorks = false } }
}

test('« toujours pour cette tâche » garde l’accord sur la tâche et le rejoue aux tirs suivants', async (t) => {
  const { ask, decide, grants, replies } = await harness(t)

  const first = await decide('run-1', ask('run-1', 'Bash', { command: 'pnpm test' }), 'task')
  assert.equal(first.status, 200)
  // Pour le CLI, c'est un accord de session : il n'a pas de portée plus longue.
  assert.deepEqual(replies, [{ conversationId: 'run-1', scope: 'session', decision: 'allowed' }])

  const [grant] = grants()
  assert.deepEqual(
    { toolName: grant!.toolName, match: grant!.match, grantedBy: grant!.grantedBy, conversationId: grant!.conversationId },
    { toolName: 'Bash', match: 'pnpm test', grantedBy: 'owner', conversationId: 'run-1' },
  )
})

test('le tir suivant reçoit les accords de sa tâche, une session hors tâche aucun, et un doublon n’est pas recopié', async (t) => {
  const { db, ask, decide, grants } = await harness(t)
  await decide('run-1', ask('run-1', 'Bash', { command: 'pnpm test' }), 'task')
  await decide('run-2', ask('run-2', 'Bash', { command: 'pnpm test' }), 'task')

  assert.equal(grants().length, 1)
  assert.deepEqual(grantsForConversation(db, 'run-2'), [{ toolName: 'Bash', match: 'pnpm test' }])
  assert.deepEqual(grantsForConversation(db, 'free'), [])
})

test('un accord durable est refusé hors d’un tir, pour un appel trop large, ou à qui ne peut pas modifier la tâche', async (t) => {
  const { ask, decide, grants, replies } = await harness(t)

  assert.equal((await decide('free', ask('free', 'Bash', { command: 'ls' }), 'task')).code, 'task_grant_no_task')
  assert.equal((await decide('run-1', ask('run-1', 'Bash', {}), 'task')).code, 'task_grant_not_durable')
  assert.equal((await decide('run-1', ask('run-1', 'Permissions', { permissions: {} }), 'task')).code, 'task_grant_not_durable')
  // `other` voit le projet partagé et répond dans son fil, mais la tâche est à `owner`.
  assert.equal((await decide('theirs', ask('theirs', 'Bash', { command: 'ls' }), 'task', 'other')).code, 'schedule_write_forbidden')

  // Un refus ne se garde pas : il deviendrait un accord rejoué à chaque tir.
  assert.equal((await decide('run-1', ask('run-1', 'Bash', { command: 'ls' }), 'task', 'owner', 'denied')).code, 'task_grant_denied')

  assert.deepEqual(grants(), [])
  assert.deepEqual(replies, [], 'rien n’est accordé quand l’accord est refusé')
})

test('une tâche garde au plus MAX_TASK_GRANTS accords', async (t) => {
  const { db, task, ask, decide } = await harness(t)
  for (let i = 0; i < MAX_TASK_GRANTS; i++) {
    db.insert(scheduledTaskGrants)
      .values({ id: `g${i}`, taskId: task.id, toolName: 'Bash', match: `echo ${i}`, grantedBy: 'owner', conversationId: null, grantedAt: i })
      .run()
  }
  assert.equal((await decide('run-1', ask('run-1', 'Bash', { command: 'ls' }), 'task')).code, 'task_grants_full')
})

test('un accord se révoque sur la page de la tâche, par qui peut la modifier', async (t) => {
  const { db, ask, decide, revoke, grants } = await harness(t)
  await decide('run-1', ask('run-1', 'Bash', { command: 'pnpm test' }), 'task')
  const [grant] = grants()

  assert.equal(await revoke(grant!.id, 'other'), 403)
  assert.equal(await revoke(grant!.id), 204)
  assert.deepEqual(grants(), [])
  assert.deepEqual(grantsForConversation(db, 'run-2'), [])
  assert.equal(await revoke(grant!.id), 404)
})

test('un accord n’est pas gardé quand la session s’est arrêtée avant la réponse', async (t) => {
  const { ask, decide, grants, breakReplies } = await harness(t)
  await decide('run-1', ask('run-1', 'Bash', { command: 'pnpm test' }), 'task')
  breakReplies()
  assert.equal((await decide('run-2', ask('run-2', 'Bash', { command: 'pnpm lint' }), 'task')).code, 'permission_expired')
  // Celui qui y était déjà reste, même si sa nouvelle demande expire.
  assert.equal((await decide('run-2', ask('run-2', 'Bash', { command: 'pnpm test' }), 'task')).code, 'permission_expired')
  assert.deepEqual(grants().map((grant) => grant.match), ['pnpm test'])
})

test('opencode : un apply_patch sur plusieurs fichiers ne s’accorde pas pour le premier seul', () => {
  const several = describePermission('edit', ['/projet/a.ts', '/projet/b.ts'], { filepath: '/projet/a.ts' }, '/projet')
  assert.equal(taskGrantFor(several.toolName, several.input), null)
  const one = describePermission('edit', ['/projet/a.ts'], { filepath: '/projet/a.ts' }, '/projet')
  assert.notEqual(taskGrantFor(one.toolName, one.input), null)
})
