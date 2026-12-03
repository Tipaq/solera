import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { eq } from 'drizzle-orm'
import {
  agentRequests,
  cardReviews,
  cards,
  projectActions,
  conversations,
  openDatabase,
  projects,
  runMigrations,
  scheduledTasks,
  users,
  worktrees,
  type Db,
} from '@solera/db'
import type { AgentConfig, AgentModelDto } from '@solera/protocol'
import { createAction, type ActionRunner } from '../src/actions/actions.js'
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
import { WorktreeStatusService } from '../src/worktrees/status-service.js'
import { mcpApp, mcpClient, sessionScope, type ListedTool } from './session-mcp-support.js'

/**
 * Les outils de session portés dans le serveur (#359, ADR 0004) rendent ce que rendait
 * l'ancien `.mjs` passé par `agent_requests` : même catalogue, mêmes réponses. Chaque
 * appel part des deux côtés sur la même base et le même service, et les textes se
 * comparent une fois les identifiants neufs masqués.
 */

const ENTRY = fileURLToPath(new URL('../src/mcp/solera-mcp.mjs', import.meta.url))
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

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
  // Un vrai dépôt, pour les worktrees.
  const repo = join(dir, 'repo')
  await mkdir(repo)
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'user.name', 'Test')
  git(repo, 'config', 'user.email', 'test@example.test')
  await writeFile(join(repo, 'README.md'), 'main\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'root')
  db.insert(projects).values({ id: 'project', name: 'Projet', workspacePath: repo, ownerId: 'owner', visibility: 'private', instructionsMode: 'solera', createdAt: 1 }).run()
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
    runnerEnvironment: () => undefined,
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
  // Les lancements d'actions, sans terminal ni systemd : le service écrit sa réponse sur ce qu'ils rendent.
  const actions = {
    run: async () => {
      gestures.push('run')
      return { service: null, alreadyRunning: false, terminal: null }
    },
    forget: async () => {
      gestures.push('forget')
    },
  } as unknown as ActionRunner
  const log = new EventLog(db)
  const requests = new AgentRequests({ db, config }, sessions, registry, log, undefined, new WorktreeStatusService(db, log), actions)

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

  return { db, dir, repo, conversation, session, global, gestures, requests }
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

/** Ce que toute session d'un projet voit, hors revue. */
const PROJECT_TOOLS = [
  'create_worktree', 'list_models', 'list_worktrees', 'register_action', 'remove_action', 'rename_session', 'run_action',
  'schedule_task', 'start_session',
]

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
    [
      'create_project', 'create_worktree', 'list_models', 'list_worktrees', 'move_conversation', 'register_action', 'remove_action',
      'rename_session', 'request_decision', 'request_review', 'run_action', 'schedule_task', 'start_session',
    ],
  )
  const plain = await sameCatalog(h.session(sessionScope({ projectId: 'project', conversationId: 'author' })))
  assert.deepEqual([...plain].sort(), [...PROJECT_TOOLS, 'request_review'].sort())
  const review = await sameCatalog(h.session(sessionScope({ projectId: 'project', conversationId: 'reviewer' })))
  assert.deepEqual([...review].sort(), [...PROJECT_TOOLS, 'submit_review'].sort())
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

test('worktrees, actions et tâches planifiées : les mêmes réponses que par agent_requests', async (t) => {
  const h = await harness(t)
  h.conversation('author')
  const author = h.session(sessionScope({ projectId: 'project', conversationId: 'author' }))

  // La boucle d'événements pendant les appels servis : le git et les attentes y sont
  // asynchrones, aucun ne doit la tenir (ADR 0004). Et aucune ligne d'`agent_requests`,
  // que seul l'ancien `.mjs` écrit pour ces genres.
  const loop = monitorEventLoopDelay({ resolution: 10 })
  let worst = { name: '', ms: 0 }
  const rowCount = () => h.db.select().from(agentRequests).all().length
  const served = author.served.call
  author.served.call = async (name, args) => {
    const before = rowCount()
    loop.enable()
    try {
      return await served(name, args)
    } finally {
      loop.disable()
      const ms = Math.round(loop.max / 1e6)
      if (ms >= worst.ms) worst = { name, ms }
      loop.reset()
      assert.equal(rowCount(), before, `${name} a écrit dans agent_requests`)
    }
  }

  // create_worktree : une branche neuve de chaque côté, puis un arbre qui existe déjà.
  const path = join(h.dir, 'worktrees', 'project', 'feat__mcp')
  const forget = () => {
    git(h.repo, 'worktree', 'remove', '--force', path)
    git(h.repo, 'branch', '-D', 'feat/mcp')
    h.db.delete(worktrees).run()
  }
  assert.match((await sameCall(author, 'list_worktrees', {})).text, /Aucun worktree/)
  assert.match((await sameCall(author, 'create_worktree', { branch: 'feat/mcp' }, forget)).text, /Branche neuve, partie de main/)
  assert.match((await sameCall(author, 'create_worktree', { branch: 'feat/mcp' })).text, /existait déjà/)
  await sameCall(author, 'create_worktree', { branch: ' ' })
  await sameCall(author, 'create_worktree', { branch: 'feat/autre', base: '--orphan' })
  assert.match((await sameCall(author, 'list_worktrees', {})).text, /`feat\/mcp`/)

  // register_action : une création de chaque côté, une modification, les refus du service.
  const dropNew = () => h.db.delete(projectActions).where(eq(projectActions.label, 'Tests')).run()
  const created = await sameCall(author, 'register_action', { label: 'Tests', kind: 'task', command: 'pnpm test' }, dropNew)
  assert.match(created.text, /proposée/)
  const action = createAction(h.db, 'project', { label: 'Serveur', kind: 'task', command: 'exit 0' }, null)
  await sameCall(author, 'register_action', { id: action.id, label: 'Serveur de dev' })
  await sameCall(author, 'register_action', { id: action.id, schedule: null })
  await sameCall(author, 'register_action', { label: 'X', kind: 'task', command: 'ls', subdir: '../ailleurs' })
  await sameCall(author, 'register_action', { label: 'X', kind: 'task', command: 'ls', schedule: { every_minutes: 1 } })
  await sameCall(author, 'register_action', { id: 'fantome', label: 'X' })

  // run_action : un lancement, l'argument refusé, une action inconnue.
  await sameCall(author, 'run_action', { id: action.id })
  await sameCall(author, 'run_action', { id: action.id, args: ['--only', 'x'] })
  await sameCall(author, 'run_action', { id: 'fantome' })
  await sameCall(author, 'run_action', { id: ' ' })

  // remove_action : supprimée d'un côté, remise pour l'autre.
  const current = h.db.select().from(projectActions).where(eq(projectActions.id, action.id)).get()!
  const restore = () => h.db.insert(projectActions).values(current).run()
  await sameCall(author, 'remove_action', { id: action.id }, restore)
  await sameCall(author, 'remove_action', { id: ' ' })
  assert.deepEqual(h.gestures, ['run', 'run', 'forget', 'forget'])

  // schedule_task : une tâche de chaque côté, puis les refus.
  const dropTasks = () => h.db.delete(scheduledTasks).run()
  const task = { name: 'Veille', prompt: 'Vérifie les versions des CLI.', cron: '0 9 * * 1' }
  assert.match((await sameCall(author, 'schedule_task', task, dropTasks)).text, /Veille/)
  await sameCall(author, 'schedule_task', { ...task, cron: undefined, every_minutes: 5 })
  await sameCall(author, 'schedule_task', { ...task, cron: undefined, on_demand: false })
  await sameCall(author, 'schedule_task', { ...task, name: ' ' })
  await sameCall(author, 'schedule_task', { ...task, prompt: 'x'.repeat(20001) })
  await sameCall(author, 'schedule_task', { ...task, check_script: 'x'.repeat(20001) })

  // Une mesure, pas une assertion : la machine des tests est partagée.
  t.diagnostic(`plus long blocage de la boucle pendant un appel servi : ${worst.ms} ms (${worst.name})`)
})
