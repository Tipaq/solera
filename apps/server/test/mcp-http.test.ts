import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import Fastify from 'fastify'
import { apiTokens, conversations, openDatabase, projects, runMigrations, users } from '@solera/db'
import type { ApiScope } from '@solera/protocol'
import { McpSessionTokens } from '../src/agents/mcp-session-tokens.js'
import { bearerSecret, createApiToken, resolveApiToken } from '../src/auth/api-tokens.js'
import type { Config } from '../src/config.js'
import { registerErrorHandler } from '../src/http/errors.js'
import { registerMcpRoutes } from '../src/http/v1/mcp.js'

/**
 * Le serveur MCP par HTTP, derrière le jeton d'API : sans état, la portée relue à
 * chaque requête. Les outils eux-mêmes sont couverts dans `mcp-global.test.ts`.
 */

async function harness(t: TestContext, scopes: ApiScope[] = ['mcp'], projectIds: string[] = []) {
  const dir = await mkdtemp(join(tmpdir(), 'solera-mcp-http-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'test.sqlite')
  const { db, sqlite } = openDatabase(dbPath)
  runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
  t.after(() => sqlite.close())
  db.insert(users).values({ id: 'owner', username: 'owner', displayName: 'Owner', passwordHash: '', createdAt: 1 }).run()
  db.insert(users).values({ id: 'other', username: 'other', displayName: 'Other', passwordHash: '', createdAt: 2 }).run()
  for (const [id, ownerId, visibility] of [['mine', 'owner', 'private'], ['shared', 'other', 'shared'], ['theirs', 'other', 'private']] as const) {
    db.insert(projects).values({ id, name: id, workspacePath: join(dir, id), ownerId, visibility, instructionsMode: 'solera', createdAt: 1 }).run()
  }
  const { secret } = createApiToken(db, {
    userId: 'owner', label: 'mcp', scopes, projectIds, agent: 'claude', config: {}, expiresAt: null, webhookUrl: null,
  })

  const app = Fastify()
  app.addHook('onRequest', async (request) => {
    const given = bearerSecret(request.headers.authorization)
    const identity = given ? resolveApiToken(db, given) : null
    if (identity) { request.user = identity.user; request.apiToken = identity.token }
  })
  registerErrorHandler(app)
  const config = { paths: { database: dbPath, memory: join(dir, 'memory') }, mcp: { agentMemory: true } } as unknown as Config
  const mcp = registerMcpRoutes(app, { db, config }, new McpSessionTokens())
  t.after(() => app.close())

  let counter = 0
  const post = (message: object, auth = `Bearer ${secret}`) =>
    app.inject({ method: 'POST', url: '/api/v1/mcp', headers: { authorization: auth }, payload: message })
  const call = async (name: string, args: object) => {
    const response = await post({ jsonrpc: '2.0', id: ++counter, method: 'tools/call', params: { name, arguments: args } })
    assert.equal(response.statusCode, 200, response.body)
    return response.json().result as { content: { text: string }[]; isError?: boolean }
  }
  const initialize = async () => {
    const response = await post({ jsonrpc: '2.0', id: ++counter, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } } })
    assert.equal(response.statusCode, 200, response.body)
    return response
  }
  return { db, dir, app, mcp, secret, post, call, initialize }
}

test('MCP HTTP : initialize répond au nom du compte, borné à ce qu il voit', async (t) => {
  const h = await harness(t)
  const opened = await h.initialize()
  assert.equal(opened.json().result.serverInfo.name, 'solera')
  // Sans état : aucune session à présenter ensuite.
  assert.equal(opened.headers['mcp-session-id'], undefined)

  const listing = await h.post({ jsonrpc: '2.0', id: 'list', method: 'tools/list' })
  const names = (listing.json().result.tools as { name: string }[]).map((tool) => tool.name)
  assert.equal(names[0], 'list_projects')
  // Les outils de session restent ceux d'une session Solera, au nom du compte.
  assert.ok(names.includes('send_session_message'))
  assert.ok(names.includes('reply_session'))
  assert.ok(!names.includes('notify_when_done'))

  const projects = (await h.call('list_projects', {})).content[0]!.text
  assert.match(projects, /mine \(id mine\)/)
  assert.match(projects, /shared \(id shared\)/)
  assert.doesNotMatch(projects, /theirs/)
  assert.equal((await h.call('list_cards', { project: 'theirs' })).isError, true)

  // Une notification n'attend pas de réponse.
  const notified = await h.post({ jsonrpc: '2.0', method: 'notifications/initialized' })
  assert.equal(notified.statusCode, 202)

  const created = await h.call('write_instructions', { project: 'mine', content: '# Mine' })
  assert.equal(created.isError, undefined, created.content[0]?.text)
  assert.match((await h.call('read_instructions', { project: 'mine' })).content[0]!.text, /# Mine/)
})

test('MCP HTTP : la liste blanche du jeton restreint les projets', async (t) => {
  const h = await harness(t, ['mcp'], ['shared'])
  const projects = (await h.call('list_projects', {})).content[0]!.text
  assert.match(projects, /1 projet/)
  assert.match(projects, /shared/)
  assert.equal((await h.call('list_cards', { project: 'mine' })).isError, true)
})

test('MCP HTTP : portée et jeton sont exigés à chaque requête, pas une session', async (t) => {
  const h = await harness(t, ['projects:read'])
  const refused = await h.post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
  assert.equal(refused.statusCode, 403)
  assert.equal((await h.post({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).statusCode, 403)

  const scoped = await harness(t)
  // Sans `initialize` d'abord : chaque requête se suffit.
  const listed = await scoped.post({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
  assert.equal(listed.statusCode, 200, listed.body)
  assert.equal((await scoped.post([{ jsonrpc: '2.0', id: 1, method: 'ping' }])).statusCode, 400)
  assert.equal((await scoped.post({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'Bearer wrong')).statusCode, 401)
  // Un en-tête de session d'avant ne change rien.
  const stale = await scoped.app.inject({
    method: 'POST', url: '/api/v1/mcp',
    headers: { authorization: `Bearer ${scoped.secret}`, 'mcp-session-id': 'old' },
    payload: { jsonrpc: '2.0', id: 2, method: 'ping' },
  })
  assert.equal(stale.statusCode, 200, stale.body)
})

test('MCP HTTP : rien à fermer, GET et DELETE répondent 405', async (t) => {
  const h = await harness(t)
  for (const method of ['GET', 'DELETE'] as const) {
    const response = await h.app.inject({ method, url: '/api/v1/mcp', headers: { authorization: `Bearer ${h.secret}` } })
    assert.equal(response.statusCode, 405, method)
    assert.equal((await h.app.inject({ method, url: '/api/v1/mcp', headers: { authorization: 'Bearer wrong' } })).statusCode, 401)
  }
})

test('MCP HTTP : deux clients d un même jeton ne s attendent pas', async (t) => {
  const h = await harness(t)
  h.db.insert(conversations).values({
    id: 'busy', projectId: 'mine', userId: 'owner', title: 'Au travail', agent: 'claude',
    config: '{}', status: 'running', createdAt: 1, updatedAt: 1,
  }).run()
  // Le projet est un paramètre de l'appel, plus un état de process : rien ne sérialise.
  const started = Date.now()
  const slow = h.call('read_conversation', { id: 'busy', wait_seconds: 4 })
  await new Promise((resolve) => setTimeout(resolve, 300))
  const quick = await h.call('list_projects', {})
  assert.match(quick.content[0]!.text, /mine/)
  assert.ok(Date.now() - started < 3000, 'list_projects n a pas attendu read_conversation')
  const tokenId = h.db.select().from(apiTokens).all()[0]!.id
  assert.equal(h.mcp.relay.running(tokenId), 0, 'le mode global ne lance aucun process')
  assert.match((await slow).content[0]!.text, /Toujours au travail/)
})
