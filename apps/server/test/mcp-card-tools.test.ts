import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { asc } from 'drizzle-orm'
import {
  agentRequests,
  cardBlocks,
  cardRelations,
  cards,
  conversations,
  openDatabase,
  projects,
  runMigrations,
  users,
} from '@solera/db'
import { DEFAULT_CLAUDE_CONFIG } from '@solera/protocol'
import { sessionScopeEnv, type McpSessionScope } from '../src/agents/mcp-builtin.js'
import { McpSessionTokens } from '../src/agents/mcp-session-tokens.js'
import type { AgentRegistry } from '../src/agents/registry.js'
import type { Config } from '../src/config.js'
import { EventLog } from '../src/events/event-log.js'
import { PORTED_TOOLS } from '../src/mcp/catalog.js'
import { AgentRequests } from '../src/sessions/agent-requests.js'
import type { SessionManager } from '../src/sessions/session-manager.js'
import { mcpApp, mcpClient, sessionScope, type ListedTool } from './session-mcp-support.js'

const ENTRY = fileURLToPath(new URL('../src/mcp/solera-mcp.mjs', import.meta.url))
const CARD_TOOLS = [
  'move_card',
  'create_card',
  'append_card_description',
  'edit_subtasks',
  'promote_subtask',
  'link_card',
  'relate_cards',
  'propose_cards',
  'request_card_change',
]

const AWAITS_CLICK = ['request_card_change', 'propose_cards']

interface Result {
  text: string
  isError: boolean
}

async function harness(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'solera-mcp-card-tools-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'test.sqlite')
  const { db, sqlite } = openDatabase(dbPath)
  runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
  t.after(() => sqlite.close())

  db.insert(users).values({ id: 'owner', username: 'owner', displayName: 'Owner', passwordHash: '', createdAt: 1 }).run()
  db.insert(projects).values({ id: 'project', name: 'Projet', workspacePath: dir, ownerId: 'owner', visibility: 'private', instructionsMode: 'solera', createdAt: 1 }).run()
  const card = (number: number, values: Partial<typeof cards.$inferInsert> = {}) =>
    db.insert(cards).values({
      id: `card-${number}`, projectId: 'project', number, title: `Carte ${number}`, column: 'todo', position: number,
      createdBy: 'owner', createdAt: 1, updatedAt: 1, acceptedAt: 1, ...values,
    } as typeof cards.$inferInsert).run()
  card(1, { column: 'in_progress', description: 'Le travail.\n\n## Sous-tâches\n\n- [ ] Écrire\n- [ ] Tester\n- [ ] Un gros morceau' })
  card(2)
  card(3)
  const conversation = (id: string, values: Partial<typeof conversations.$inferInsert> = {}) =>
    db.insert(conversations).values({
      id, projectId: 'project', userId: 'owner', title: `Session ${id}`, agent: 'claude', config: JSON.stringify({ ...DEFAULT_CLAUDE_CONFIG, cardFiling: true, proposeCards: true }), status: 'idle',
      createdAt: 1, updatedAt: Date.now(), ...values,
    }).run()
  conversation('author', { cardId: 'card-1' })
  conversation('loose')
  conversation('free', { projectId: null })

  const sessions = { statusBus: { emit() {} } } as unknown as SessionManager
  const config = { paths: { worktrees: join(dir, 'worktrees') }, mcp: { decisions: false, cardFiling: true } } as unknown as Config
  const requests = new AgentRequests({ db, config }, sessions, {} as AgentRegistry, new EventLog(db))
  const tokens = new McpSessionTokens()
  const { app } = await mcpApp(t, db, dbPath, tokens, PORTED_TOOLS, { agentRequests: requests })

  const legacyRpc = async (env: Record<string, string>, method: string, params?: object) => {
    const child = spawn(process.execPath, [ENTRY], { env: { ...process.env, ...env } })
    let stdout = ''
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString()
    })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }) + '\n')
    const deadline = Date.now() + 10000
    while (!stdout.includes('\n') && Date.now() < deadline) {
      await requests.sweep()
      await new Promise((done) => setTimeout(done, 30))
    }
    child.kill()
    return JSON.parse(stdout).result
  }

  const served = (scope: McpSessionScope) => {
    const client = mcpClient(app, tokens.issue(scope.conversationId, scope))
    return {
      tools: client.tools,
      call: async (name: string, args: object): Promise<Result> => {
        const result = await client.call(name, args)
        return { text: result.text, isError: result.isError === true }
      },
    }
  }
  const legacy = (scope: McpSessionScope) => {
    const env = { ...sessionScopeEnv(scope, dbPath), SOLERA_MCP_URL: 'http://127.0.0.1:0', SOLERA_MCP_TOKEN: 'x' }
    return {
      tools: async () => (await legacyRpc(env, 'tools/list')).tools as ListedTool[],
      call: async (name: string, args: object): Promise<Result> => {
        const result = (await legacyRpc(env, 'tools/call', { name, arguments: args })) as { content: { text: string }[]; isError?: boolean }
        return { text: result.content[0]?.text ?? '', isError: result.isError === true }
      },
    }
  }

  /** Ce que les outils ont écrit, sans ce qui change d'un tirage à l'autre. */
  const board = () => {
    const rows = db.select().from(cards).orderBy(asc(cards.number)).all()
    const number = (id: string | null) => (id === null ? null : `#${rows.find((row) => row.id === id)?.number}`)
    return {
      cards: rows.map((row) => ({
        number: row.number, title: row.title, column: row.column, parent: number(row.parentId), description: row.description.replace(/\d{4}-\d{2}-\d{2}/g, '<date>'),
      })),
      blocks: db.select().from(cardBlocks).all().map((row) => `${number(row.sourceId)}>${number(row.targetId)}`).sort(),
      relations: db.select().from(cardRelations).all().map((row) => `${number(row.sourceId)} ${row.kind} ${number(row.targetId)}`).sort(),
      links: db.select().from(conversations).orderBy(asc(conversations.id)).all().map((row) => `${row.id}:${number(row.cardId)}`),
      // Les seules lignes qui survivent à l'appel : celles qui attendent un clic.
      awaiting: db.select().from(agentRequests).all().filter((row) => AWAITS_CLICK.includes(row.kind)).map((row) => `${row.kind}:${row.isError}`).sort(),
    }
  }

  return { db, served, legacy, board }
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g
const masked = (result: Result) => ({ ...result, text: result.text.replace(UUID, '<id>') })

const author = sessionScope({ projectId: 'project', conversationId: 'author', cardFiling: true, proposeCards: true })
const loose = sessionScope({ projectId: 'project', conversationId: 'loose' })

/** Les appels, dans l'ordre : les gestes qui écrivent, puis les refus. */
const CALLS: [string, object, McpSessionScope?][] = [
  ['move_card', { column: 'review', reason: 'PR #34 ouverte' }],
  ['move_card', { column: 'to_clarify' }],
  ['move_card', { column: 'done' }],
  ['create_card', { title: 'Bug croisé', description: 'Le titre déborde.', parent: 1, subtasks: ['Reproduire'], blocks: [3] }],
  ['create_card', { title: '  ' }],
  ['append_card_description', { text: 'La réponse tranche : on garde le nom.' }],
  ['append_card_description', { text: ' ' }],
  ['edit_subtasks', { check: ['Écrire'], add: ['Documenter'] }],
  ['edit_subtasks', { check: ['Inconnue'] }],
  ['promote_subtask', { subtask: 'Un gros morceau', title: 'Le gros morceau' }],
  ['promote_subtask', { subtask: ' ' }],
  ['relate_cards', { kind: 'related', target: 2 }],
  ['relate_cards', { kind: 'duplicate_of', card: 3, target: 2 }],
  ['relate_cards', { kind: 'related', target: 2, remove: true }],
  ['relate_cards', { kind: 'related', target: 99 }],
  ['link_card', { card: 2 }],
  ['link_card', { card: 2 }, loose],
  ['propose_cards', { cards: [{ title: 'A', subtasks: ['x'] }, { key: 'b', title: 'B', after: ['1'], related: [2] }] }],
  ['propose_cards', { cards: [] }],
  ['propose_cards', { cards: Array.from({ length: 21 }, (_, i) => ({ title: `C${i}` })) }],
  ['request_card_change', { changes: [{ card: 2, column: 'abandoned', reason: 'Doublon de #3.' }] }],
  ['request_card_change', { changes: [] }],
  ['request_card_change', { changes: [{ card: 2, column: 'fini', reason: 'r' }] }],
  ['request_card_change', { changes: [{ card: 2, column: 'done', reason: ' ' }] }],
  ['request_card_change', { changes: Array.from({ length: 21 }, (_, i) => ({ card: i + 1, reason: 'r' })) }],
]

test('outils de cartes portés : le même catalogue que l ancien serveur, portée par portée', async (t) => {
  const h = await harness(t)
  const scopes = [
    author,
    sessionScope({ projectId: 'project', conversationId: 'author' }),
    sessionScope({ conversationId: 'free', cardFiling: true, proposeCards: true }),
  ]
  for (const scope of scopes) {
    const [served, legacy] = await Promise.all([h.served(scope).tools(), h.legacy(scope).tools()])
    const pick = (tools: ListedTool[]) => tools.filter((tool) => CARD_TOOLS.includes(tool.name)).sort((a, b) => a.name.localeCompare(b.name))
    assert.deepEqual(pick(served), pick(legacy))
  }
})

test('outils de cartes portés : les mêmes réponses et les mêmes écritures que par agent_requests', async (t) => {
  const [a, b] = await Promise.all([harness(t), harness(t)])
  for (const [name, args, scope = author] of CALLS) {
    const before = masked(await a.legacy(scope).call(name, args))
    const after = masked(await b.served(scope).call(name, args))
    assert.deepEqual(after, before, `${name} ${JSON.stringify(args)}`)
    assert.deepEqual(b.board(), a.board(), `${name} ${JSON.stringify(args)}`)
  }
})
