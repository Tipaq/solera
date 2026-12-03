import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { FastifyBaseLogger } from 'fastify'
import { z } from 'zod4'
import { openDatabase, projects, runMigrations, users } from '@solera/db'
import { McpSessionTokens } from '../src/agents/mcp-session-tokens.js'
import { EventLoopWatch } from '../src/mcp/event-loop-watch.js'
import { defineTool, toolText } from '../src/mcp/tools.js'
import { mcpApp, mcpClient, sessionScope } from './session-mcp-support.js'

/**
 * Le socle de l'ADR 0004 : le serveur répond lui-même au MCP avec le SDK v2, sert les
 * outils portés et relaie les autres à l'ancien `.mjs`.
 */

async function database(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'solera-mcp-server-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'test.sqlite')
  const { db, sqlite } = openDatabase(dbPath)
  runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
  t.after(() => sqlite.close())
  db.insert(users).values({ id: 'owner', username: 'owner', displayName: 'Owner', passwordHash: '', createdAt: 1 }).run()
  db.insert(projects).values({ id: 'project', name: 'Projet', workspacePath: join(dir, 'project'), ownerId: 'owner', visibility: 'private', instructionsMode: 'solera', createdAt: 1 }).run()
  return { db, dbPath }
}

const echo = defineTool({
  name: 'echo_conversation',
  description: 'Rend la conversation du jeton.',
  family: 'soleraMcp',
  schema: z.object({ prefix: z.string().describe('Devant la réponse.') }),
  handler: ({ prefix }, { caller }) =>
    toolText(`${prefix} ${caller.kind === 'session' ? caller.grant.conversationId : caller.user.username}`),
})

/** Porté, et pris à l'ancien : `list_sessions` vient de la famille du socle. */
const listSessions = defineTool({
  name: 'list_sessions',
  description: 'Version portée.',
  family: 'soleraMcp',
  schema: z.object({}),
  handler: () => toolText('servi par le serveur'),
})

const decide = defineTool({
  name: 'request_decision',
  description: 'Réservé à la famille decisions.',
  family: 'decisions',
  schema: z.object({}),
  handler: () => toolText('décidé'),
})

async function harness(t: TestContext, scope: Partial<Parameters<typeof sessionScope>[0]> = {}) {
  const { db, dbPath } = await database(t)
  const tokens = new McpSessionTokens()
  const { app, mcp } = await mcpApp(t, db, dbPath, tokens, [echo, listSessions, decide])
  const token = tokens.issue('conv', sessionScope({ projectId: 'project', conversationId: 'conv', ...scope }))
  const owner = `session:${tokens.resolve(token)!.id}`
  return { app, mcp, token, owner, ...mcpClient(app, token) }
}

const MODERN = '2026-07-28'
const modernMeta = { 'io.modelcontextprotocol/protocolVersion': MODERN, 'io.modelcontextprotocol/clientCapabilities': {} }

test('serveur MCP : un outil porté est servi sans lancer l ancien serveur', async (t) => {
  const h = await harness(t)
  const result = await h.call('echo_conversation', { prefix: 'conversation' })
  assert.equal(result.text, 'conversation conv')
  assert.equal(h.mcp.relay.running(h.owner), false)

  // Le schéma zod 4 est vérifié avant le handler, et l'erreur revient au modèle.
  const refused = await h.call('echo_conversation', {})
  assert.equal(refused.isError, true)
  assert.match(refused.text, /prefix/)
})

test('serveur MCP : le catalogue garde l ordre du .mjs et filtre par famille', async (t) => {
  const h = await harness(t)
  const tools = await h.tools()
  const names = tools.map((tool) => tool.name)
  // Le porté prend la place de l'ancien, une seule fois.
  assert.equal(names.filter((name) => name === 'list_sessions').length, 1)
  assert.equal(tools.find((tool) => tool.name === 'list_sessions')?.description, 'Version portée.')
  assert.equal((await h.call('list_sessions')).text, 'servi par le serveur')
  // Le nouveau, en fin de liste, avec son schéma JSON tiré de zod.
  const listed = tools.find((tool) => tool.name === 'echo_conversation')!
  assert.equal(listed.inputSchema.properties.prefix?.description, 'Devant la réponse.')
  assert.deepEqual(listed.inputSchema.required, ['prefix'])
  // Famille fermée : ni listé, ni servi, ni relayé.
  assert.ok(!names.includes('request_decision'))
  assert.equal((await h.call('request_decision')).isError, true)

  const granted = await harness(t, { decisions: true })
  assert.ok((await granted.toolNames()).includes('request_decision'))
  assert.equal((await granted.call('request_decision')).text, 'décidé')
})

test('serveur MCP : un client 2026-07-28 est servi sans initialize', async (t) => {
  const h = await harness(t)
  const post = (body: object, method: string, name?: string) =>
    h.app.inject({
      method: 'POST',
      url: '/api/v1/mcp',
      headers: {
        authorization: `Bearer ${h.token}`,
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': MODERN,
        'mcp-method': method,
        ...(name ? { 'mcp-name': name } : {}),
      },
      payload: { jsonrpc: '2.0', ...body },
    })

  const discovered = await post({ id: 1, method: 'server/discover', params: { _meta: modernMeta } }, 'server/discover')
  assert.equal(discovered.statusCode, 200, discovered.body)
  assert.ok(discovered.json().result.supportedVersions.includes(MODERN))

  const called = await post(
    { id: 2, method: 'tools/call', params: { name: 'echo_conversation', arguments: { prefix: 'moderne' }, _meta: modernMeta } },
    'tools/call',
    'echo_conversation',
  )
  assert.equal(called.statusCode, 200, called.body)
  assert.equal(called.json().result.content[0].text, 'moderne conv')

  const relayed = await post(
    { id: 3, method: 'tools/call', params: { name: 'list_cards', arguments: {}, _meta: modernMeta } },
    'tools/call',
    'list_cards',
  )
  assert.equal(relayed.statusCode, 200, relayed.body)
  assert.equal(relayed.json().result.isError, undefined, relayed.body)
})

test('serveur MCP : un client 2025 qui accepte le flux le reçoit en SSE', async (t) => {
  const h = await harness(t)
  const response = await h.app.inject({
    method: 'POST',
    url: '/api/v1/mcp',
    headers: { authorization: `Bearer ${h.token}`, accept: 'application/json, text/event-stream' },
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo_conversation', arguments: { prefix: 'flux' } } },
  })
  assert.equal(response.statusCode, 200)
  assert.match(String(response.headers['content-type']), /text\/event-stream/)
  assert.match(response.body, /flux conv/)
})

test('serveur MCP : une page d une autre origine est refusée', async (t) => {
  const h = await harness(t)
  const response = await h.app.inject({
    method: 'POST',
    url: '/api/v1/mcp',
    headers: { authorization: `Bearer ${h.token}`, origin: 'https://evil.example' },
    payload: { jsonrpc: '2.0', id: 1, method: 'ping' },
  })
  assert.equal(response.statusCode, 403)
})

test('boucle d événements : un blocage est journalisé avec l outil en cours', async () => {
  const warnings: { delayMs: number; mcpTools: string[] }[] = []
  const log = { warn: (entry: { delayMs: number; mcpTools: string[] }) => warnings.push(entry) } as unknown as FastifyBaseLogger
  const watch = new EventLoopWatch(log)
  watch.start()
  try {
    // Que l'échantillonnage ait commencé : sa première mesure ne compte pas.
    await new Promise((resolve) => setTimeout(resolve, 100))
    await watch.track('slow_tool', async () => {
      const until = Date.now() + 250
      while (Date.now() < until) {
        // Bloque la boucle, comme un outil fautif.
      }
    })
    await new Promise((resolve) => setTimeout(resolve, 1200))
  } finally {
    watch.stop()
  }
  const blocked = warnings.find((entry) => entry.mcpTools.includes('slow_tool'))
  assert.ok(blocked, JSON.stringify(warnings))
  assert.ok(blocked.delayMs > 100)
})
