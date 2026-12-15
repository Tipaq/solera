import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import Fastify from 'fastify'
import { eq } from 'drizzle-orm'
import { apiTaskOptions, conversations, openDatabase, projects, runMigrations, users, webhookDeliveries } from '@solera/db'
import { DEFAULT_CLAUDE_CONFIG, EMPTY_CONFIG_LAYER, type AgentConfig, type ClaudeConfig } from '@solera/protocol'
import type { AgentRegistry } from '../src/agents/registry.js'
import { bearerSecret, createApiToken, resolveApiToken } from '../src/auth/api-tokens.js'
import type { Config } from '../src/config.js'
import { resolveConversationConfig } from '../src/conversations/config-inheritance.js'
import { Environments } from '../src/environments/environments.js'
import { EventLog } from '../src/events/event-log.js'
import type { AppContext } from '../src/http/context.js'
import { registerErrorHandler } from '../src/http/errors.js'
import { registerTaskRoutes } from '../src/http/v1/tasks.js'
import type { SessionManager } from '../src/sessions/session-manager.js'
import { replyTimeoutMs } from '../src/sessions/reply-timeouts.js'
import { WebhookService } from '../src/webhooks/service.js'

/**
 * Une tâche de l'API tourne seule : personne n'est au clavier, l'appelant répond par
 * l'API. Elle est donc une session autonome (D15, #687), que la garde protège à chaque
 * recalcul, en gardant le mode de permission qu'on lui a choisi.
 */

async function harness(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'solera-v1-autonomous-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { db, sqlite } = openDatabase(join(dir, 'test.sqlite'))
  runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
  t.after(() => sqlite.close())
  db.insert(users).values({ id: 'owner', username: 'owner', displayName: 'owner', passwordHash: '', createdAt: 1 }).run()
  db.insert(projects).values({ id: 'project', name: 'project', workspacePath: dir, ownerId: 'owner', visibility: 'private', createdAt: 1 }).run()
  const { secret } = createApiToken(db, {
    userId: 'owner', label: 'robot', scopes: ['tasks:write', 'tasks:read'], projectIds: [], agent: 'claude',
    // Une adresse qui refuse : les livraisons restent en base, à relire.
    config: DEFAULT_CLAUDE_CONFIG, expiresAt: null, webhookUrl: 'http://127.0.0.1:9/hook',
  })

  const sessions = {
    statusBus: new EventEmitter(),
    resolveDefaults: async (config: AgentConfig) => config,
    environments: new Environments(db),
    async sendMessage() {},
  } as unknown as SessionManager
  const registry = { adapter: () => ({ resolveDefaults: async (config: AgentConfig) => config }) } as unknown as AgentRegistry
  const log = new EventLog(db)
  const webhooks = new WebhookService(db, log, '')
  webhooks.start()
  t.after(() => webhooks.stop())

  const app = Fastify()
  app.addHook('onRequest', async (request) => {
    const given = bearerSecret(request.headers.authorization)
    const identity = given ? resolveApiToken(db, given) : null
    if (identity) {
      request.user = identity.user
      request.apiToken = identity.token
    }
  })
  registerErrorHandler(app)
  registerTaskRoutes(app, { db, config: { server: { publicUrl: '' } } as Config } as AppContext, log, sessions, registry, webhooks)
  t.after(() => app.close())
  const create = (payload: object) =>
    app.inject({ method: 'POST', url: '/api/v1/projects/project/tasks', headers: { authorization: `Bearer ${secret}` }, payload })
  return { db, log, create }
}

test('D15 : une tâche de l’API est une session autonome, qui garde son mode de permission', async (t) => {
  const h = await harness(t)
  const response = await h.create({ prompt: 'Range le dépôt.', replyDeadlineSec: 120 })
  assert.equal(response.statusCode, 201, response.body)
  const row = h.db.select().from(conversations).where(eq(conversations.id, response.json().id)).get()!
  assert.equal(row.autonomous, true)
  // L'environnement du projet, tel quel : une tâche de l'API ne se confine pas d'elle-même.
  assert.deepEqual([row.toolchain, row.profile], ['machine', 'open'])
  // Lancée comme une tâche, pas comme une session déléguée : l'appelant répond aux
  // demandes, son mode n'est pas remplacé par l'auto mode.
  assert.equal((JSON.parse(row.config) as ClaudeConfig).permissionMode, DEFAULT_CLAUDE_CONFIG.permissionMode)
  assert.equal((resolveConversationConfig(h.db, row) as ClaudeConfig).permissionMode, DEFAULT_CLAUDE_CONFIG.permissionMode)

  // La garde vaut à chaque recalcul : un projet passé ensuite en bypass n'y entraîne pas la tâche.
  h.db.update(projects).set({ defaultConfig: JSON.stringify({ ...EMPTY_CONFIG_LAYER, claude: { permissionMode: 'bypassPermissions' } }) }).run()
  assert.notEqual((resolveConversationConfig(h.db, row) as ClaudeConfig).permissionMode, 'bypassPermissions')

  // Son délai de refus reste l'échéance choisie par l'appelant.
  assert.equal(h.db.select().from(apiTaskOptions).where(eq(apiTaskOptions.conversationId, row.id)).get()?.replyDeadlineSec, 120)
  assert.equal(replyTimeoutMs(h.db, row.id), 120_000)
})

test('une tâche de l’API arrêtée par son délai finit en task.failed, sans task.completed derrière', async (t) => {
  const h = await harness(t)
  const response = await h.create({ prompt: 'Range le dépôt.' })
  const id = response.json().id as string
  // Ce que `ReplyTimeouts` écrit, puis le `result` du tour interrompu.
  h.log.append(id, { type: 'error', code: 'reply_timeout', message: 'Aucune réponse en 10 min.', recoverable: true })
  const completed = {
    type: 'turn.completed' as const, stopReason: 'interrupted', costUsd: 0, inputTokens: 0, outputTokens: 0,
    cacheCreationTokens: 0, cacheReadTokens: 0,
  }
  h.log.append(id, completed)
  const types = () => h.db.select().from(webhookDeliveries).where(eq(webhookDeliveries.conversationId, id)).all().map((row) => row.type)
  assert.deepEqual(types(), ['task.failed'])
  // Seul le tour interrompu est tu : le suivant se livre de nouveau.
  h.log.append(id, completed)
  assert.deepEqual(types(), ['task.failed', 'task.completed'])
})
