import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import websocket from '@fastify/websocket'
import Fastify from 'fastify'
import {
  RUNNER_CLOSE,
  RUNNER_CONNECT_PATH,
  RUNNER_PROTOCOL_VERSION,
  defaultConfigFor,
  type AgentConfig,
  type ConversationStatus,
  type SoleraEvent,
} from '@solera/protocol'
import { fileURLToPath } from 'node:url'
import { eq } from 'drizzle-orm'
import { conversations, openDatabase, runMigrations, runnerHostConversations, runnerHosts, users, type Db } from '@solera/db'
import type { AgentRunner, PermissionDecision, RunnerContext } from '../src/agents/types.js'
import { hostEnvironment } from '../src/environments/host.js'
import { HttpError } from '../src/http/errors.js'
import { RunnerHost, type RunnerFactory, type RunnerHostOptions } from '../src/runner-host/host.js'
import { MemorySpool } from '../src/runner-host/spool.js'
import { detachedLauncher, hostCommand, runnerHostRouting, type RunnerHostBoot } from '../src/runner-hosts/launcher.js'
import { RunnerHosts } from '../src/runner-hosts/registry.js'
import type { RemoteRunner } from '../src/runner-hosts/remote-runner.js'

/**
 * L'hôte de runner et le serveur, par une vraie connexion WebSocket (ADR 0006) : l'hôte
 * tourne dans le process du test, avec des runners factices, mais tout ce qu'ils
 * échangent passe par le protocole et sa validation.
 */

/** Un runner qui fait ce que le test lui dit, dans l'hôte. */
class FakeRunner implements AgentRunner {
  readonly conversationId: string
  appliedConfig: AgentConfig
  sent: string[] = []
  references: (string | null)[] = []

  constructor(readonly ctx: RunnerContext) {
    this.conversationId = ctx.conversationId
    this.appliedConfig = ctx.config
  }

  async start() {
    this.ctx.setStatus('idle')
    this.ctx.setAgentSessionId('native-1')
  }
  async send(text: string) {
    if (text === 'boom') throw new HttpError(409, 'fake_refusal', 'Refused {what}.', { what: 'it' })
    this.sent.push(text)
    this.references.push(this.ctx.sessionReferenceContext?.(text, this.appliedConfig) ?? null)
    this.ctx.setStatus('running')
    this.ctx.emit({ type: 'session.ended', reason: 'interrupted' }, { native: text })
  }
  async applyConfig(config: AgentConfig) {
    this.appliedConfig = config
    return this.ctx.skillRoots(config).length > 0
  }
  async reloadSkillLibrary() {}
  async suggestedTitle() {
    return 'Titre'
  }
  async interrupt() {}
  resolvePermission(requestId: string, decision: PermissionDecision) {
    this.ctx.closePermissionRequest(requestId, decision)
    return requestId === this.permission
  }
  answerQuestion() {
    return false
  }
  resolveElicitation() {
    return false
  }
  async steer() {
    return false
  }
  async compact() {
    return true
  }
  reviewPlan() {
    return false
  }
  async stopBackgroundTask() {
    return false
  }
  stopped = false
  async stop() {
    this.stopped = true
  }

  permission: string | null = null
  askPermission() {
    this.permission = this.ctx.openPermissionRequest('Bash', { command: 'ls' })
  }
}

/** Ce que le contexte du serveur a reçu. */
function serverContext(conversationId: string) {
  const seen = {
    events: [] as { event: SoleraEvent; raw: unknown }[],
    statuses: [] as ConversationStatus[],
    sessionIds: [] as string[],
    permissions: [] as { toolName: string; requestId: string | undefined }[],
    closed: [] as string[],
  }
  const config = defaultConfigFor('claude')
  const ctx: RunnerContext = {
    conversationId,
    cwd: '/work',
    config,
    binary: '/bin/claude',
    environment: hostEnvironment,
    attachmentsRoot: '/data/attachments',
    prototypesDir: null,
    resumeSessionId: null,
    resolveMcpServers: () => ({ servers: [], failures: [] }),
    projectOverview: () => 'aperçu',
    sessionReferenceContext: (text) => (text.includes('session:') ? 'contexte cité' : null),
    maskedInstructionRoots: () => [],
    memoryDir: () => null,
    skillRoots: (current) => (current.agent === 'claude' && current.model === 'opus' ? ['/skills'] : []),
    emit: (event, raw) => seen.events.push({ event, raw }),
    setStatus: (status) => seen.statuses.push(status),
    setAgentSessionId: (id) => seen.sessionIds.push(id),
    updateConfig: () => undefined,
    openPermissionRequest: (toolName, _input, requestId) => {
      seen.permissions.push({ toolName, requestId })
      return requestId ?? 'server-id'
    },
    closePermissionRequest: (requestId) => seen.closed.push(requestId),
  }
  return { ctx, seen }
}

/**
 * Une base migrée, avec les conversations que les tests confient à l'hôte. Fermée par
 * `close`, que l'appelant passe après ses hôtes : les hooks `after` tournent dans l'ordre
 * où on les pose, et un hôte qui se reconnecte pendant l'arrêt lit encore la base.
 */
async function database(): Promise<{ db: Db; dir: string; close(): Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'solera-runner-host-'))
  const { db, sqlite } = openDatabase(join(dir, 'test.sqlite'))
  runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
  const close = async () => {
    sqlite.close()
    await rm(dir, { recursive: true, force: true })
  }
  db.insert(users).values({ id: 'owner', username: 'owner', displayName: 'owner', passwordHash: '', createdAt: 1 }).run()
  for (const id of ['conv-1', 'conv-2', 'a', 'b']) {
    db.insert(conversations)
      .values({ id, projectId: null, userId: 'owner', title: 'Session', agent: 'claude', config: '{}', status: 'idle', createdAt: 1, updatedAt: 1 })
      .run()
  }
  return { db, dir, close }
}

async function harness(
  t: TestContext,
  options: {
    protocol?: number
    lostAfterMs?: number
    factory?: RunnerFactory
    db?: Db
    logRelay?: RunnerHostOptions['logRelay']
    /** Un serveur d'avant #668 : son `welcome` n'annonce aucune capacité. */
    noFeatures?: boolean
  } = {},
) {
  const app = Fastify()
  await app.register(websocket)
  const runners: FakeRunner[] = []
  const factory: RunnerFactory =
    options.factory ??
    ((_kind, ctx) => {
      const runner = new FakeRunner(ctx)
      runners.push(runner)
      return runner
    })
  const hostsStarted: RunnerHost[] = []
  const exits: string[] = []
  const logs: string[] = []
  let url = ''
  const base = options.db ? { db: options.db, close: async () => undefined } : await database()
  const db = base.db
  const flushes: (string | undefined)[] = []
  const relayed: { level: string; fields: Record<string, unknown>; text: string }[] = []
  const sent: { t: string }[] = []
  const hosts = new RunnerHosts({
    relayedLog: (level, fields, text) => void relayed.push({ level, fields, text }),
    db,
    journal: { flush: (conversationId) => void flushes.push(conversationId) },
    connectUrl: () => url,
    spoolDir: '/unused',
    orphanMs: 60_000,
    connectTimeoutMs: 2_000,
    lostAfterMs: options.lostAfterMs ?? 30_000,
    launch: (_key, boot: RunnerHostBoot) => {
      const host = new RunnerHost({
        url: boot.url,
        token: boot.token,
        version: 'test',
        environment: hostEnvironment,
        createRunner: factory,
        spool: new MemorySpool(),
        retry: { initialMs: 20, maxMs: 50 },
        onExit: (reason) => exits.push(reason),
        log: (line) => logs.push(line),
        logRelay: options.logRelay ?? { flushMs: 5 },
      })
      const internals = host as unknown as { send(message: { t: string }): boolean; receive(raw: string): Promise<void> }
      const send = internals.send.bind(host)
      internals.send = (message) => {
        sent.push(message)
        return send(message)
      }
      if (options.noFeatures) {
        const receive = internals.receive.bind(host)
        internals.receive = (raw) => {
          const { features: _features, ...message } = JSON.parse(raw) as { features?: unknown }
          return receive(JSON.stringify(message))
        }
      }
      if (options.protocol !== undefined) {
        // Un hôte d'une autre version : seul son `hello` change.
        const send = (host as unknown as { send(message: { t: string; protocol?: number }): void }).send.bind(host)
        ;(host as unknown as { send(message: { t: string; protocol?: number }): void }).send = (message) =>
          send(message.t === 'hello' ? { ...message, protocol: options.protocol } : message)
      }
      hostsStarted.push(host)
      host.connect()
      return undefined
    },
  })
  hosts.register(app)
  await app.listen({ port: 0, host: '127.0.0.1' })
  const address = app.server.address()
  if (!address || typeof address === 'string') throw new Error('no address')
  url = `ws://127.0.0.1:${address.port}${RUNNER_CONNECT_PATH}`
  t.after(async () => {
    hosts.close()
    for (const host of hostsStarted) await host.close()
    await app.close()
    await base.close()
  })
  return { app, hosts, runners, hostsStarted, exits, logs, url, db, flushes, relayed, sent }
}

async function until(predicate: () => boolean, what: string, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timeout: ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test('un runner lancé dans l’hôte écrit dans le contexte du serveur, dans l’ordre', async (t) => {
  const h = await harness(t)
  const { ctx, seen } = serverContext('conv-1')
  const runner = await h.hosts.createRunner('machine', ctx, false)
  await runner.start()
  assert.deepEqual(seen.statuses, ['idle'])
  assert.deepEqual(seen.sessionIds, ['native-1'])

  await runner.send('bonjour', [], [], [])
  await until(() => seen.events.length === 1, 'événement relayé')
  assert.deepEqual(seen.statuses, ['idle', 'running'])
  assert.deepEqual(seen.events[0], { event: { type: 'session.ended', reason: 'interrupted' }, raw: { native: 'bonjour' } })
  assert.deepEqual(h.runners[0]?.sent, ['bonjour'])
  assert.equal(await runner.suggestedTitle(), 'Titre')
})

test('les transcripts du serveur arrivent au runner de l’hôte, vus de son environnement', async (t) => {
  const h = await harness(t)
  const { ctx } = serverContext('conv-1')
  const runner = await h.hosts.createRunner('machine', { ...ctx, transcripts: { configDir: '/data/claude-home', searchById: true } }, false)
  await runner.start()
  // Et non le `~/.claude` du process de l'hôte : dans un conteneur, ce n'est pas celui de la session (#653).
  assert.deepEqual(h.runners[0]?.ctx.transcripts, { configDir: '/data/claude-home', searchById: true })
})

test('le contexte des sessions citées est calculé par le serveur et arrive avec le message', async (t) => {
  const h = await harness(t)
  const { ctx } = serverContext('conv-1')
  const runner = await h.hosts.createRunner('machine', ctx, false)
  await runner.start()
  await runner.send('voir session:abc', [], [], [])
  await runner.send('sans citation', [], [], [])
  assert.deepEqual(h.runners[0]?.references, ['contexte cité', null])
})

test('applyConfig envoie l’instantané de la nouvelle configuration et suit appliedConfig', async (t) => {
  const h = await harness(t)
  const { ctx } = serverContext('conv-1')
  const runner = (await h.hosts.createRunner('machine', ctx, false)) as RemoteRunner
  await runner.start()
  const opus = { ...ctx.config, model: 'opus' } as AgentConfig
  // Le runner factice répond par les racines de skills que le serveur a calculées.
  assert.equal(await runner.applyConfig(opus), true)
  await until(() => JSON.stringify(runner.appliedConfig) === JSON.stringify(opus), 'appliedConfig suivi')
})

test('une demande de permission garde l’identifiant choisi par l’hôte', async (t) => {
  const h = await harness(t)
  const { ctx, seen } = serverContext('conv-1')
  const runner = await h.hosts.createRunner('machine', ctx, false)
  await runner.start()
  h.runners[0]?.askPermission()
  await until(() => seen.permissions.length === 1, 'permission relayée')
  const requestId = seen.permissions[0]?.requestId
  assert.ok(requestId)
  assert.equal(requestId, h.runners[0]?.permission)
  assert.equal(await runner.resolvePermission(requestId, { decision: 'allowed', scope: 'once', decidedBy: null }), true)
  assert.equal(await runner.resolvePermission('autre', { decision: 'allowed', scope: 'once', decidedBy: null }), false)
  await until(() => seen.closed.length === 2, 'fermetures relayées')
})

test('une HttpError du runner revient avec son code et ses paramètres', async (t) => {
  const h = await harness(t)
  const { ctx } = serverContext('conv-1')
  const runner = await h.hosts.createRunner('machine', ctx, false)
  await runner.start()
  await assert.rejects(runner.send('boom', [], [], []), (err: unknown) => {
    assert.ok(err instanceof HttpError)
    assert.equal(err.code, 'fake_refusal')
    assert.equal(err.statusCode, 409)
    assert.deepEqual(err.params, { what: 'it' })
    return true
  })
})

test('un seul hôte pour plusieurs sessions de la machine', async (t) => {
  const h = await harness(t)
  const a = await h.hosts.createRunner('machine', serverContext('a').ctx, false)
  const b = await h.hosts.createRunner('machine', serverContext('b').ctx, false)
  await a.start()
  await b.start()
  assert.equal(h.hostsStarted.length, 1)
  assert.deepEqual(h.hostsStarted[0]?.conversations().sort(), ['a', 'b'])
  await a.stop()
  assert.equal(h.runners[0]?.stopped, true)
  assert.deepEqual(h.hostsStarted[0]?.conversations(), ['b'])
})

test('coupé du serveur, l’hôte garde ses événements et les renvoie une seule fois', async (t) => {
  const h = await harness(t)
  const { ctx, seen } = serverContext('conv-1')
  const runner = await h.hosts.createRunner('machine', ctx, false)
  await runner.start()
  const host = h.hostsStarted[0] as RunnerHost
  // Coupe la connexion côté serveur, puis fait écrire le runner pendant la coupure.
  for (const client of h.app.websocketServer.clients) client.terminate()
  await until(() => h.logs.some((line) => line.startsWith('connexion perdue')), 'coupure vue par l’hôte')
  h.runners[0]?.ctx.emit({ type: 'session.ended', reason: 'interrupted' }, { during: 'cut' })
  await until(() => host.connected, 'reconnexion')
  await until(() => seen.events.length === 1, 'événement renvoyé')
  // La connexion revenue sert aussi aux appels.
  await runner.send('après', [], [], [])
  await until(() => seen.events.length === 2, 'événement suivant')
  assert.deepEqual(
    seen.events.map((entry) => entry.raw),
    [{ during: 'cut' }, { native: 'après' }],
  )
})

test('un hôte d’une version trop ancienne est refusé et s’arrête', async (t) => {
  const h = await harness(t, { protocol: RUNNER_PROTOCOL_VERSION - 2 })
  await assert.rejects(h.hosts.createRunner('machine', serverContext('conv-1').ctx, false), /did not connect/)
  await until(() => h.exits.length === 1, 'arrêt de l’hôte')
  assert.match(h.exits[0] ?? '', /not supported/)
})

test('un jeton inconnu est refusé', async (t) => {
  const h = await harness(t)
  const socket = new WebSocket(h.url, { headers: { authorization: 'Bearer solera_runner_faux' } } as unknown as string[])
  const code = await new Promise<number>((resolve) => socket.addEventListener('close', (event) => resolve(event.code)))
  assert.equal(code, RUNNER_CLOSE.unauthorized)
})

test('un événement pour une conversation que l’hôte ne porte pas coupe sa connexion', async (t) => {
  const h = await harness(t)
  const { ctx, seen } = serverContext('conv-1')
  const runner = await h.hosts.createRunner('machine', ctx, false)
  await runner.start()
  const host = h.hostsStarted[0] as unknown as { send(message: unknown): void; connected: boolean }
  host.send({ t: 'event', seq: 99, conversationId: 'autre', event: { kind: 'status', status: 'running' } })
  await until(() => h.logs.some((line) => line.includes(`(${RUNNER_CLOSE.invalidMessage}`)), 'connexion coupée')
  assert.deepEqual(seen.statuses, ['idle'])
})

test('un message invalide coupe la connexion sans rien écrire', async (t) => {
  const h = await harness(t)
  const { ctx, seen } = serverContext('conv-1')
  const runner = await h.hosts.createRunner('machine', ctx, false)
  await runner.start()
  const host = h.hostsStarted[0] as unknown as { send(message: unknown): void; connected: boolean }
  host.send({ t: 'event', seq: 99, conversationId: 'conv-1', event: { kind: 'emit', event: { type: 'pas-un-type' } } })
  await until(() => h.logs.some((line) => line.includes(`(${RUNNER_CLOSE.invalidMessage}`)), 'connexion coupée')
  assert.equal(seen.events.length, 0)
})

test('un hôte qui ne revient pas emporte ses runners, et le suivant est relancé', async (t) => {
  const h = await harness(t, { lostAfterMs: 50 })
  const { ctx, seen } = serverContext('conv-1')
  const runner = await h.hosts.createRunner('machine', ctx, false)
  await runner.start()
  // L'hôte meurt sans rien dire : il ne se reconnecte pas.
  await (h.hostsStarted[0] as RunnerHost).close()
  await until(() => seen.statuses.includes('error'), 'session libérée')
  assert.equal(seen.events.at(-1)?.event.type, 'session.ended')
  await h.hosts.createRunner('machine', serverContext('conv-2').ctx, false)
  assert.equal(h.hostsStarted.length, 2)
})

test('le vrai process de l’hôte démarre détaché, lit son jeton sur stdin et se connecte', async (t) => {
  const { db, dir, close } = await database()
  const app = Fastify()
  await app.register(websocket)
  let url = ''
  let pid: number | undefined
  const launch = detachedLauncher(dir)
  const hosts = new RunnerHosts({
    db,
    journal: { flush: () => undefined },
    connectUrl: () => url,
    spoolDir: join(dir, 'spool'),
    orphanMs: 60_000,
    connectTimeoutMs: 20_000,
    launch: (key, boot) => (pid = launch(key, boot)),
  })
  hosts.register(app)
  await app.listen({ port: 0, host: '127.0.0.1' })
  const address = app.server.address()
  if (!address || typeof address === 'string') throw new Error('no address')
  url = `ws://127.0.0.1:${address.port}${RUNNER_CONNECT_PATH}`
  t.after(async () => {
    hosts.close()
    if (pid) process.kill(pid, 'SIGTERM')
    await app.close()
    await close()
  })

  // Un CLI introuvable : le vrai runner de Claude tourne dans l'hôte, et sa panne
  // arrive ici par le protocole, validée comme tout le reste.
  const { ctx, seen } = serverContext('conv-1')
  const runner = await hosts.createRunner('machine', { ...ctx, binary: join(dir, 'pas-de-cli'), cwd: dir }, false)
  assert.ok(pid)
  await runner.start()
  await runner.send('bonjour', [], [], [])
  await until(() => seen.statuses.includes('error'), 'panne du CLI relayée', 10_000)
  const failure = seen.events.find((entry) => entry.event.type === 'error')?.event
  assert.equal(failure?.type === 'error' && failure.code, 'runner_failed')
  assert.match(failure?.type === 'error' ? failure.message : '', /pas-de-cli/)
  const log = await readFile(join(dir, 'machine.log'), 'utf8')
  assert.match(log, /démarrage, serveur ws:/)
  assert.doesNotMatch(log, /solera_runner_/, 'le jeton ne doit pas finir dans le log')
})

test('le journal est vidé avant l’acquittement, et la séquence retenue en base', async (t) => {
  const h = await harness(t)
  const { ctx, seen } = serverContext('conv-1')
  const runner = await h.hosts.createRunner('machine', ctx, false)
  await runner.start()
  await runner.send('un', [], [], [])
  await until(() => seen.events.length === 1, 'événement')
  await until(() => h.flushes.includes('conv-1'), 'journal vidé')
  const row = h.db.select().from(runnerHosts).get()
  assert.ok(row && row.ackedSeq >= 4, `séquence retenue : ${row?.ackedSeq}`)
  assert.deepEqual(h.db.select().from(runnerHostConversations).all(), [{ conversationId: 'conv-1', hostKey: 'machine' }])
  await runner.stop()
  assert.deepEqual(h.db.select().from(runnerHostConversations).all(), [])
})

test('un hôte reconnu par sa séquence en base n’écrit pas deux fois ce qui était acquitté', async (t) => {
  const h = await harness(t)
  const { ctx, seen } = serverContext('conv-1')
  const runner = await h.hosts.createRunner('machine', ctx, false)
  await runner.start()
  await until(() => (h.db.select().from(runnerHosts).get()?.ackedSeq ?? 0) >= 2, 'acquitté')
  // L'hôte renvoie un événement déjà acquitté, comme après un acquittement perdu.
  const host = h.hostsStarted[0] as unknown as { send(message: unknown): void; connected: boolean }
  host.send({ t: 'event', seq: 1, conversationId: 'conv-1', event: { kind: 'status', status: 'running' } })
  await new Promise((resolve) => setTimeout(resolve, 80))
  assert.deepEqual(seen.statuses, ['idle'])
  assert.equal(host.connected, true)
})

test('un serveur redémarré reprend le runner que l’hôte a gardé, et reçoit une fois ce qu’il a écrit entre-temps', async (t) => {
  const { db, close } = await database()
  const runners: FakeRunner[] = []
  const hostsStarted: RunnerHost[] = []
  let url = ''
  const launch = (_key: string, boot: RunnerHostBoot) => {
    const host = new RunnerHost({
      url: boot.url,
      token: boot.token,
      version: 'test',
      environment: hostEnvironment,
      createRunner: (_kind, ctx) => {
        const runner = new FakeRunner(ctx)
        runners.push(runner)
        return runner
      },
      spool: new MemorySpool(),
      retry: { initialMs: 20, maxMs: 50 },
    })
    hostsStarted.push(host)
    host.connect()
    // Un pid vivant : le serveur suivant sait que l'hôte peut revenir.
    return process.pid
  }
  const serve = async (port: number) => {
    const app = Fastify()
    await app.register(websocket)
    const hosts = new RunnerHosts({ db, journal: { flush: () => undefined }, connectUrl: () => url, launch, spoolDir: '/unused', orphanMs: 60_000, connectTimeoutMs: 2_000 })
    hosts.register(app)
    await app.listen({ port, host: '127.0.0.1' })
    return { app, hosts }
  }
  t.after(async () => {
    for (const host of hostsStarted) await host.close()
    await close()
  })

  // Le premier serveur lance l'hôte et lui confie une conversation.
  const first = await serve(0)
  const address = first.app.server.address()
  if (!address || typeof address === 'string') throw new Error('no address')
  url = `ws://127.0.0.1:${address.port}${RUNNER_CONNECT_PATH}`
  const before = serverContext('conv-1')
  const runner = await first.hosts.createRunner('machine', before.ctx, false)
  await runner.start()

  // Il s'arrête sans arrêter le runner, qui continue d'écrire.
  first.hosts.close()
  await first.app.close()
  const host = hostsStarted[0] as RunnerHost
  await until(() => !host.connected, 'serveur parti')
  runners[0]?.ctx.emit({ type: 'session.ended', reason: 'interrupted' }, { during: 'restart' })

  // Le suivant, sur la même base et la même adresse, le reprend au retour de l'hôte.
  const second = await serve(address.port)
  t.after(async () => {
    second.hosts.close()
    await second.app.close()
  })
  const after = serverContext('conv-1')
  let reclaimed: AgentRunner | null = null
  second.hosts.reclaim = (conversationId, build) => {
    assert.equal(conversationId, 'conv-1')
    reclaimed = build(after.ctx, false)
    return true
  }
  // Une autre session démarre avant le retour de l'hôte : le serveur l'attend au lieu
  // d'en lancer un second, qui lui prendrait son jeton.
  const other = await second.hosts.createRunner('machine', serverContext('conv-2').ctx, false)
  await other.start()
  assert.equal(hostsStarted.length, 1, 'un seul hôte')
  await until(() => host.connected, 'hôte revenu', 3_000)
  await until(() => after.seen.events.length === 1, 'événement de la coupure')
  assert.deepEqual(after.seen.events[0]?.raw, { during: 'restart' })
  assert.deepEqual(before.seen.events, [], 'rien n’est arrivé au serveur arrêté')
  assert.ok(reclaimed)
  await (reclaimed as AgentRunner).send('repris', [], [], [])
  assert.deepEqual(runners[0]?.sent, ['repris'])
  assert.equal(runners.length, 2, 'le runner n’a pas été relancé, seul conv-2 s’est ajouté')
})

test('un hôte de conteneur, sans pid sur la machine, est attendu après un redémarrage s’il vit encore (#653)', async (t) => {
  const { db, close } = await database()
  const hostsStarted: RunnerHost[] = []
  let url = ''
  const launch = (_key: string, boot: RunnerHostBoot) => {
    const host = new RunnerHost({
      url: boot.url,
      token: boot.token,
      version: 'test',
      environment: hostEnvironment,
      createRunner: (_kind, ctx) => new FakeRunner(ctx),
      spool: new MemorySpool(),
      retry: { initialMs: 20, maxMs: 50 },
    })
    hostsStarted.push(host)
    host.connect()
    // Lancé dans un conteneur : son pid n'est pas sur cette machine.
    return undefined
  }
  const probed: string[] = []
  const serve = async (port: number) => {
    const app = Fastify()
    await app.register(websocket)
    const hosts = new RunnerHosts({
      db,
      journal: { flush: () => undefined },
      connectUrl: () => url,
      launch,
      alive: async (key) => {
        probed.push(key)
        return true
      },
      spoolDir: '/unused',
      orphanMs: 60_000,
      connectTimeoutMs: 2_000,
    })
    hosts.register(app)
    await app.listen({ port, host: '127.0.0.1' })
    return { app, hosts }
  }
  t.after(async () => {
    for (const host of hostsStarted) await host.close()
    await close()
  })

  const first = await serve(0)
  const address = first.app.server.address()
  if (!address || typeof address === 'string') throw new Error('no address')
  url = `ws://127.0.0.1:${address.port}${RUNNER_CONNECT_PATH}`
  await (await first.hosts.createRunner('container:c1', serverContext('conv-1').ctx, false)).start()
  assert.deepEqual(probed, [], 'rien à sonder au premier lancement')
  first.hosts.close()
  await first.app.close()
  const host = hostsStarted[0] as RunnerHost
  await until(() => !host.connected, 'serveur parti')

  const second = await serve(address.port)
  t.after(async () => {
    second.hosts.close()
    await second.app.close()
  })
  second.hosts.reclaim = (_conversationId, build) => {
    build(serverContext('conv-1').ctx, false)
    return true
  }
  // Deux demandes ensemble pendant la sonde : un seul hôte attendu, aucun relancé.
  const [a, b] = await Promise.all([
    second.hosts.createRunner('container:c1', serverContext('a').ctx, false),
    second.hosts.createRunner('container:c1', serverContext('b').ctx, false),
  ])
  await a.start()
  await b.start()
  assert.equal(hostsStarted.length, 1, 'l’hôte du conteneur est repris, pas remplacé')
  assert.ok(probed.includes('container:c1'))
})

test('un hôte retiré (son conteneur supprimé) emporte ses runners, sa ligne en base, et son jeton ne vaut plus', async (t) => {
  const h = await harness(t)
  const { ctx, seen } = serverContext('conv-1')
  await (await h.hosts.createRunner('container:eph', ctx, false)).start()
  const host = h.hostsStarted[0] as RunnerHost
  h.hosts.retire('container:eph')
  assert.equal(h.db.select().from(runnerHosts).where(eq(runnerHosts.key, 'container:eph')).get(), undefined)
  assert.deepEqual(h.db.select().from(runnerHostConversations).all(), [], 'plus rien à reprendre')
  assert.ok(seen.statuses.includes('error'), 'le runner est perdu tout de suite, sans attendre lostAfterMs')
  assert.deepEqual(h.hosts.snapshot(), [])
  // Revenu quand même, il est refusé : son jeton a disparu avec sa ligne.
  await until(() => h.exits.length > 0, 'hôte refusé')
  assert.equal(host.connected, false)
})

test('au retour, ce que le serveur ne réclame pas est arrêté par l’hôte', async (t) => {
  const h = await harness(t)
  const { ctx } = serverContext('conv-1')
  const runner = await h.hosts.createRunner('machine', ctx, false)
  await runner.start()
  // La base oublie la conversation, comme après un délai de grâce dépassé.
  h.hosts.forgetAssignment('conv-1')
  ;(h.hosts as unknown as { remotes: Map<string, unknown> }).remotes.clear()
  ;(h.hosts as unknown as { hosts: Map<string, { conversations: Set<string> }> }).hosts.get('machine')?.conversations.clear()
  for (const client of h.app.websocketServer.clients) client.terminate()
  // Un événement reste au spool pour cette conversation : il sera renvoyé après le
  // `welcome`, et ne doit pas faire couper l'hôte en boucle.
  h.runners[0]?.ctx.emit({ type: 'session.ended', reason: 'interrupted' })
  await until(() => h.runners[0]?.stopped === true, 'runner arrêté', 3_000)
  assert.deepEqual(h.hostsStarted[0]?.conversations(), [])
  const spool = (h.hostsStarted[0] as unknown as { options: { spool: MemorySpool } }).options.spool
  await until(() => spool.size === 0, 'tout acquitté')
  assert.equal(h.logs.filter((line) => line.startsWith('connexion perdue')).length, 1, 'une seule coupure')
})

test('un identifiant de demande déjà pris est écarté seul, sans bloquer les suivants', async (t) => {
  const h = await harness(t)
  const { ctx, seen } = serverContext('conv-1')
  const taken = new Set<string>()
  ctx.openPermissionRequest = (toolName, _input, requestId) => {
    if (requestId && taken.has(requestId)) throw new Error('UNIQUE constraint failed: permission_requests.id')
    if (requestId) taken.add(requestId)
    seen.permissions.push({ toolName, requestId })
    return requestId ?? 'server-id'
  }
  const runner = await h.hosts.createRunner('machine', ctx, false)
  await runner.start()
  const host = h.hostsStarted[0] as unknown as { send(message: unknown): void }
  const opened = { kind: 'permission.opened', requestId: 'même', toolName: 'Bash', input: {} }
  host.send({ t: 'event', seq: 1000, conversationId: 'conv-1', event: opened })
  host.send({ t: 'event', seq: 1001, conversationId: 'conv-1', event: opened })
  host.send({ t: 'event', seq: 1002, conversationId: 'conv-1', event: { kind: 'status', status: 'running' } })
  await until(() => seen.statuses.includes('running'), 'événement suivant appliqué')
  assert.equal(seen.permissions.length, 1)
  assert.ok(h.logs.every((line) => !line.includes(`(${RUNNER_CLOSE.invalidMessage}`)) && h.logs.every((line) => !line.includes('(1011')))
})

test('orphelin et inactif, l’hôte s’arrête seul ; un tour en cours le garde', async (t) => {
  const h = await harness(t)
  const { ctx } = serverContext('conv-1')
  const runner = await h.hosts.createRunner('machine', ctx, false)
  await runner.start()
  const host = h.hostsStarted[0] as RunnerHost
  let clock = 0
  ;(host as unknown as { options: { now: () => number; orphanMs: number } }).options.now = () => clock
  ;(host as unknown as { options: { orphanMs: number } }).options.orphanMs = 1_000

  // Connecté, il n'est jamais orphelin.
  clock = 10_000
  host.checkOrphan()
  assert.equal(h.exits.length, 0)

  // Le serveur s'en va pendant un tour.
  h.runners[0]?.ctx.setStatus('running')
  h.hosts.close()
  await h.app.close()
  await until(() => !host.connected, 'serveur parti')
  clock += 5_000
  host.checkOrphan()
  assert.equal(h.exits.length, 0, 'un tour en cours le garde')

  // Le tour fini, il ne reste rien à faire.
  h.runners[0]?.ctx.setStatus('idle')
  host.checkOrphan()
  await until(() => h.exits.length === 1, 'arrêt')
  assert.match(h.exits[0] ?? '', /orphelin/)
  assert.equal(h.runners[0]?.stopped, true)
})

test('un travail de fond garde aussi l’hôte orphelin', async (t) => {
  const h = await harness(t)
  const { ctx } = serverContext('conv-1')
  const runner = await h.hosts.createRunner('machine', ctx, false)
  await runner.start()
  const host = h.hostsStarted[0] as RunnerHost
  h.runners[0]?.ctx.emit({ type: 'background.updated', tasks: [{ id: 't', description: 'vite', kind: 'shell', status: 'running', startedAt: 1 }] } as SoleraEvent)
  assert.equal(host.busy(), true)
  h.runners[0]?.ctx.emit({ type: 'background.updated', tasks: [] })
  assert.equal(host.busy(), false)
})

test('sous une unité systemd utilisateur, l’hôte prend son propre scope ; ailleurs, node directement', () => {
  const base = { key: 'machine', node: '/usr/bin/node', args: ['main.js'], now: 7 }
  const unit = '0::/user.slice/user-1000.slice/user@1000.service/app.slice/solera.service\n'
  assert.deepEqual(hostCommand({ ...base, cgroup: unit, invocationId: 'abc' }), {
    command: 'systemd-run',
    args: ['--user', '--scope', '--collect', '--quiet', '--unit=solera-runner-host-machine-7', '--', '/usr/bin/node', 'main.js'],
  })
  // Un terminal de la session utilisateur, un conteneur, macOS : rien à faire.
  assert.deepEqual(hostCommand({ ...base, cgroup: unit, invocationId: undefined }), { command: '/usr/bin/node', args: ['main.js'] })
  assert.deepEqual(hostCommand({ ...base, cgroup: '0::/\n', invocationId: 'abc' }), { command: '/usr/bin/node', args: ['main.js'] })
  assert.deepEqual(hostCommand({ ...base, cgroup: '', invocationId: undefined }), { command: '/usr/bin/node', args: ['main.js'] })
})

test('les lignes de l’hôte et la stderr de ses CLI arrivent dans le journal du serveur, avec leurs champs', async (t) => {
  const h = await harness(t)
  const runner = await h.hosts.createRunner('machine', serverContext('conv-1').ctx, false)
  await runner.start()
  const host = h.hostsStarted[0] as RunnerHost
  host.log('bonjour du poste')
  host.relayStderr('[opencode conv-1] Error: plus de jetons\nsuite de la trace\n')
  host.relayStderr('[opencode autre] une conversation qu’il ne porte pas\n')
  host.relayStderr('[codex] warning: lent\n')
  await until(() => h.relayed.length === 5, 'lignes relayées')
  const fields = { runnerHost: 'machine', runnerHostVersion: 'test' }
  assert.deepEqual(
    h.relayed.map(({ level, fields: { hostTime: _at, ...rest }, text }) => ({ level, rest, text })),
    [
      { level: 'info', rest: { ...fields, source: 'host' }, text: 'bonjour du poste' },
      { level: 'error', rest: { ...fields, source: 'opencode', conversationId: 'conv-1' }, text: 'Error: plus de jetons' },
      { level: 'info', rest: { ...fields, source: 'opencode', conversationId: 'conv-1' }, text: 'suite de la trace' },
      { level: 'info', rest: { ...fields, source: 'opencode' }, text: 'une conversation qu’il ne porte pas' },
      { level: 'warn', rest: { ...fields, source: 'codex' }, text: 'warning: lent' },
    ],
  )
})

test('un serveur qui n’annonce pas les logs ne les reçoit pas, et l’hôte reste connecté', async (t) => {
  const h = await harness(t, { noFeatures: true })
  const runner = await h.hosts.createRunner('machine', serverContext('conv-1').ctx, false)
  await runner.start()
  const host = h.hostsStarted[0] as RunnerHost
  host.log('pour personne')
  host.relayStderr('[codex] rien\n')
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(h.sent.filter((message) => message.t === 'log').length, 0)
  assert.equal(host.connected, true)
  assert.equal(await runner.suggestedTitle(), 'Titre')
})

test('coupé du serveur, l’hôte garde un nombre borné de lignes et compte celles qu’il a jetées', async (t) => {
  const h = await harness(t, { logRelay: { flushMs: 5, capacity: 3 } })
  const runner = await h.hosts.createRunner('machine', serverContext('conv-1').ctx, false)
  await runner.start()
  const host = h.hostsStarted[0] as RunnerHost
  for (const client of h.app.websocketServer.clients) client.terminate()
  await until(() => !host.connected, 'coupure vue par l’hôte')
  for (let i = 1; i <= 5; i++) host.relayStderr(`[codex] ligne ${i}\n`)
  await until(() => host.connected, 'reconnexion')
  await until(() => h.relayed.some((entry) => entry.fields.droppedByHost !== undefined), 'pertes signalées')
  const texts = h.relayed.map((entry) => entry.text)
  // « connexion perdue » est jetée la première, puis les deux plus anciennes lignes.
  assert.deepEqual(texts.filter((text) => text.startsWith('ligne')), ['ligne 3', 'ligne 4', 'ligne 5'])
  const warning = h.relayed.find((entry) => entry.fields.droppedByHost !== undefined)
  assert.equal(warning?.level, 'warn')
  assert.equal(warning?.fields.droppedByHost, 3)
})

test("le partage des hôtes par clé : la machine est lancée et joint le port principal, un pod se lance seul et joint le port des agents (#652)", () => {
  const launched: string[] = []
  const routing = runnerHostRouting({
    machineUrl: 'ws://127.0.0.1:7517/api/v1/runners/connect',
    launchMachine: (key) => (launched.push(key), 42),
    podUrl: 'http://solera.solera.svc:7518',
  })
  const boot = { url: '', token: 't', spoolDir: '/s', orphanMs: 1 }
  assert.equal(routing.connectUrl('machine'), 'ws://127.0.0.1:7517/api/v1/runners/connect')
  assert.equal(routing.connectUrl('pod:solera-env-x'), 'ws://solera.solera.svc:7518/api/v1/runners/connect')
  assert.equal(routing.external('pod:solera-env-x'), true)
  assert.equal(routing.external('machine'), false)
  assert.equal(routing.launch('machine', boot), 42)
  assert.throws(() => routing.launch('pod:solera-env-x', boot), /launched by its pod/)
  assert.deepEqual(launched, ['machine'])
  // Hors d'un cluster, pas de pod : tout est la machine.
  const outside = runnerHostRouting({ machineUrl: 'ws://m', launchMachine: () => undefined, podUrl: null })
  assert.equal(outside.external('pod:x'), false)
})

test("le partage des hôtes passe les clés d'un dev container Docker à son lanceur, qui seul sait s'il vit (#653)", async () => {
  const launched: string[] = []
  const routing = runnerHostRouting({
    machineUrl: 'ws://m',
    launchMachine: (key) => (launched.push(`machine ${key}`), undefined),
    podUrl: null,
    containers: {
      handles: (key) => key.startsWith('container:'),
      connectUrl: (key) => `ws://host.docker.internal/${key}`,
      launch: (key) => (launched.push(`docker ${key}`), undefined),
      alive: async (key) => key === 'container:alive',
    },
  })
  const boot = { url: '', token: 't', spoolDir: '/s', orphanMs: 1 }
  assert.equal(routing.connectUrl('container:abc'), 'ws://host.docker.internal/container:abc')
  assert.equal(routing.connectUrl('machine'), 'ws://m')
  routing.launch('container:abc', boot)
  routing.launch('machine', boot)
  assert.deepEqual(launched, ['docker container:abc', 'machine machine'])
  assert.equal(await routing.alive('container:alive'), true)
  assert.equal(await routing.alive('machine'), false)
  assert.equal(routing.external('container:abc'), false)
})
