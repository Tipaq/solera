import assert from 'node:assert/strict'
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import Fastify from 'fastify'
import { eq } from 'drizzle-orm'
import { conversations, openDatabase, projects, runMigrations, users } from '@solera/db'
import {
  allowsBypass,
  autonomousConfig,
  permissionsForProfile,
  autonomousEnvironment,
  isBypassConfig,
  DEFAULT_CLAUDE_CONFIG,
  DEFAULT_CODEX_CONFIG,
  EMPTY_CONFIG_LAYER,
  DEFAULT_GROK_CONFIG,
  DEFAULT_OPENCODE_CONFIG,
  DEVCONTAINER_ENVIRONMENT,
  MACHINE_WORKSPACE_ENVIRONMENT,
  MACHINE_ENVIRONMENT,
  type AgentConfig,
  type ClaudeConfig,
  type CodexConfig,
  type GrokConfig,
  type OpencodeConfig,
  type ProjectEnvironmentsDto,
} from '@solera/protocol'
import { AcpClient } from '../src/agents/acp/client.js'
import { withControlSession } from '../src/agents/claude/control-session.js'
import { ClaudeRunner } from '../src/agents/claude/runner.js'
import { CliBinary } from '../src/agents/cli-binary.js'
import { CodexAppServerClient } from '../src/agents/codex/app-server-client.js'
import { OpencodeServer } from '../src/agents/opencode/server.js'
import type { RunnerContext } from '../src/agents/types.js'
import type { AttachmentStore } from '../src/attachments/store.js'
import type { CloneJobs } from '../src/clone-jobs.js'
import { dataPaths, type Config } from '../src/config.js'
import { resolveConversationConfig } from '../src/conversations/config-inheritance.js'
import { createConversation } from '../src/conversations/create.js'
import { hasNativeConfinement, nativeConfinement, type NativeConfinement } from '../src/environments/confined/native.js'
import type { Backend } from '../src/environments/confined/backend.js'
import { claudeMaskedCredential } from '../src/environments/confined/egress/masking.js'
import { ConfinedRunnerHosts } from '../src/runner-hosts/confined.js'
import { Environments, podUsersOf } from '../src/environments/environments.js'
import type { PodEnvironments } from '../src/environments/kubernetes/pods.js'
import { hostEnvironment } from '../src/environments/host.js'
import { spawnedProcess } from '../src/agents/claude/spawn.js'
import { EnvironmentUnavailableError } from '../src/environments/provider.js'
import { registerErrorHandler } from '../src/http/errors.js'
import { registerProjectRoutes } from '../src/http/routes/projects.js'
import type { SessionManager } from '../src/sessions/session-manager.js'
import { TerminalManager } from '../src/terminals/terminal-manager.js'
import { fixture as codexFixture } from './codex-support.js'
import { recordingEnvironment, workspaceScope } from './environment-support.js'
import { fixture as opencodeFixture } from './opencode-support.js'

const DEVCONTAINER = { toolchain: 'devcontainer', profile: 'open' } as const
const DEVCONTAINER_CONFINED = { toolchain: 'devcontainer', profile: 'workspace' } as const
const SRC = fileURLToPath(new URL('../src/', import.meta.url))

async function database(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'solera-environments-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { db, sqlite } = openDatabase(join(dir, 'test.sqlite'))
  runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
  t.after(() => sqlite.close())
  db.insert(users).values({ id: 'owner', username: 'owner', displayName: 'owner', passwordHash: '', createdAt: 1 }).run()
  db.insert(projects).values({ id: 'project', name: 'project', workspacePath: dir, ownerId: 'owner', visibility: 'private', createdAt: 1 }).run()
  return { dir, db }
}

async function sourceFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true })
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
    .map((entry) => join(entry.parentPath, entry.name))
}

/**
 * Ceux qui lancent un CLI d'agent ou un terminal : ils ne doivent le faire que par un
 * fournisseur. Les autres modules (git, services, mise à jour…) lancent des outils de
 * l'hôte pour le serveur, pas pour une session.
 */
const AGENT_LAUNCHERS = ['agents/', 'terminals/', 'actions/', 'claude-accounts/', 'codex-accounts/', 'grok-accounts/']

/** Les exceptions, chacune pour une raison qui n'est pas un lancement de session. */
const ALLOWED: Record<string, string> = {
  // L'installation d'un CLI par npm pose des fichiers sur l'hôte, où Solera les garde.
  'agents/cli-install.ts': 'npm',
  // `pgrep` regarde si un shell de l'hôte a un enfant, pour ne pas faucher un serveur de dev.
  'terminals/terminal-manager.ts': 'pgrep',
}

test("aucun CLI d'agent ni terminal ne se lance hors d'un fournisseur d'environnement", async () => {
  const offenders: string[] = []
  for (const file of await sourceFiles(SRC)) {
    const path = relative(SRC, file)
    const source = await readFile(file, 'utf8')
    // `launchOf` déplie les lanceurs Windows de l'hôte : seul l'hôte s'en sert.
    // npm et le CLI `devcontainer` du dev container tournent sur l'hôte, pour le serveur.
    // `cli/live-check.ts` est le test de nuit des CLI (#420) : il tourne sur le runner de CI, hors de toute session.
    const hostTools = ['agents/launch.ts', 'environments/host.ts', 'agents/cli-install.ts', 'environments/devcontainer/agents.ts', 'environments/devcontainer/tools.ts', 'cli/live-check.ts']
    if (/\blaunchOf\b/.test(source) && !hostTools.includes(path)) {
      offenders.push(`${path} : launchOf`)
    }
    // Une session Claude lancée par le SDK sans `spawnClaudeCodeProcess` partirait sur l'hôte.
    if (/\bquery\(\{/.test(source) && /from '@anthropic-ai\/claude-agent-sdk'/.test(source) && !source.includes('spawnClaudeCodeProcess')) {
      offenders.push(`${path} : query() sans spawnClaudeCodeProcess`)
    }
    if (!AGENT_LAUNCHERS.some((prefix) => path.startsWith(prefix)) || ALLOWED[path]) continue
    // Toute importation qui n'est pas seulement de types, sous toutes ses formes.
    for (const module of ['child_process', 'node-pty']) {
      const name = module === 'child_process' ? "(node:)?child_process" : 'node-pty'
      const imported = new RegExp(`^import (?!type )[^']*?from '${name}'`, 'm').test(source)
      const required = new RegExp(`(require|import)\\(\\s*'${name}'`).test(source)
      if (imported || required) offenders.push(`${path} : ${module}`)
    }
  }
  assert.deepEqual(offenders, [])
})

test('hôte : exec rend le code de sortie, spawn et pty lancent, les chemins ne bougent pas', async (t) => {
  const { dir } = await database(t)
  const result = await hostEnvironment.exec({ command: process.execPath, args: ['-e', 'process.stdout.write("hi"); process.exit(3)'], timeoutMs: 5000 })
  assert.deepEqual(result, { stdout: 'hi', stderr: '', code: 3 })
  await assert.rejects(hostEnvironment.exec({ command: join(dir, 'absent'), args: [], timeoutMs: 5000 }))

  const child = hostEnvironment.spawn({ command: process.execPath, args: ['-e', 'process.stdin.pipe(process.stdout)'], cwd: dir })
  const echoed = new Promise<string>((resolve) => child.stdout.once('data', (data: Buffer) => resolve(data.toString())))
  child.stdin.write('ping')
  assert.equal(await echoed, 'ping')
  child.kill()
  assert.equal((await child.exit).signal, 'SIGTERM')

  // Un CLI introuvable ne rejette pas et ne fait pas tomber le serveur : sa fin le dit.
  const absent = await hostEnvironment.spawn({ command: join(dir, 'absent'), args: [] }).exit
  assert.equal(absent.code, null)
  assert.match(String(absent.error), /ENOENT/)

  const pty = hostEnvironment.spawnPty({ command: process.execPath, args: ['-e', 'console.log("pty")'], cwd: dir, name: 'xterm', cols: 80, rows: 24 })
  assert.deepEqual(await pty.exit, { code: 0, signal: null })

  assert.equal(hostEnvironment.pathInside(dir), dir)
  assert.deepEqual(hostEnvironment.environment, MACHINE_ENVIRONMENT)
})

test("le SIGKILL que le SDK envoie après un SIGTERM resté sans effet tue le CLI", async () => {
  const child = hostEnvironment.spawn({
    command: process.execPath,
    args: ['-e', "process.on('SIGTERM', () => undefined); process.stdout.write('ready'); setInterval(() => undefined, 1000)"],
  })
  await new Promise((resolve) => child.stdout.once('data', resolve))
  const sdk = spawnedProcess(child)
  const exited = new Promise<unknown[]>((resolve) => sdk.once('exit', (...args) => resolve(args)))
  sdk.kill('SIGTERM')
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(sdk.exitCode, null)
  assert.equal(sdk.signalCode, null)
  sdk.kill('SIGKILL')
  assert.deepEqual(await exited, [null, 'SIGKILL'])
})

test("environnements : l'hôte, et l'hôte confiné là où la plateforme en a un ; un autre est refusé avec son code", async (t) => {
  const { db } = await database(t)
  const environments = new Environments(db)
  // `sealed` sur l'hôte : Linux et WSL seulement, pas encore macOS (#412).
  const sealedHere = process.platform === 'linux' ? [{ toolchain: 'machine', profile: 'sealed' }] : []
  assert.deepEqual(
    environments.choices('project'),
    hasNativeConfinement() ? [MACHINE_ENVIRONMENT, MACHINE_WORKSPACE_ENVIRONMENT, ...sealedHere] : [MACHINE_ENVIRONMENT],
  )
  assert.equal(environments.provider(MACHINE_ENVIRONMENT), hostEnvironment)
  assert.throws(() => environments.provider(DEVCONTAINER), (err: EnvironmentUnavailableError) =>
    err.code === 'devcontainer_missing' && err.statusCode === 409 && err.params?.environment === 'devcontainer.open')
  await assert.rejects(environments.assertAvailable('project', { toolchain: 'devcontainer', profile: 'workspace' }), EnvironmentUnavailableError)
  assert.deepEqual(environments.ofProject('project'), MACHINE_ENVIRONMENT)
  assert.deepEqual(environments.ofProject('disparu'), MACHINE_ENVIRONMENT)
})

test("prepare ne lit pas la sonde : une session confinée se prépare avant que assertNativeConfinement la joue", async (t) => {
  const { db, dir } = await database(t)
  // Un confinement natif qui démarre, sur une machine Linux hors cluster : bwrap.
  const environments = new Environments(db, null, async () => ({ backend: {} as Backend }), null, 'linux')
  await environments.prepare(MACHINE_WORKSPACE_ENVIRONMENT, 'project', { cwd: dir })
  // Sans sonde jouée, provider refuse plutôt que de lancer à l'aveugle ; après elle, il lance.
  assert.throws(() => environments.provider(MACHINE_WORKSPACE_ENVIRONMENT, workspaceScope(dir), 'project'), { code: 'confinement_failed' })
  await environments.assertNativeConfinement(MACHINE_WORKSPACE_ENVIRONMENT, 'project')
  assert.ok(environments.provider(MACHINE_WORKSPACE_ENVIRONMENT, workspaceScope(dir), 'project'))
})

test("le runner d'une session confinée sur la machine tourne dans un hôte à elle, sauf jeton masqué ou geste ponctuel (#732)", async (t) => {
  const { db, dir } = await database(t)
  const environments = new Environments(db, null, async () => ({ backend: {} as Backend }), null, 'linux')
  await environments.assertNativeConfinement(MACHINE_WORKSPACE_ENVIRONMENT, 'project')
  const runnerOf = (scope: ReturnType<typeof workspaceScope>, runner?: { conversationId: string; hostKey?: string }) =>
    environments.launch(MACHINE_WORKSPACE_ENVIRONMENT, scope, 'project', undefined, runner).provider.runnerHost
  // Sans hôtes de session confinée (`runners.host` faux, ou serveur sous tsx) : dans le serveur.
  assert.equal(runnerOf(workspaceScope(dir), { conversationId: 'conv-1' }), undefined)
  environments.useConfinedRunnerHosts(new ConfinedRunnerHosts(join(dir, 'logs')))
  assert.match(runnerOf(workspaceScope(dir), { conversationId: 'conv-1' }) ?? '', /^confined:conv-1:/u)
  assert.equal(runnerOf(workspaceScope(dir), { conversationId: 'conv-1', hostKey: 'confined:conv-1:k' }), 'confined:conv-1:k', 'une reprise garde la clé de son hôte')
  assert.match(runnerOf(workspaceScope(dir), { conversationId: 'conv-1', hostKey: 'machine' }) ?? '', /^confined:conv-1:/u)
  assert.equal(runnerOf(workspaceScope(dir)), undefined, 'un fork garde son CLI dans le serveur')
  const masked = { ...workspaceScope(dir), masked: [claudeMaskedCredential({ CLAUDE_CODE_OAUTH_TOKEN: 't' })!] }
  assert.equal(runnerOf(masked, { conversationId: 'conv-1' }), undefined, 'la passerelle du jeton ne survit pas au serveur')
})

test("dans le cluster, toute session a un pod : la machine est refusée, une session confinée a le sien (#312, #408)", async (t) => {
  const { db, dir } = await database(t)
  const made: unknown[][] = []
  const prepared: unknown[][] = []
  const threads = { id: 'threads', workspacePath: join(dir, 'threads') }
  const pods = {
    threads,
    available: () => true,
    prepare: async (...args: unknown[]) => void prepared.push(args),
    provider: (projectId: string) => ({ environment: DEVCONTAINER, projectId }),
    ephemeral: (...args: unknown[]) => {
      made.push(args)
      return { environment: DEVCONTAINER_CONFINED }
    },
  } as unknown as PodEnvironments
  const scope = { workspaces: [dir], writable: [], readable: [], homeLinks: [], env: {} }

  const environments = new Environments(db, null, () => { throw new Error('bwrap ne se sonde pas dans le cluster') }, pods)
  assert.deepEqual(environments.choices('project'), [DEVCONTAINER, DEVCONTAINER_CONFINED])
  for (const machine of [MACHINE_ENVIRONMENT, MACHINE_WORKSPACE_ENVIRONMENT]) {
    await assert.rejects(environments.assertAvailable('project', machine), (err: EnvironmentUnavailableError) => err.code === 'machine_in_cluster')
  }
  const agent = { kind: 'claude', binary: 'claude', version: '2.1.0' } as const
  environments.provider(DEVCONTAINER_CONFINED, scope, 'project', agent)
  assert.deepEqual(made.map(([project, , passed]) => [(project as { id: string }).id, passed]), [['project', agent]])

  // Un fil sans projet a le pod des fils, jamais celui de Solera.
  assert.deepEqual(environments.ofThread(), DEVCONTAINER)
  await environments.assertAvailable(null, DEVCONTAINER)
  await environments.prepare(DEVCONTAINER, null, { cwd: dir })
  assert.equal((prepared[0]![0] as { id: string }).id, 'threads')
  assert.equal((environments.provider(DEVCONTAINER, undefined, null) as unknown as { projectId: string }).projectId, 'threads')
  // Le pod des sessions hors projet est partagé : il ne confine pas, et ne le propose pas.
  assert.deepEqual(environments.choices(null), [DEVCONTAINER])
  await assert.rejects(environments.assertAvailable(null, DEVCONTAINER_CONFINED), (err: EnvironmentUnavailableError) => err.code === 'confined_without_project')
  assert.throws(() => environments.provider(DEVCONTAINER_CONFINED, scope, null), (err: EnvironmentUnavailableError) => err.code === 'confined_without_project')
  // Refusée dès la préparation : le pod partagé ne démarre pas pour elle (#729).
  const before = prepared.length
  await assert.rejects(environments.prepare(DEVCONTAINER_CONFINED, null, { cwd: dir }), (err: EnvironmentUnavailableError) => err.code === 'confined_without_project')
  assert.equal(prepared.length, before)

  // Sans image par défaut, une session hors projet le dit, sans renvoyer aux réglages d'un projet.
  const withoutImage = new Environments(db, null, nativeConfinement, { ...pods, threads, available: (project: { id: string }) => project.id !== 'threads' } as unknown as PodEnvironments)
  await assert.rejects(withoutImage.assertAvailable(null, DEVCONTAINER), (err: EnvironmentUnavailableError) => err.code === 'default_image_missing')
  await withoutImage.assertAvailable('project', DEVCONTAINER)
})

test('hors cluster, un fil sans projet reste sur la machine', async (t) => {
  const { db } = await database(t)
  assert.deepEqual(new Environments(db).ofThread(), MACHINE_ENVIRONMENT)
  assert.equal(new Environments(db).hasDevcontainer(null), false)
})

test('un terminal suit la chaîne d’outils de la session qui l’ouvre, jamais confiné (D11)', async (t) => {
  const { db } = await database(t)
  const session = (id: string, values: Partial<typeof conversations.$inferInsert>) =>
    db.insert(conversations).values({
      id, projectId: 'project', userId: 'owner', title: id, agent: 'claude', config: '{}', status: 'idle',
      toolchain: 'machine', profile: 'open', createdAt: 1, updatedAt: 1, ...values,
    }).run()
  session('dev', { toolchain: 'devcontainer' })
  session('confined', { profile: 'workspace' })
  // Sans bwrap : un terminal confiné échouerait, celui de l'utilisateur n'en a pas besoin.
  const noBwrap = () => ({ unavailable: { code: 'confinement_userns_blocked' } }) as NativeConfinement
  const environments = new Environments(db, null, noBwrap)
  assert.equal(await environments.userTerminal('project', null, '/tmp'), hostEnvironment)
  assert.deepEqual(environments.terminalEnvironment('project', 'confined'), MACHINE_ENVIRONMENT)
  assert.equal(await environments.userTerminal('project', 'confined', '/tmp'), hostEnvironment)
  assert.equal(environments.confinedPlace('project', 'confined'), true)
  assert.equal(environments.confinedPlace('project', null), false)
  // Le dev container de la session : ce serveur n'en a pas, son terminal refuse plutôt
  // que de s'ouvrir sur l'hôte à sa place.
  assert.deepEqual(environments.terminalEnvironment('project', 'dev'), DEVCONTAINER_ENVIRONMENT)
  await assert.rejects(environments.userTerminal('project', 'dev', '/tmp'), EnvironmentUnavailableError)
})

test("créer une session fige l'environnement du projet, et refuse celui qu'on ne sait pas lancer", async (t) => {
  const { db } = await database(t)
  const sessions = {
    resolveDefaults: async (config: AgentConfig) => config,
    environments: new Environments(db),
  } as unknown as SessionManager
  const input = {
    projectId: 'project', userId: 'owner', agent: 'claude' as const, config: DEFAULT_CLAUDE_CONFIG,
    worktreeId: null, cardId: null, origin: null,
  }
  const row = await createConversation(db, sessions, input)
  assert.deepEqual([row.toolchain, row.profile], ['machine', 'open'])
  // D3 : la conversation garde le moteur retenu, sa version et ses garanties.
  assert.deepEqual([row.engineId, row.engineVersion, row.engineGuarantees?.files], ['process', 1, 'host'])

  await assert.rejects(createConversation(db, sessions, { ...input, environment: DEVCONTAINER }), EnvironmentUnavailableError)
  assert.equal(db.select().from(conversations).all().length, 1, 'aucun fil condamné ne reste')
})

test("D15 : une tâche est confinée par défaut, une session déléguée tourne dans l'environnement du projet, jamais en bypass", async (t) => {
  const { db } = await database(t)
  const sessions = {
    resolveDefaults: async (config: AgentConfig) => config,
    environments: new Environments(db),
  } as unknown as SessionManager
  const input = {
    projectId: 'project', userId: 'owner', agent: 'claude' as const, config: DEFAULT_CLAUDE_CONFIG,
    worktreeId: null, cardId: null, origin: null,
  }
  const bypass = { ...DEFAULT_CLAUDE_CONFIG, permissionMode: 'bypassPermissions' as const }
  const permissionOf = (row: { config: string }) => (JSON.parse(row.config) as { permissionMode: string }).permissionMode

  // Une session déléguée (pilotage, start_session, relecture) : l'environnement du
  // projet, en auto mode, même quand on lui demandait le bypass.
  const delegated = await createConversation(db, sessions, { ...input, config: bypass, autonomous: { confined: null, launch: 'delegated' } })
  assert.deepEqual([delegated.toolchain, delegated.profile, permissionOf(delegated), delegated.autonomous], ['machine', 'open', 'auto', true])
  // Une tâche sortie du confinement garde son mode, sauf le bypass, qui devient l'auto mode.
  const freeTask = await createConversation(db, sessions, { ...input, autonomous: { confined: false, launch: 'task' } })
  assert.deepEqual([freeTask.profile, permissionOf(freeTask)], ['open', 'manual'])
  const freeBypass = await createConversation(db, sessions, { ...input, config: bypass, autonomous: { confined: false, launch: 'task' } })
  assert.equal(permissionOf(freeBypass), 'auto')
  // Le projet passé ensuite en bypass ne la remet pas en bypass : la garde vaut à chaque
  // recalcul, même quand l'auto mode hérité n'a pas été retenu sur la conversation.
  const layer = (claude: object) => JSON.stringify({ ...EMPTY_CONFIG_LAYER, claude })
  db.update(projects).set({ defaultConfig: layer({ permissionMode: 'auto' }) }).run()
  const inherits = await createConversation(db, sessions, { ...input, config: { ...DEFAULT_CLAUDE_CONFIG, permissionMode: 'auto' }, autonomous: { confined: null, launch: 'delegated' } })
  assert.equal(JSON.parse(inherits.configOverrides!).permissionMode, undefined, 'auto mode hérité, non retenu')
  const person = await createConversation(db, sessions, { ...input, config: { ...DEFAULT_CLAUDE_CONFIG, permissionMode: 'auto' } })
  db.update(projects).set({ defaultConfig: layer({ permissionMode: 'bypassPermissions' }) }).run()
  assert.equal((resolveConversationConfig(db, inherits) as ClaudeConfig).permissionMode, 'auto')
  // Une session ouverte par une personne suit son projet, sauf le bypass, réservé à `sealed` (#633).
  assert.equal((resolveConversationConfig(db, person) as ClaudeConfig).permissionMode, 'auto', 'pas de bypass hors de sealed')
  db.update(projects).set({ defaultConfig: null }).run()
  // Une session que l'utilisateur ouvre lui-même garde l'environnement du projet, et n'est pas autonome.
  const opened = await createConversation(db, sessions, input)
  assert.deepEqual([opened.profile, opened.autonomous], ['open', false])

  const before = db.select().from(conversations).all().length
  if ('backend' in (await nativeConfinement())) {
    const task = await createConversation(db, sessions, { ...input, config: bypass, autonomous: { confined: null, launch: 'task' } })
    assert.deepEqual([task.toolchain, task.profile, permissionOf(task)], ['machine', 'workspace', 'auto'])
    // opencode n'a ni auto mode ni compte isolé : confiné, il ne tourne pas seul.
    await assert.rejects(
      createConversation(db, sessions, { ...input, agent: 'opencode', config: DEFAULT_OPENCODE_CONFIG, autonomous: { confined: null, launch: 'task' } }),
      EnvironmentUnavailableError,
    )
  } else {
    // Une machine qui ne sait pas confiner refuse la tâche, et ne la lance pas libre.
    await assert.rejects(createConversation(db, sessions, { ...input, autonomous: { confined: null, launch: 'task' } }), EnvironmentUnavailableError)
  }
  assert.equal(db.select().from(conversations).all().length, before + ('backend' in (await nativeConfinement()) ? 1 : 0))

  // `false` rend l'environnement du projet tel quel : on confine, on ne déconfine pas.
  assert.deepEqual(autonomousEnvironment(DEVCONTAINER_CONFINED, false, 'task'), DEVCONTAINER_CONFINED)
  assert.deepEqual(autonomousEnvironment(DEVCONTAINER, null, 'task'), DEVCONTAINER_CONFINED)
  assert.deepEqual(autonomousEnvironment(DEVCONTAINER, null, 'delegated'), DEVCONTAINER)
  assert.deepEqual(autonomousEnvironment(DEVCONTAINER, true, 'delegated'), DEVCONTAINER_CONFINED)
  assert.deepEqual(autonomousEnvironment(DEVCONTAINER, false, 'task'), DEVCONTAINER)

  // Un fil libre n'a rien à confiner : refusé plutôt que lancé libre.
  await assert.rejects(
    createConversation(db, sessions, { ...input, projectId: null, autonomous: { confined: true, launch: 'task' } }),
    EnvironmentUnavailableError,
  )
})

test('D15 : les permissions d’une session autonome, par CLI', () => {
  // Confinée : auto mode pour Claude et Grok, `never` sans bac à sable pour Codex.
  assert.equal((autonomousConfig({ ...DEFAULT_CLAUDE_CONFIG, permissionMode: 'manual' }, true, 'task') as ClaudeConfig).permissionMode, 'auto')
  assert.equal((autonomousConfig({ ...DEFAULT_GROK_CONFIG, permissionMode: 'bypassPermissions' }, true, 'task') as GrokConfig).permissionMode, 'auto')
  const codex = autonomousConfig(DEFAULT_CODEX_CONFIG, true, 'task') as CodexConfig
  assert.deepEqual([codex.askForApproval, codex.sandbox], ['never', 'danger-full-access'])
  // Hors confinement : Codex garde son bac à sable s'il ne demande rien, jamais `never` à nu.
  const looseCodex = autonomousConfig({ ...DEFAULT_CODEX_CONFIG, askForApproval: 'never', sandbox: 'danger-full-access' }, false, 'task') as CodexConfig
  assert.deepEqual([looseCodex.askForApproval, looseCodex.sandbox], ['never', 'workspace-write'])
  assert.equal(isBypassConfig({ ...DEFAULT_CODEX_CONFIG, askForApproval: 'never', sandbox: 'danger-full-access' }), true)
  assert.equal(isBypassConfig({ ...DEFAULT_CLAUDE_CONFIG, permissionMode: 'auto' }), false)
  // opencode demande pour ce qu'il ne refuse pas.
  const opencode = autonomousConfig({ ...DEFAULT_OPENCODE_CONFIG, permissions: { edit: 'allow', bash: 'deny', webfetch: '' } }, false, 'delegated') as OpencodeConfig
  assert.deepEqual([opencode.permissions.edit, opencode.permissions.bash], ['ask', 'deny'])
  // Une tâche hors confinement garde le mode qu'on lui a choisi, une session déléguée passe en auto mode.
  assert.equal((autonomousConfig({ ...DEFAULT_GROK_CONFIG, permissionMode: 'default' }, false, 'task') as GrokConfig).permissionMode, 'default')
  assert.equal((autonomousConfig({ ...DEFAULT_GROK_CONFIG, permissionMode: 'default' }, false, 'delegated') as GrokConfig).permissionMode, 'auto')
})

test('projet : lire ses environnements, régler le sien, refuser ce qui ne se lance pas', async (t) => {
  const { db, dir } = await database(t)
  const app = Fastify()
  app.addHook('preHandler', async (request) => {
    request.user = db.select().from(users).where(eq(users.id, 'owner')).get()
  })
  registerErrorHandler(app)
  registerProjectRoutes(app, { db, config: { paths: dataPaths(dir) } as Config }, {} as AttachmentStore, {} as CloneJobs, { aliveCount: () => 0 } as unknown as TerminalManager)
  t.after(() => app.close())

  const read = await app.inject({ method: 'GET', url: '/api/projects/project/environments' })
  assert.equal(read.statusCode, 200, read.body)
  assert.deepEqual(read.json<ProjectEnvironmentsDto>(), {
    default: MACHINE_ENVIRONMENT,
    choices: new Environments(db).choices('project'),
    suggested: null,
    agentSecrets: [],
    sealedDomains: [],
    sealedPrepareCommand: null,
    // Hors d'un cluster, pas de pod : le réglage de sa mémoire se cache, et se refuse.
    podMemory: null,
  })
  const podMemory = await app.inject({ method: 'PATCH', url: '/api/projects/project', payload: { podMemoryLimit: 2 * 1024 ** 3 } })
  assert.equal(podMemory.statusCode, 409)
  assert.equal(podMemory.json<{ error: { code: string } }>().error.code, 'pod_memory_outside_cluster')

  // La liste des secrets (#403) : les variables du serveur sont celles de l'instance, un
  // propriétaire qui n'est pas admin ne la règle pas.
  const notAdmin = await app.inject({ method: 'PATCH', url: '/api/projects/project', payload: { agentSecrets: ['GH_TOKEN'] } })
  assert.equal(notAdmin.statusCode, 403)
  assert.equal(notAdmin.json<{ error: { code: string } }>().error.code, 'agent_secrets_admin_only')
  db.update(users).set({ isAdmin: true }).where(eq(users.id, 'owner')).run()
  // Gardée sans doublon et triée ; une variable réservée, ou un nom qui n'en est pas un, est refusé.
  const secrets = await app.inject({ method: 'PATCH', url: '/api/projects/project', payload: { agentSecrets: ['NPM_TOKEN', 'GH_TOKEN', 'NPM_TOKEN'] } })
  assert.equal(secrets.statusCode, 200, secrets.body)
  assert.deepEqual(db.select().from(projects).get()?.agentSecrets, ['GH_TOKEN', 'NPM_TOKEN'])
  for (const name of ['SSH_AUTH_SOCK', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_MESSAGING_TOKEN', 'SOLERA_SECRET', 'HOME', 'LD_PRELOAD']) {
    const reserved = await app.inject({ method: 'PATCH', url: '/api/projects/project', payload: { agentSecrets: [name] } })
    assert.equal(reserved.statusCode, 400, name)
    assert.equal(reserved.json<{ error: { code: string } }>().error.code, 'agent_secret_reserved')
  }
  const badName = await app.inject({ method: 'PATCH', url: '/api/projects/project', payload: { agentSecrets: ['1A=b'] } })
  assert.equal(badName.statusCode, 400)
  assert.deepEqual(db.select().from(projects).get()?.agentSecrets, ['GH_TOKEN', 'NPM_TOKEN'])
  db.update(users).set({ isAdmin: false }).where(eq(users.id, 'owner')).run()

  const host = await app.inject({ method: 'PATCH', url: '/api/projects/project', payload: { environment: MACHINE_ENVIRONMENT } })
  assert.equal(host.statusCode, 200, host.body)

  const refused = await app.inject({ method: 'PATCH', url: '/api/projects/project', payload: { environment: DEVCONTAINER } })
  assert.equal(refused.statusCode, 409)
  assert.equal(refused.json<{ error: { code: string } }>().error.code, 'devcontainer_missing')
  assert.equal(db.select().from(projects).get()?.toolchain, 'machine')
})

// Un faux `claude` : répond aux requêtes de contrôle, assez pour le SDK.
const fakeClaude = `
import { createInterface } from 'node:readline';
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.type === 'control_request') {
    process.stdout.write(JSON.stringify({
      type: 'control_response',
      response: { subtype: 'success', request_id: message.request_id,
        response: { commands: [{ name: 'probe', description: '', argumentHint: '' }], models: [], agents: [], mcpServers: [] } }
    }) + '\\n');
  }
}
`

async function claudeBinary(t: TestContext): Promise<{ cwd: string; binary: string }> {
  const cwd = await mkdtemp(join(tmpdir(), 'solera-environments-claude-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const binary = join(cwd, 'claude.mjs')
  await writeFile(binary, fakeClaude)
  return { cwd, binary }
}

test("Claude : la session et la sonde passent par le fournisseur, par spawnClaudeCodeProcess", async (t) => {
  const { cwd, binary } = await claudeBinary(t)
  const environment = recordingEnvironment()
  const ctx: RunnerContext = {
    conversationId: 'test', cwd, binary, environment, config: DEFAULT_CLAUDE_CONFIG, resumeSessionId: null,
    attachmentsRoot: cwd, prototypesDir: null,
    projectOverview: () => null, maskedInstructionRoots: () => [], memoryDir: () => null,
    resolveMcpServers: () => ({ servers: [], failures: [] }), skillRoots: () => [],
    emit: () => {}, setStatus: () => {}, setAgentSessionId: () => {},
    updateConfig: () => {}, openPermissionRequest: () => 'permission', closePermissionRequest: () => {},
  }
  const runner = new ClaudeRunner(ctx)
  t.after(() => runner.stop())
  await runner.start()
  const deadline = Date.now() + 5000
  while (environment.launched.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(environment.launched[0]?.via, 'spawn')
  assert.ok([environment.launched[0]!.command, ...environment.launched[0]!.args].includes(binary))

  const probe = recordingEnvironment()
  const commands = await withControlSession(
    { cli: { environment: probe, executable: async () => binary }, cwd, tag: 'test' },
    (session) => session.supportedCommands(),
  )
  assert.deepEqual(commands.map((command) => command.name), ['probe'])
  assert.equal(probe.launched.length, 1)
})

test("Claude mort au démarrage : la fin de son stderr dit pourquoi, dans le fil comme à la sonde", async (t) => {
  const { cwd } = await claudeBinary(t)
  const binary = join(cwd, 'dying.mjs')
  await writeFile(binary, "process.stderr.write('config illisible : ~/.claude.json\\n'); process.exit(1)\n")
  const errors: string[] = []
  const ctx: RunnerContext = {
    conversationId: 'test', cwd, binary, environment: hostEnvironment, config: DEFAULT_CLAUDE_CONFIG, resumeSessionId: null,
    attachmentsRoot: cwd, prototypesDir: null,
    projectOverview: () => null, maskedInstructionRoots: () => [], memoryDir: () => null,
    resolveMcpServers: () => ({ servers: [], failures: [] }), skillRoots: () => [],
    emit: (event) => { if (event.type === 'error') errors.push(event.message) },
    setStatus: () => {}, setAgentSessionId: () => {},
    updateConfig: () => {}, openPermissionRequest: () => 'permission', closePermissionRequest: () => {},
  }
  const runner = new ClaudeRunner(ctx)
  t.after(() => runner.stop())
  await runner.start()
  await runner.send('bonjour', [], [], []).catch(() => undefined)
  const deadline = Date.now() + 5000
  while (errors.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10))
  assert.match(errors.join('\n'), /config illisible/)

  await assert.rejects(
    withControlSession({ cli: { environment: hostEnvironment, executable: async () => binary }, cwd, tag: 'test' }, (session) => session.supportedCommands()),
    /config illisible/,
  )
})

test('Codex, ACP et OpenCode lancent leur CLI par le fournisseur', async (t) => {
  const codex = await codexFixture(t)
  const codexEnvironment = recordingEnvironment()
  const client = new CodexAppServerClient({ ...codex, environment: codexEnvironment })
  t.after(() => client.close())
  await client.initialize({ name: 'test', version: '1', title: null })
  assert.deepEqual(codexEnvironment.launched, [{ via: 'spawn', command: codex.binary, args: ['app-server'] }])

  const acpEnvironment = recordingEnvironment()
  const acp = new AcpClient({ label: 'grok', binary: codex.binary, environment: acpEnvironment, args: ['agent', 'stdio'], cwd: codex.cwd })
  acp.close()
  assert.deepEqual(acpEnvironment.launched, [{ via: 'spawn', command: codex.binary, args: ['agent', 'stdio'] }])

  const opencode = await opencodeFixture(t)
  const opencodeEnvironment = recordingEnvironment()
  const server = await OpencodeServer.start({ binary: opencode.binary, environment: opencodeEnvironment, cwd: opencode.cwd, config: {} })
  server.close()
  // La version est sondée dans l'environnement, avant d'y lancer le serveur.
  assert.deepEqual(opencodeEnvironment.launched.map(({ via, args }) => [via, args[0]]), [['exec', '--version'], ['spawn', 'serve']])
})

test("la détection d'un CLI se fait dans l'environnement", async (t) => {
  const { cwd } = await claudeBinary(t)
  const binary = join(cwd, 'probe-cli')
  await writeFile(binary, `#!${process.execPath}\nconsole.log('probe-cli 4.5.6')\n`)
  await chmod(binary, 0o755)
  const environment = recordingEnvironment()
  const cli = new CliBinary('codex', binary, true, join(cwd, 'managed'), environment)
  const status = await cli.status()
  assert.deepEqual(status, { found: true, path: binary, version: '4.5.6' })
  assert.deepEqual(environment.launched, [{ via: 'exec', command: binary, args: ['--version'] }])
})

test('un terminal se lance par le pty du fournisseur', async (t) => {
  const { dir } = await database(t)
  const terminals = new TerminalManager({
    paths: { ...dataPaths(join(dir, 'data')), agents: join(dir, 'agents') },
    limits: { ptyIdleTimeoutMin: 5 },
  } as unknown as Config)
  t.after(() => terminals.shutdown())
  const environment = recordingEnvironment()
  const terminal = terminals.open('project', dir, { environment, conversationId: 'session' }, { command: 'true', title: 'true', actionId: null })
  assert.equal(environment.launched.length, 1)
  assert.equal(environment.launched[0]!.via, 'pty')
  assert.equal(environment.launched[0]!.args.at(-1), 'true')
  // Retenue pour la relance : le shell repartira dans l'environnement de cette session.
  assert.equal(terminal.conversationId, 'session')
  assert.equal(terminal.runsAs, null)
  terminals.close(terminal.id)
})

async function waitFor(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

test('la commande d’un agent passe par des pipes, couleurs forcées, et Ctrl-C l’arrête (D11)', async (t) => {
  const { dir } = await database(t)
  const terminals = new TerminalManager({
    paths: { ...dataPaths(join(dir, 'data')), agents: join(dir, 'agents') },
    limits: { ptyIdleTimeoutMin: 5 },
  } as unknown as Config)
  t.after(() => terminals.shutdown())
  const environment = recordingEnvironment()
  let closed = false
  environment.close = async () => {
    closed = true
  }
  const script = 'printf "%s|%s\\n" "$FORCE_COLOR" "$CLICOLOR_FORCE"; echo erreur >&2; exec sleep 30'
  const terminal = terminals.open(
    'project',
    dir,
    { environment, conversationId: 'session', runsAs: 'agent', piped: true },
    { command: script, title: 'agent', actionId: 'a' },
  )
  assert.equal(environment.launched[0]!.via, 'spawn')
  assert.equal(terminal.runsAs, 'agent')
  const output: string[] = []
  const exited = new Promise<number>((resolve) => {
    const { replay } = terminals.attach('project', terminal.id, { onOutput: (data) => output.push(data), onExit: resolve })
    output.push(replay)
  })
  // Les fins de ligne que xterm attend, les variables qui rendent leurs couleurs aux
  // outils, et les erreurs sur le même écran.
  await waitFor(() => output.join('').includes('1|1\r\n') && output.join('').includes('erreur\r\n'))
  terminals.interrupt('project', terminal.id)
  assert.equal(await exited, 130)
  // Le bac à sable est celui de la session : le terminal ne le ferme pas.
  assert.equal(closed, false)
})

test('le pod d’un projet ne connaît que les utilisateurs de ses sessions dans le dev container (#398)', async (t) => {
  const { db } = await database(t)
  for (const id of ['alice', 'bob', 'carol', 'dave']) {
    db.insert(users).values({ id, username: id, displayName: id, passwordHash: '', createdAt: 1 }).run()
  }
  db.insert(projects).values({ id: 'other', name: 'other', workspacePath: '/tmp/other', ownerId: 'owner', visibility: 'private', createdAt: 1 }).run()
  const session = (id: string, userId: string, values: Partial<typeof conversations.$inferInsert> = {}) =>
    db.insert(conversations).values({
      id, projectId: 'project', userId, title: id, agent: 'claude', config: '{}', status: 'idle',
      toolchain: 'devcontainer', profile: 'open', createdAt: 1, updatedAt: 1, ...values,
    }).run()
  session('a1', 'alice')
  session('a2', 'alice')
  // Sur l'hôte, dans un pod confiné à elle, archivée ou dans un autre projet : pas dans ce pod.
  session('b1', 'bob', { toolchain: 'machine' })
  session('c1', 'carol', { profile: 'workspace' })
  session('d1', 'dave', { archivedAt: 2 })
  session('o1', 'owner', { projectId: 'other' })
  assert.deepEqual(podUsersOf(db, 'project'), ['alice'])
  // Le pod des fils : ceux des fils sans projet (#408).
  session('t1', 'bob', { projectId: null })
  assert.deepEqual(podUsersOf(db, 'threads'), ['bob'])
})

test('#633 : sauter les demandes exige sealed ; ailleurs, l’auto mode, et Codex garde srt pour bac à sable en workspace', () => {
  const claude = { ...DEFAULT_CLAUDE_CONFIG, permissionMode: 'bypassPermissions' as const }
  assert.equal((permissionsForProfile(claude, 'sealed') as ClaudeConfig).permissionMode, 'bypassPermissions')
  assert.equal((permissionsForProfile(claude, 'workspace') as ClaudeConfig).permissionMode, 'auto')
  assert.equal((permissionsForProfile(claude, 'open') as ClaudeConfig).permissionMode, 'auto')
  const grok = { ...DEFAULT_GROK_CONFIG, permissionMode: 'bypassPermissions' as const }
  assert.equal((permissionsForProfile(grok, 'open') as GrokConfig).permissionMode, 'auto')
  const codex = { ...DEFAULT_CODEX_CONFIG, askForApproval: 'never' as const, sandbox: 'danger-full-access' as const }
  assert.equal((permissionsForProfile(codex, 'workspace') as CodexConfig).sandbox, 'danger-full-access')
  assert.equal((permissionsForProfile(codex, 'open') as CodexConfig).sandbox, 'workspace-write')
  // Un mode qui demande reste tel quel.
  const manual = { ...DEFAULT_CLAUDE_CONFIG, permissionMode: 'manual' as const }
  assert.equal(permissionsForProfile(manual, 'open'), manual)
  assert.equal(allowsBypass('sealed'), true)
  assert.equal(allowsBypass('workspace'), false)
})

test("sealed dans un cluster sans les réglages du chart : le refus nomme ce qui manque (#753)", async (t) => {
  const { db, dir } = await database(t)
  const pods = { settings: { sealed: null, sealedMissing: ['SOLERA_ENVS_SEALED_PORTS (environments.sealedProxyPorts)', 'SOLERA_RUNNER_PORT'] } } as unknown as PodEnvironments
  const environments = new Environments(db, null, () => { throw new Error('bwrap ne se sonde pas dans le cluster') }, pods)
  const scope = { workspaces: [dir], writable: [], readable: [], homeLinks: [], env: {}, network: { agent: 'claude', mcp: { host: '127.0.0.1', port: 7518 } } }
  const network = environments as unknown as { sealedPodNetwork(scope: unknown): unknown }
  assert.throws(
    () => network.sealedPodNetwork(scope),
    (err: EnvironmentUnavailableError) =>
      err.code === 'sealed_settings_missing' &&
      err.params?.missing === 'SOLERA_ENVS_SEALED_PORTS (environments.sealedProxyPorts), SOLERA_RUNNER_PORT',
  )
})
