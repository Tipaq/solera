import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import cookie from '@fastify/cookie'
import { eq } from 'drizzle-orm'
import Fastify from 'fastify'
import {
  agentRequests,
  cardNotes,
  cards,
  conversations,
  instructions,
  openDatabase,
  projects,
  runMigrations,
  users,
  type AgentRequestRow,
} from '@solera/db'
import type { AgentConfig } from '@solera/protocol'
import { McpSessionTokens } from '../src/agents/mcp-session-tokens.js'
import type { AgentRegistry } from '../src/agents/registry.js'
import { createApiToken } from '../src/auth/api-tokens.js'
import type { Config } from '../src/config.js'
import { Environments } from '../src/environments/environments.js'
import { EventLog } from '../src/events/event-log.js'
import { registerAuthHooks } from '../src/http/auth-hooks.js'
import { registerErrorHandler } from '../src/http/errors.js'
import { registerV1Routes } from '../src/http/v1/index.js'
import { MCP_TOOLS } from '../src/mcp/catalog.js'
import { AgentRequests } from '../src/sessions/agent-requests.js'
import type { SessionManager } from '../src/sessions/session-manager.js'
import type { WebhookService } from '../src/webhooks/service.js'
import { directCall, harness as sideBySide, sameCall, sameMerged } from './mcp-legacy-responses.js'
import { mcpApp, mcpClient } from './session-mcp-support.js'

/**
 * Le serveur MCP en mode global : branché de l'extérieur sur toute l'instance, derrière
 * un jeton d'API de portée `mcp`, au nom du compte du jeton (`docs/mcp.md`). Le catalogue,
 * le choix du projet à chaque appel, les écritures signées par le compte, et les gestes sur
 * une session. Servi par le serveur lui-même (#364) : le projet est un paramètre de l'appel.
 */

async function harness(t: TestContext, memory = true) {
  const dir = await mkdtemp(join(tmpdir(), 'solera-mcp-global-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'test.sqlite')
  const { db, sqlite } = openDatabase(dbPath)
  runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
  t.after(() => sqlite.close())

  db.insert(users).values({ id: 'owner', username: 'owner', displayName: 'Owner', passwordHash: '', createdAt: 1, isAdmin: true }).run()
  for (const [id, name] of [['alpha', 'Alpha'], ['beta', 'Beta app'], ['gamma', 'Beta api']] as const) {
    db.insert(projects).values({ id, name, workspacePath: join(dir, id), ownerId: 'owner', visibility: 'private', instructionsMode: 'solera', createdAt: 1 }).run()
  }

  const conversation = (id: string, values: Partial<typeof conversations.$inferInsert> = {}) =>
    db.insert(conversations).values({
      id, projectId: 'alpha', userId: 'owner', title: `Session ${id}`, agent: 'claude', config: '{}', status: 'idle',
      createdAt: 1, updatedAt: Date.now(), ...values,
    }).run()

  // Le service, avec un gestionnaire de sessions qui ne fait que noter les gestes.
  const gestures: string[] = []
  const sessions = {
    async sendMessage(to: string, _id: string, text: string) {
      gestures.push(`message ${to} ${text}`)
    },
    async steer(to: string, _id: string, text: string) {
      gestures.push(`steer ${to} ${text}`)
      return to !== 'stubborn'
    },
    async interrupt(to: string) {
      gestures.push(`interrupt ${to}`)
    },
    async reply(to: string, requestId: string, reply: { kind: string; decision: string; scope: string }, decidedBy: string) {
      gestures.push(`${reply.kind} ${to} ${requestId} ${reply.decision} ${reply.scope} ${decidedBy}`)
      return true
    },
    statusBus: new EventEmitter(),
    // La création d'un fil résout les défauts du CLI (#120) : rien à résoudre ici.
    resolveDefaults: async (config: AgentConfig) => config,
    // La session prend l'environnement du projet, l'hôte ici.
    environments: new Environments(db),
  } as unknown as SessionManager
  const registry = {
    adapter: () => ({
      models: async () => ({ models: [] }),
      resolveDefaults: async (config: AgentConfig) => config,
    }),
  } as unknown as AgentRegistry
  const log = new EventLog(db)
  const requests = new AgentRequests({ db, config: { paths: { worktrees: join(dir, 'worktrees') } } as unknown as Config }, sessions, registry, log)
  const services = { agentRequests: requests, bus: sessions.statusBus, log }
  const { app, mcp } = await mcpApp(t, db, dbPath, new McpSessionTokens(), MCP_TOOLS, services, memory ? join(dir, 'memory') : '')

  /** Un client global, au nom de ce compte et borné à ces projets. */
  const client = (userId = 'owner', projectIds: string[] = []) => {
    const { secret } = createApiToken(db, {
      userId, label: 'mcp', scopes: ['mcp'], projectIds, agent: 'claude', config: {}, expiresAt: null, webhookUrl: null,
    })
    return mcpClient(app, secret)
  }
  const owner = client()

  return { db, dir, log, mcp, bus: sessions.statusBus, conversation, client, owner, call: owner.call, tools: owner.tools, gestures }
}

test('le mode global sert le compte du jeton, sans process ni état entre deux appels', async (t) => {
  const { db, client, call } = await harness(t)
  db.insert(cards).values({ id: 'card-a', projectId: 'alpha', number: 1, title: 'Carte alpha', column: 'todo', createdBy: 'owner', createdAt: 1, updatedAt: 1 }).run()
  db.insert(cards).values({ id: 'card-g', projectId: 'gamma', number: 1, title: 'Carte gamma', column: 'todo', createdBy: 'owner', createdAt: 1, updatedAt: 1 }).run()

  // Deux appels en même temps, chacun sur son projet : aucun ne lit celui de l'autre.
  const [alpha, gamma] = await Promise.all([call('list_cards', { project: 'alpha' }), call('list_cards', { project: 'gamma' })])
  assert.match(alpha.text, /Carte alpha/)
  assert.doesNotMatch(alpha.text, /Carte gamma/)
  assert.match(gamma.text, /Carte gamma/)
  // Un appel sans projet ne retombe pas sur celui du précédent.
  assert.equal((await call('list_cards', {})).isError, true)

  // Un autre compte ne voit que ses projets, et ce qu'on partage avec lui.
  db.insert(users).values({ id: 'other', username: 'other', displayName: 'Other', passwordHash: '', createdAt: 2 }).run()
  const other = client('other')
  assert.match((await other.call('list_projects', {})).text, /Aucun projet/)
  assert.equal((await other.call('list_cards', { project: 'alpha' })).isError, true)
  db.update(projects).set({ visibility: 'shared' }).where(eq(projects.id, 'alpha')).run()
  assert.match((await other.call('list_cards', { project: 'alpha' })).text, /Carte alpha/)
})

test('le catalogue global : list_projects, un paramètre project, et rien de ce qui suppose une session', async (t) => {
  const { tools } = await harness(t)
  const listed = await tools()
  const names = listed.map((tool) => tool.name)
  const byName = Object.fromEntries(listed.map((tool) => [tool.name, tool]))

  assert.equal(names[0], 'list_projects')
  for (const absent of [
    'broadcast_session_message', 'delete_memory', 'edit_instructions', 'write_instructions', 'notify_when_done', 'read_session_messages', 'find_file_edits',
    'create_worktree', 'set_project_image', 'share_artifact', 'create_project', 'move_conversation', 'request_card_change', 'update_cards',
    'request_decision', 'show_prototype', 'rename_session',
  ]) {
    assert.ok(!names.includes(absent), absent)
  }
  for (const present of ['read_conversation', 'send_session_message', 'interrupt_session', 'reply_session', 'read_memory', 'write_memory', 'start_session']) {
    assert.ok(names.includes(present), present)
  }

  assert.deepEqual(byName.list_cards!.inputSchema.required, ['project'])
  assert.deepEqual(byName.add_card_note!.inputSchema.required, ['project', 'card', 'body'])
  assert.deepEqual(byName.read_conversation!.inputSchema.required, ['id'])
  assert.ok(byName.read_conversation!.inputSchema.properties.wait_seconds)
  assert.ok(!byName.read_conversation!.inputSchema.properties.project)
  // La portée des consignes devient le projet, celle d'une permission reste.
  assert.ok(!byName.update_instructions!.inputSchema.properties.scope)
  assert.ok(byName.reply_session!.inputSchema.properties.scope)
  assert.ok(!byName.send_session_message!.inputSchema.properties.reply_to)
  assert.match(byName.start_session!.inputSchema.properties.agent!.description!, /Omettre pour Claude/)
  assert.match(byName.start_session!.inputSchema.properties.worktree!.description!, /Omettre pour la racine du projet/)
  assert.doesNotMatch(byName.list_cards!.description, /ce projet/)
})

test('le projet se désigne par son id ou son nom, sans jamais deviner entre deux, et dans ce que le jeton atteint', async (t) => {
  const { db, call, client } = await harness(t)
  db.insert(users).values({ id: 'other', username: 'other', displayName: 'Other', passwordHash: '', createdAt: 2 }).run()
  db.insert(projects).values({ id: 'shared', name: 'Partagé', workspacePath: '/x', ownerId: 'other', visibility: 'shared', createdAt: 1 }).run()
  db.insert(projects).values({ id: 'secret', name: 'Secret', workspacePath: '/y', ownerId: 'other', visibility: 'private', createdAt: 1 }).run()
  db.insert(cards).values({ id: 'card-1', projectId: 'alpha', number: 1, title: 'Première carte', column: 'todo', createdBy: 'owner', createdAt: 1, updatedAt: 1 }).run()

  const listed = (await call('list_projects', {})).text
  assert.match(listed, /Alpha \(id alpha\)/)
  assert.match(listed, /Partagé/)
  assert.doesNotMatch(listed, /Secret/)

  assert.match((await call('list_cards', { project: 'alpha' })).text, /Première carte/)
  assert.match((await call('list_cards', { project: 'ALPHA' })).text, /Première carte/)
  assert.match((await call('list_cards', { project: 'alp' })).text, /Première carte/)
  const ambiguous = await call('list_cards', { project: 'beta ap' })
  assert.equal(ambiguous.isError, true)
  assert.match(ambiguous.text, /Plusieurs projets/)
  assert.equal((await call('list_cards', {})).isError, true)
  assert.equal((await call('list_cards', { project: 'secret' })).isError, true)

  // La liste blanche d'un jeton borne ce que le compte voit, écritures comprises.
  const bounded = client('owner', ['gamma'])
  assert.doesNotMatch((await bounded.call('list_projects', {})).text, /Alpha/)
  assert.equal((await bounded.call('list_cards', { project: 'alpha' })).isError, true)
  assert.equal((await bounded.call('add_card_note', { project: 'alpha', card: 1, body: 'Intrus.' })).isError, true)
  assert.equal((await bounded.call('update_instructions', { project: 'alpha', content: 'Intrus.' })).isError, true)
  assert.equal(db.select().from(cardNotes).all().length, 0)
  // Un projet archivé n'existe plus pour le jeton.
  db.update(projects).set({ archivedAt: 1 }).where(eq(projects.id, 'alpha')).run()
  assert.equal((await call('list_cards', { project: 'alpha' })).isError, true)

  // Un outil hors du catalogue global est refusé avant de recevoir un projet.
  assert.match((await call('find_file_edits', { project: 'gamma' })).text, /Outil inconnu/)
})

test('les écritures directes sont signées par le compte : note de carte, consignes, mémoire', async (t) => {
  const { db, dir, call, client } = await harness(t)
  db.insert(cards).values({ id: 'card-1', projectId: 'alpha', number: 1, title: 'Première carte', column: 'todo', createdBy: 'owner', createdAt: 1, updatedAt: 1 }).run()

  assert.match((await call('add_card_note', { project: 'alpha', card: 1, body: 'Décidé avec Tim.' })).text, /#1/)
  const note = db.select().from(cardNotes).where(eq(cardNotes.cardId, 'card-1')).get()!
  assert.equal(note.userId, 'owner')
  assert.equal(note.conversationId, null)
  assert.equal((await call('add_card_note', { project: 'alpha', card: 9, body: 'x' })).isError, true)
  assert.match((await call('add_card_note', { project: 'alpha', body: 'x' })).text, /`card` est requis/)

  // Sans projet, la partie globale ; avec, celle du projet.
  await call('update_instructions', { content: 'Répondre court.' })
  await call('update_instructions', { project: 'alpha', content: 'Tests en français.' })
  assert.equal(db.select().from(instructions).where(eq(instructions.id, 'global')).get()!.content, 'Répondre court.')
  const alpha = db.select().from(instructions).where(eq(instructions.id, 'alpha')).get()!
  assert.equal(alpha.content, 'Tests en français.')
  assert.equal(alpha.updatedByUserId, 'owner')

  // Un compte non administrateur ne touche pas à la partie globale.
  db.insert(users).values({ id: 'guest', username: 'guest', displayName: 'Guest', passwordHash: '', createdAt: 2 }).run()
  const refused = await client('guest').call('update_instructions', { content: 'Non.' })
  assert.equal(refused.isError, true)
  assert.match(refused.text, /administrateur/)

  // Sans projet, la mémoire du compte, celle de ses fils libres ; avec, celle du projet.
  await call('write_memory', { file: 'qui.md', content: '---\nname: qui\ndescription: Tim\n---\nTim.' })
  await call('write_memory', { project: 'alpha', file: 'port.md', content: 'Port 4242.' })
  assert.equal(await readFile(join(dir, 'memory', 'threads', 'owner', 'qui.md'), 'utf8'), '---\nname: qui\ndescription: Tim\n---\nTim.')
  assert.ok(existsSync(join(dir, 'memory', 'projects', 'alpha', 'port.md')))
  // Hors session, rien ne lit le dossier : `read_memory` rend l'index et les notes (#790).
  assert.match((await call('read_memory', {})).text, /MEMORY\.md[\s\S]*Notes : qui\.md/)
  assert.equal((await call('read_memory', { project: 'alpha', file: 'port.md' })).text, 'Port 4242.')
})

test('dans un projet partagé, un membre lit et agit comme dans l’interface, mais SOLERA.md et la mémoire restent au propriétaire', async (t) => {
  const { db, dir, call, client } = await harness(t)
  db.insert(users).values({ id: 'guest', username: 'guest', displayName: 'Guest', passwordHash: '', createdAt: 2 }).run()
  db.update(projects).set({ visibility: 'shared' }).where(eq(projects.id, 'alpha')).run()
  db.insert(cards).values({ id: 'card-1', projectId: 'alpha', number: 1, title: 'Première carte', column: 'todo', createdBy: 'owner', createdAt: 1, updatedAt: 1 }).run()
  await call('update_instructions', { project: 'alpha', content: 'Tests en français.' })
  await call('write_memory', { project: 'alpha', file: 'port.md', content: 'Port 4242.' })
  const guest = client('guest')

  // Les lectures restent ouvertes.
  assert.match((await guest.call('read_instructions', { project: 'alpha' })).text, /Tests en français/)
  assert.match((await guest.call('read_card', { project: 'alpha', number: 1 })).text, /Première carte/)

  // SOLERA.md et la mémoire : `assertOwner`, comme leurs routes.
  for (const [tool, args] of [
    ['update_instructions', { content: 'Non.' }],
    ['update_instructions', { old_text: 'français', new_text: 'anglais' }],
    ['write_memory', { file: 'port.md', content: 'Port 1.' }],
    ['write_memory', { file: 'port.md', delete: true }],
  ] as const) {
    const refused = await guest.call(tool, { project: 'alpha', ...args })
    assert.equal(refused.isError, true, tool)
    assert.match(refused.text, /partagé : seul son propriétaire y écrit/, tool)
  }
  assert.equal(db.select().from(instructions).where(eq(instructions.id, 'alpha')).get()!.content, 'Tests en français.')
  assert.equal(await readFile(join(dir, 'memory', 'projects', 'alpha', 'port.md'), 'utf8'), 'Port 4242.')
  // Sans projet, la mémoire de son propre compte reste à lui.
  assert.ok(!(await guest.call('write_memory', { file: 'moi.md', content: 'Guest.' })).isError)

  // Une note de carte, comme `POST /api/cards/:id/notes`, ne demande que de voir le projet.
  assert.match((await guest.call('add_card_note', { project: 'alpha', card: 1, body: 'Vu.' })).text, /#1/)
  assert.equal(db.select().from(cardNotes).where(eq(cardNotes.cardId, 'card-1')).get()!.userId, 'guest')
})

test('la mémoire refusée retire les trois outils, comme dans une session', async (t) => {
  const { tools } = await harness(t, false)
  assert.ok(!(await tools()).some((tool) => tool.name.endsWith('_memory')))
})

test('list_sessions sans projet couvre tous les projets du compte et ses fils libres', async (t) => {
  const { conversation, call, client } = await harness(t)
  conversation('a', { status: 'running' })
  conversation('g', { projectId: 'gamma', status: 'awaiting_input' })
  conversation('free', { projectId: null })

  const all = (await call('list_sessions', {})).text
  assert.match(all, /projet Alpha, racine du projet/)
  assert.match(all, /projet Beta api/)
  assert.match(all, /attend une réponse/)
  assert.match(all, /session libre/)

  const one = (await call('list_sessions', { project: 'gamma' })).text
  assert.match(one, /Session g/)
  assert.doesNotMatch(one, /Session a/)

  // Un jeton borné à des projets ne voit pas les fils libres.
  assert.doesNotMatch((await client('owner', ['gamma', 'alpha']).call('list_sessions', {})).text, /session libre/)
})

test('list_sessions : un regard par appel, et file et worktrees veulent un projet', async (t) => {
  const { call } = await harness(t)
  assert.match((await call('list_sessions', { file: 'a.ts', count: true })).text, /ne se combinent pas/)
  assert.match((await call('list_sessions', { file: 'a.ts' })).text, /`project` est requis avec `file`/)
  assert.match((await call('list_sessions', { worktrees: true })).text, /`project` est requis avec `worktrees`/)
  assert.match((await call('list_sessions', { count: true })).text, /session/)
  assert.match((await call('send_session_message', { to: 'all', body: 'x' })).text, /Une annonce n'existe qu'entre sessions/)
  assert.match((await call('send_session_message', { to: 'a', body: 'x'.repeat(4001) })).text, /Aucune session|trop long/)
})

test('read_conversation pose l’état en tête, sollicitation comprise, et se lit dans un projet partagé', async (t) => {
  const { db, log, conversation, call } = await harness(t)
  conversation('s', { status: 'awaiting_input' })
  log.append('s', { type: 'message.completed', messageId: 'm1', role: 'user', blocks: [{ type: 'text', text: 'Corrige le titre.' }], parentToolCallId: null })
  log.append('s', { type: 'message.completed', messageId: 'm2', role: 'assistant', blocks: [{ type: 'text', text: 'Je regarde.' }], parentToolCallId: null })
  log.append('s', { type: 'permission.requested', requestId: 'perm-1', toolName: 'Bash', input: { command: 'pnpm test' }, suggestions: [] })

  const read = (await call('read_conversation', { id: 'session:s' })).text
  assert.match(read, /État : attend une réponse/)
  assert.match(read, /request_id perm-1/)
  assert.match(read, /Permission pour l'outil Bash/)
  assert.match(read, /Corrige le titre\./)
  assert.match(read, /Je regarde\./)

  // Une session d'un autre compte, dans un projet partagé : lisible, pas à lui.
  db.insert(users).values({ id: 'other', username: 'other', displayName: 'Other', passwordHash: '', createdAt: 2 }).run()
  db.insert(projects).values({ id: 'shared', name: 'Partagé', workspacePath: '/x', ownerId: 'other', visibility: 'shared', createdAt: 1 }).run()
  conversation('theirs', { projectId: 'shared', userId: 'other' })
  assert.equal((await call('read_conversation', { id: 'theirs' })).isError, undefined)
  const refused = await call('send_session_message', { to: 'theirs', body: 'Salut.' })
  assert.equal(refused.isError, true)
  assert.match(refused.text, /Aucune session « theirs » à toi/)

  // Un fil libre d'un autre compte n'existe pas pour celui-ci.
  conversation('their-thread', { projectId: null, userId: 'other' })
  assert.equal((await call('read_conversation', { id: 'their-thread' })).isError, true)
})

test('l’API publique monte le mode global avec le journal : l’état en tête vient de lui', async (t) => {
  const { db, log, conversation } = await harness(t)
  conversation('s', { status: 'awaiting_input' })
  log.append('s', { type: 'permission.requested', requestId: 'perm-1', toolName: 'Bash', input: {}, suggestions: [] })

  // Le chemin de production, `registerV1Routes`, et non des services posés à la main.
  const app = Fastify()
  await app.register(cookie)
  const config = { paths: { database: '', memory: '' }, mcp: { agentMemory: false }, server: { port: 0 }, sessionCookie: 'solera_session_test' } as unknown as Config
  const sessions = { statusBus: new EventEmitter(), mcpTokens: new McpSessionTokens() } as unknown as SessionManager
  registerAuthHooks(app, { db, config }, sessions.mcpTokens)
  registerErrorHandler(app)
  registerV1Routes(app, { db, config }, log, sessions, {} as AgentRegistry, {} as WebhookService)
  t.after(() => app.close())
  const { secret } = createApiToken(db, {
    userId: 'owner', label: 'mcp', scopes: ['mcp'], projectIds: [], agent: 'claude', config: {}, expiresAt: null, webhookUrl: null,
  })
  assert.match((await mcpClient(app, secret).call('read_conversation', { id: 's' })).text, /request_id perm-1/)
})

test('read_conversation avec wait_seconds rend la main à l’annonce de fin du tour, sans sonder', async (t) => {
  const { db, bus, conversation, call } = await harness(t)
  conversation('busy', { status: 'running' })
  const started = Date.now()
  const waiting = call('read_conversation', { id: 'busy', wait_seconds: 60 })
  // Après la grâce qui laisse un message tout juste envoyé démarrer le tour.
  await new Promise((resolve) => setTimeout(resolve, 3200))
  db.update(conversations).set({ status: 'idle' }).where(eq(conversations.id, 'busy')).run()
  bus.emit('status', { conversationId: 'busy' })
  const read = (await waiting).text
  assert.ok(Date.now() - started < 6000, 'rendu à l annonce, pas au délai')
  assert.doesNotMatch(read, /Toujours au travail/)
  assert.match(read, /État : au repos/)
})

test('le service traite les gestes du compte : lancer nu, écrire, interrompre, répondre', async (t) => {
  const { db, log, conversation, call, gestures } = await harness(t)

  // Une session lancée par un compte reçoit sa mission telle quelle, sans enveloppe.
  const launched = await call('start_session', { project: 'alpha', prompt: 'Relire la PR #12.' })
  assert.equal(launched.isError, undefined, launched.text)
  assert.match(launched.text, /read_conversation/)
  const request = db.select().from(agentRequests).get()!
  assert.equal(request.conversationId, '')
  assert.equal(request.userId, 'owner')
  assert.equal(request.projectId, 'alpha')
  assert.ok(gestures.some((gesture) => gesture.endsWith(' Relire la PR #12.')))
  const row = db.select().from(conversations).where(eq(conversations.id, request.launchedConversationId!)).get()!
  assert.equal(row.userId, 'owner')
  assert.equal(row.worktreeId, null)

  // Une carte créée au nom du compte n'a pas de note de provenance.
  assert.match((await call('create_card', { project: 'alpha', title: 'Un bug vu de loin' })).text, /#1/)
  assert.equal(db.select().from(cards).get()!.projectId, 'alpha')
  assert.equal(db.select().from(cardNotes).all().length, 0)

  // Écrire : glissé dans le tour s'il y en a un, en file si le CLI ne sait pas.
  conversation('busy', { status: 'running' })
  conversation('stubborn', { status: 'running' })
  conversation('rest')
  assert.match((await call('send_session_message', { to: 'busy', body: 'Plutôt la v2.' })).text, /glissé dans le tour/)
  assert.match((await call('send_session_message', { to: 'stubborn', body: 'Stop.' })).text, /en file/)
  assert.match((await call('send_session_message', { to: 'rest', body: 'Reprends.' })).text, /elle reprend/)
  assert.ok(gestures.includes('steer busy Plutôt la v2.'))
  assert.ok(gestures.includes('message stubborn Stop.'))
  assert.ok(gestures.includes('message rest Reprends.'))

  assert.match((await call('interrupt_session', { session: 'busy' })).text, /interrompu/)
  assert.ok(gestures.includes('interrupt busy'))
  assert.match((await call('interrupt_session', { session: 'rest' })).text, /rien à interrompre/)

  // Répondre : dans la forme que la sollicitation impose, au nom du compte.
  log.append('rest', { type: 'permission.requested', requestId: 'perm-1', toolName: 'Bash', input: {}, suggestions: [] })
  const malformed = await call('reply_session', { session: 'rest', decision: 'approved' })
  assert.equal(malformed.isError, true)
  assert.match(malformed.text, /permission/)
  const replied = await call('reply_session', { session: 'rest', decision: 'allowed', scope: 'session' })
  assert.equal(replied.isError, undefined, replied.text)
  assert.ok(gestures.includes('permission rest perm-1 allowed session owner'))
})

test('le service refuse à un compte ce qui ne vaut que pour une session, et ce qu’il ne voit pas', async (t) => {
  const { db, conversation } = await harness(t)
  db.insert(users).values({ id: 'other', username: 'other', displayName: 'Other', passwordHash: '', createdAt: 2 }).run()
  db.insert(projects).values({ id: 'secret', name: 'Secret', workspacePath: '/y', ownerId: 'other', visibility: 'private', createdAt: 1 }).run()
  conversation('theirs', { userId: 'other' })

  const sessions = { statusBus: new EventEmitter() } as unknown as SessionManager
  const requests = new AgentRequests({ db, config: {} as Config }, sessions, {} as AgentRegistry, new EventLog(db))
  const perform = (kind: AgentRequestRow['kind'], projectId: string | null, payload: Record<string, unknown>) =>
    requests.perform({ conversationId: '', projectId, userId: 'owner' }, kind, payload)
  const decision = await perform('request_decision', 'alpha', { question: 'Oui ?' })
  assert.equal(decision.isError, true)
  assert.match(decision.text, /n'existe que dans une session/)
  assert.equal((await perform('create_card', 'secret', { title: 'Intrus' })).isError, true)
  // Partagé, le projet d'un autre s'ouvre à une carte, comme `POST /api/projects/:id/cards`.
  db.insert(projects).values({ id: 'shared', name: 'Partagé', workspacePath: '/x', ownerId: 'other', visibility: 'shared', createdAt: 1 }).run()
  assert.equal((await perform('create_card', 'shared', { title: 'Bienvenue' })).isError, false)
  assert.deepEqual(db.select({ projectId: cards.projectId }).from(cards).all(), [{ projectId: 'shared' }])
  const theirs = await perform('interrupt_session', null, { session: 'theirs' })
  assert.equal(theirs.isError, true)
  assert.match(theirs.text, /à toi/)
})

test('mode global : les mêmes réponses que l’ancien serveur, outil par outil', async (t) => {
  const h = await sideBySide(t)
  h.conversation('idle', { title: 'Les jetons migrés' })
  h.conversation('busy', { status: 'running' })
  h.db.insert(cards).values({ id: 'card-1', projectId: 'project', number: 1, title: 'Première carte', column: 'todo', position: 1, createdBy: 'owner', createdAt: 1, updatedAt: 1 } as typeof cards.$inferInsert).run()
  h.log.append('idle', { type: 'message.completed', messageId: 'm1', role: 'user', blocks: [{ type: 'text', text: 'Migre les jetons.' }], parentToolCallId: null })
  h.log.append('idle', { type: 'question.requested', requestId: 'q-1', questions: [{ id: 'q', question: 'Argon2 ?', header: 'Hash', options: [{ label: 'Oui', description: 'Plus sûr' }], multiSelect: false }] } as never)

  assert.match((await sameCall(h.global, 'list_projects', {})).text, /Projet \(id project\).*1 session\(s\) en train de travailler/)
  for (const project of [undefined, '', 'projet', 'PROJ', 'inconnu']) {
    await sameCall(h.global, 'list_cards', { project })
    await sameMerged(h.global, 'list_sessions', { project }, 'list_sessions', { project, within_minutes: 15 })
    await sameCall(h.global, 'read_instructions', { project })
  }
  await sameCall(h.global, 'read_card', { project: 'projet', number: 1 })
  await sameCall(h.global, 'read_card', { project: 'projet', number: 7 })
  await sameCall(h.global, 'search_history', { project: 'projet', query: 'jetons' })
  await sameMerged(h.global, 'count_active_sessions', {}, 'list_sessions', { count: true })
  assert.match((await sameCall(h.global, 'read_conversation', { id: 'idle' })).text, /\[q\] Argon2 \? Options : « Oui : Plus sûr »/)
  await sameCall(h.global, 'read_conversation', { id: 'fantome' })
  await sameCall(h.global, 'add_card_note', { project: 'projet', card: 7, body: 'Carte absente.' })
  await sameCall(h.global, 'start_session', { project: 'projet', prompt: ' ' })
  await sameCall(h.global, 'create_card', { project: 'projet', title: ' ' })
  await sameCall(h.global, 'list_models', { project: 'projet' })
  await directCall(h.global, 'update_instructions', { content: 'Global.' }, {
    isError: true,
    text: "La partie globale de SOLERA.md entre dans toutes les sessions de l'instance : seul un compte administrateur peut y écrire, et celui-ci ne l'est pas. Écris dans la partie d'un projet (paramètre `project`).",
  })
  await sameCall(h.global, 'find_file_edits', { project: 'projet' })
})
