import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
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
import type { McpSessionScope } from '../src/agents/mcp-builtin.js'
import { McpSessionTokens } from '../src/agents/mcp-session-tokens.js'
import type { AgentRegistry } from '../src/agents/registry.js'
import { CARD_TOOLS } from '../src/cards/mcp-tools.js'
import type { Config } from '../src/config.js'
import { EventLog } from '../src/events/event-log.js'
import { PORTED_TOOLS } from '../src/mcp/catalog.js'
import { AgentRequests } from '../src/sessions/agent-requests.js'
import type { SessionManager } from '../src/sessions/session-manager.js'
import { mcpApp, mcpClient, sessionScope, type ListedTool } from './session-mcp-support.js'

/**
 * Les outils de cartes portés dans le serveur (#360, ADR 0004) rendent ce que rendait
 * l'ancien `.mjs` passé par `agent_requests`. Ses définitions en sont retirées : la
 * fixture garde ce qu'il annonçait, ce qu'il répondait et l'état du board après chaque
 * appel, capturés sur la même suite d'appels avant le retrait.
 */

interface Result {
  text: string
  isError: boolean
}

interface Legacy {
  tools: ListedTool[]
  offered: Record<'author' | 'plain' | 'free', string[]>
  steps: { call: [string, object, string]; result: Result; board: unknown }[]
}

const legacy = JSON.parse(
  await readFile(fileURLToPath(new URL('./fixtures/mcp-card-tools-legacy.json', import.meta.url)), 'utf8'),
) as Legacy

const NAMES = new Set(CARD_TOOLS.map((tool) => tool.name))
/** Les seules lignes d'`agent_requests` qui survivent à l'appel : celles qui attendent un clic. */
const AWAITS_CLICK = ['request_card_change', 'propose_cards']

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
      id, projectId: 'project', userId: 'owner', title: `Session ${id}`, agent: 'claude',
      config: JSON.stringify({ ...DEFAULT_CLAUDE_CONFIG, cardFiling: true, proposeCards: true }), status: 'idle',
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
      awaiting: db.select().from(agentRequests).all().filter((row) => AWAITS_CLICK.includes(row.kind)).map((row) => `${row.kind}:${row.isError}`).sort(),
    }
  }

  return { db, served, board }
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g
const masked = (result: Result) => ({ ...result, text: result.text.replace(UUID, '<id>') })

const scopes: Record<string, McpSessionScope> = {
  author: sessionScope({ projectId: 'project', conversationId: 'author', cardFiling: true, proposeCards: true }),
  plain: sessionScope({ projectId: 'project', conversationId: 'author' }),
  free: sessionScope({ conversationId: 'free', cardFiling: true, proposeCards: true }),
  loose: sessionScope({ projectId: 'project', conversationId: 'loose' }),
}

test('outils de cartes portés : le même catalogue que l ancien serveur, portée par portée', async (t) => {
  const h = await harness(t)
  const cardTools = (tools: ListedTool[]) => tools.filter((tool) => NAMES.has(tool.name)).sort((a, b) => a.name.localeCompare(b.name))
  for (const [scope, names] of Object.entries(legacy.offered)) {
    assert.deepEqual(cardTools(await h.served(scopes[scope]!).tools()).map((tool) => tool.name), names, scope)
  }
  assert.deepEqual(cardTools(await h.served(scopes.author!).tools()), legacy.tools)
})

test('outils de cartes portés : les mêmes réponses et les mêmes écritures que par agent_requests', async (t) => {
  const h = await harness(t)
  for (const { call: [name, args, scope], result, board } of legacy.steps) {
    const label = `${name} ${JSON.stringify(args)}`
    assert.deepEqual(masked(await h.served(scopes[scope]!).call(name, args)), result, label)
    assert.deepEqual(h.board(), board, label)
  }
})
