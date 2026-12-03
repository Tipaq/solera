import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { eq } from 'drizzle-orm'
import {
  agentRequests,
  cardReviews,
  cards,
  conversations,
  openDatabase,
  projects,
  runMigrations,
  users,
  type Db,
} from '@solera/db'
import type { AgentConfig, AgentModelDto } from '@solera/protocol'
import { sessionScopeEnv, type McpSessionScope } from '../src/agents/mcp-builtin.js'
import { McpSessionTokens } from '../src/agents/mcp-session-tokens.js'
import type { AgentRegistry } from '../src/agents/registry.js'
import { createApiToken } from '../src/auth/api-tokens.js'
import type { Config } from '../src/config.js'
import { Environments } from '../src/environments/environments.js'
import { EventLog } from '../src/events/event-log.js'
import { CARD_TOOLS } from '../src/cards/mcp-tools.js'
import { PORTED_TOOLS } from '../src/mcp/catalog.js'
import { AgentRequests } from '../src/sessions/agent-requests.js'
import type { SessionManager } from '../src/sessions/session-manager.js'
import { mcpApp, mcpClient, sessionScope, type ListedTool } from './session-mcp-support.js'

/**
 * Les outils de session portés dans le serveur (#359, ADR 0004) rendent ce que rendait
 * l'ancien `.mjs` passé par `agent_requests` : même catalogue, mêmes réponses. Chaque
 * appel part des deux côtés sur la même base et le même service, et les textes se
 * comparent une fois les identifiants neufs masqués.
 */

const ENTRY = fileURLToPath(new URL('../src/mcp/solera-mcp.mjs', import.meta.url))
// Les outils de cartes ont leur propre test (`mcp-card-tools.test.ts`).
const CARDS = new Set(CARD_TOOLS.map((tool) => tool.name))
const ported = (mode: 'session' | 'global') =>
  new Set(PORTED_TOOLS.filter((tool) => (tool.mode ?? 'session') === mode && !CARDS.has(tool.name)).map((tool) => tool.name))

const model = (value: string, efforts: string[], isDefault = false): AgentModelDto => ({
  value,
  displayName: value.toUpperCase(),
  description: '',
  isDefault,
  efforts: efforts.map((effort) => ({ value: effort, description: '' })),
  defaultEffort: efforts[0] ?? null,
}) as unknown as AgentModelDto

interface Result {
  text: string
  isError: boolean
}

async function harness(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'solera-mcp-session-tools-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'test.sqlite')
  const { db, sqlite } = openDatabase(dbPath)
  runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
  t.after(() => sqlite.close())

  db.insert(users).values({ id: 'owner', username: 'owner', displayName: 'Owner', passwordHash: '', createdAt: 1 }).run()
  db.insert(projects).values({ id: 'project', name: 'Projet', workspacePath: dir, ownerId: 'owner', visibility: 'private', instructionsMode: 'solera', createdAt: 1 }).run()
  const conversation = (id: string, values: Partial<typeof conversations.$inferInsert> = {}) =>
    db.insert(conversations).values({
      id, projectId: 'project', userId: 'owner', title: `Session ${id}`, agent: 'claude', config: '{}', status: 'idle',
      createdAt: 1, updatedAt: Date.now(), ...values,
    }).run()

  const gestures: string[] = []
  const sessions = {
    async sendMessage(to: string, _id: string, text: string) {
      gestures.push(`message ${to} ${text}`)
    },
    async steer(to: string, _id: string, text: string) {
      gestures.push(`steer ${to} ${text}`)
      return true
    },
    async interrupt(to: string) {
      gestures.push(`interrupt ${to}`)
    },
    statusBus: new EventEmitter(),
    resolveDefaults: async (config: AgentConfig) => config,
    environments: new Environments(db),
  } as unknown as SessionManager
  const catalog: Record<string, AgentModelDto[]> = {
    claude: [model('default', ['low', 'high'], true), model('opus', ['low', 'high', 'max'])],
    codex: [model('gpt-5.5', ['low', 'medium'], true)],
  }
  const registry = {
    adapter: (agent: string) => ({
      models: async () => {
        if (!catalog[agent]) throw new Error('absent')
        return { models: catalog[agent] }
      },
      resolveDefaults: async (config: AgentConfig) => (config.model ? config : { ...config, model: catalog[agent]?.[0]?.value ?? '' }),
    }),
  } as unknown as AgentRegistry
  const config = { paths: { worktrees: join(dir, 'worktrees') }, mcp: { decisions: false } } as unknown as Config
  const requests = new AgentRequests({ db, config }, sessions, registry, new EventLog(db))

  const tokens = new McpSessionTokens()
  const { app } = await mcpApp(t, db, dbPath, tokens, PORTED_TOOLS, { agentRequests: requests })

  /** L'ancien chemin : le `.mjs` dépose la demande, le balayage la traite. */
  const legacy = async (env: Record<string, string>, method: string, params?: object) => {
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

  /** Une session : son client sur le serveur, et l'ancien `.mjs` lancé avec la même portée. */
  const session = (scope: McpSessionScope) => {
    const token = tokens.issue(scope.conversationId, scope)
    const env = {
      ...sessionScopeEnv(scope, dbPath),
      // Ce que le relais pose aussi : `share_artifact` n'est listé qu'avec.
      SOLERA_MCP_URL: 'http://127.0.0.1:0',
      SOLERA_MCP_TOKEN: token,
    }
    return side(mcpClient(app, token), env)
  }

  const { secret } = createApiToken(db, {
    userId: 'owner', label: 'mcp', scopes: ['mcp'], projectIds: [], agent: 'claude', config: {}, expiresAt: null, webhookUrl: null,
  })
  const global = side(mcpClient(app, secret), {
    SOLERA_MCP_GLOBAL: '1',
    SOLERA_MCP_DB: dbPath,
    SOLERA_MCP_USER: 'owner',
    SOLERA_MCP_MEMORY: '',
    SOLERA_MCP_PROJECTS: '',
  })

  function side(client: ReturnType<typeof mcpClient>, env: Record<string, string>) {
    return {
      served: {
        tools: client.tools,
        call: async (name: string, args: object): Promise<Result> => {
          const result = await client.call(name, args)
          return { text: result.text, isError: result.isError === true }
        },
      },
      legacy: {
        tools: async () => (await legacy(env, 'tools/list')).tools as ListedTool[],
        call: async (name: string, args: object): Promise<Result> => {
          const result = (await legacy(env, 'tools/call', { name, arguments: args })) as { content: { text: string }[]; isError?: boolean }
          return { text: result.content[0]?.text ?? '', isError: result.isError === true }
        },
      },
    }
  }

  return { db, conversation, session, global, gestures, requests }
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g
const masked = (result: Result) => ({ ...result, text: result.text.replace(UUID, '<id>') })

type Side = ReturnType<Awaited<ReturnType<typeof harness>>['session']>

/** Le même catalogue : les mêmes noms dans le même ordre, et les outils portés à l'identique. */
async function sameCatalog(side: Side, mode: 'session' | 'global' = 'session') {
  const PORTED = ported(mode)
  const [served, legacy] = await Promise.all([side.served.tools(), side.legacy.tools()])
  // Le `.mjs` n'a plus les outils de cartes, sauf `create_card` pour le mode global.
  const names = (tools: ListedTool[]) => tools.map((tool) => tool.name).filter((name) => !CARDS.has(name))
  assert.deepEqual(names(served), names(legacy))
  for (const tool of served.filter((tool) => PORTED.has(tool.name))) {
    const old = legacy.find((entry) => entry.name === tool.name)!
    assert.equal(tool.description, old.description, tool.name)
    assert.deepEqual(tool.inputSchema, old.inputSchema, tool.name)
  }
  return served.map((tool) => tool.name).filter((name) => PORTED.has(name))
}

/** Le même résultat des deux côtés : l'ancien d'abord, puis le servi, sur le même état. */
async function sameCall(side: Side, name: string, args: object, reset?: () => void) {
  const legacy = masked(await side.legacy.call(name, args))
  reset?.()
  const served = masked(await side.served.call(name, args))
  assert.deepEqual(served, legacy, `${name} ${JSON.stringify(args)}`)
  return served
}

function reviewer(db: Db) {
  db.insert(cards).values({ id: 'card', projectId: 'project', number: 1, title: 'Carte', column: 'in_progress', position: 1, createdBy: 'owner', createdAt: 1, updatedAt: 1 } as typeof cards.$inferInsert).run()
  db.insert(cardReviews).values({
    id: 'review', projectId: 'project', cardId: 'card', authorConversationId: 'author', reviewerConversationId: 'reviewer',
    prNumber: 12, prUrl: 'https://example.test/pr/12', branch: 'feat/x', base: 'main', headSha: 'abc', createdAt: 1, updatedAt: 1,
  }).run()
}

test('outils de session portés : le même catalogue que l ancien serveur, portée par portée', async (t) => {
  const h = await harness(t)
  h.conversation('author')
  h.conversation('reviewer')
  h.conversation('free', { projectId: null })
  reviewer(h.db)

  const author = await sameCatalog(h.session(sessionScope({ projectId: 'project', conversationId: 'author', projectFiling: true, decisions: true })))
  assert.deepEqual(
    [...author].sort(),
    ['create_project', 'list_models', 'move_conversation', 'rename_session', 'request_decision', 'request_review', 'start_session'],
  )
  const plain = await sameCatalog(h.session(sessionScope({ projectId: 'project', conversationId: 'author' })))
  assert.deepEqual([...plain].sort(), ['list_models', 'rename_session', 'request_review', 'start_session'])
  const review = await sameCatalog(h.session(sessionScope({ projectId: 'project', conversationId: 'reviewer' })))
  assert.deepEqual([...review].sort(), ['list_models', 'rename_session', 'start_session', 'submit_review'])
  const free = await sameCatalog(h.session(sessionScope({ conversationId: 'free', projectFiling: true, decisions: true })))
  assert.deepEqual([...free].sort(), ['create_project', 'move_conversation', 'rename_session'])
  const global = await sameCatalog(h.global, 'global')
  assert.deepEqual([...global].sort(), ['interrupt_session', 'reply_session', 'send_session_message'])
})

test('outils de session portés : les mêmes réponses que par agent_requests', async (t) => {
  const h = await harness(t)
  h.conversation('author')
  h.conversation('reviewer')
  reviewer(h.db)
  const author = h.session(sessionScope({ projectId: 'project', conversationId: 'author', projectFiling: true, decisions: true }))

  // rename_session : le titre posé, puis les refus.
  const resetTitle = () => h.db.update(conversations).set({ title: 'Session author' }).where(eq(conversations.id, 'author')).run()
  assert.match((await sameCall(author, 'rename_session', { title: 'Titre neuf' }, resetTitle)).text, /Titre neuf/)
  await sameCall(author, 'rename_session', { title: '   ' })
  await sameCall(author, 'rename_session', { title: 'x'.repeat(61) })

  // list_models : tout le catalogue, puis un seul CLI.
  await sameCall(author, 'list_models', {})
  await sameCall(author, 'list_models', { agent: 'codex' })

  // start_session : une session lancée de chaque côté, et le refus d'une mission vide.
  const launched = await sameCall(author, 'start_session', { prompt: 'Corriger le titre tronqué.', title: 'Titre tronqué' })
  assert.match(launched.text, /Session lancée : « Titre tronqué », id <id>/)
  const rows = h.db.select().from(agentRequests).where(eq(agentRequests.kind, 'start_session')).all()
  assert.equal(rows.length, 2, 'la ligne du lancement reste, pour la chaîne et la cadence')
  assert.ok(rows.every((row) => row.launchedConversationId && row.settledAt && !row.isError))
  await sameCall(author, 'start_session', { prompt: '  ' })
  await sameCall(author, 'start_session', { prompt: 'x'.repeat(20001) })

  // Les refus du service, rendus tels quels.
  await sameCall(author, 'request_decision', { question: 'On fusionne ?' })
  await sameCall(author, 'request_decision', { question: ' ' })
  await sameCall(author, 'create_project', { path: '/nulle/part' })
  await sameCall(author, 'create_project', { path: ' ' })
  await sameCall(author, 'move_conversation', { conversation: 'fantome' })
  await sameCall(author, 'request_review', { pr: '12' })
  await sameCall(author, 'request_review', { pr: ' ' })
  await sameCall(author, 'request_review', { pr: 12 })
  const reviewerSide = h.session(sessionScope({ projectId: 'project', conversationId: 'reviewer' }))
  await sameCall(reviewerSide, 'submit_review', { verdict: 'approve', summary: 'Rien à redire.' })

  // Rien ne reste en attente du balayage.
  assert.equal(h.db.select().from(agentRequests).all().filter((row) => row.settledAt === null).length, 0)
})

test('mode global : les gestes sur une session rendent les mêmes réponses', async (t) => {
  const h = await harness(t)
  h.conversation('idle')
  h.conversation('busy', { status: 'running' })
  h.conversation('archived', { archivedAt: 1 })
  h.db.insert(users).values({ id: 'other', username: 'other', displayName: 'Other', passwordHash: '', createdAt: 2 }).run()
  h.conversation('theirs', { userId: 'other' })

  await sameCall(h.global, 'interrupt_session', { session: 'idle' })
  await sameCall(h.global, 'interrupt_session', { session: 'fantome' })
  await sameCall(h.global, 'interrupt_session', { session: 'theirs' })
  await sameCall(h.global, 'interrupt_session', { session: 'archived' })
  await sameCall(h.global, 'interrupt_session', { session: 'busy' })
  await sameCall(h.global, 'send_session_message', { to: 'busy', body: 'Reprends la carte 3.' })
  await sameCall(h.global, 'send_session_message', { to: 'idle', body: ' ' })
  await sameCall(h.global, 'reply_session', { session: 'idle' })
  assert.deepEqual(h.gestures, [
    'interrupt busy',
    'interrupt busy',
    'steer busy Reprends la carte 3.',
    'steer busy Reprends la carte 3.',
  ])
})

test('un outil porté rend la main à son délai quand le service tarde, et à l abandon du client', async (t) => {
  const h = await harness(t)
  h.conversation('author')
  const tool = PORTED_TOOLS.find((entry) => entry.name === 'start_session')!
  let release: () => void = () => {}
  const slow = {
    perform: () =>
      new Promise((resolve) => {
        release = () => resolve({ text: 'fini', isError: false })
      }),
  } as unknown as AgentRequests
  const abort = new AbortController()
  const caller = {
    kind: 'session' as const,
    grant: { id: 'g', conversationId: 'author', scope: sessionScope({ projectId: 'project', conversationId: 'author' }) },
    secret: '',
  }
  const pending = tool.handler({ prompt: 'Mission' }, { caller, app: { db: h.db, config: {} as Config }, services: { agentRequests: slow }, signal: abort.signal })
  abort.abort()
  const result = await pending
  assert.equal(result.isError, true)
  assert.match((result.content[0] as { text: string }).text, /pas encore fini de lancer la session/)
  release()
})

test('un appel déjà abandonné ne lance rien et rend la main tout de suite', async (t) => {
  const h = await harness(t)
  const tool = PORTED_TOOLS.find((entry) => entry.name === 'request_review')!
  let performed = 0
  const counting = {
    perform: async () => {
      performed += 1
      return { text: 'fait', isError: false }
    },
  } as unknown as AgentRequests
  const abort = new AbortController()
  abort.abort()
  const caller = {
    kind: 'session' as const,
    grant: { id: 'g', conversationId: 'author', scope: sessionScope({ projectId: 'project', conversationId: 'author' }) },
    secret: '',
  }
  const started = Date.now()
  const result = await tool.handler({ pr: '12' }, { caller, app: { db: h.db, config: {} as Config }, services: { agentRequests: counting }, signal: abort.signal })
  assert.equal(result.isError, true)
  assert.equal(performed, 0)
  assert.ok(Date.now() - started < 1000)
})
