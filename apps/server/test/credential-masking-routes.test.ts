import assert from 'node:assert/strict'
import { createServer, request, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import test, { type TestContext } from 'node:test'
import Fastify from 'fastify'
import websocket from '@fastify/websocket'
import { claudeMaskedCredential, codexMaskedCredential, grokMaskedCredential, type MaskedCredential } from '../src/environments/confined/egress/masking.js'
import { CREDENTIAL_GATEWAY_PATH, CredentialRoutes } from '../src/environments/confined/egress/routes.js'
import { EphemeralContainer, type EphemeralLauncher, type EphemeralSpec, type StartedEphemeral } from '../src/environments/devcontainer/ephemeral.js'
import { EphemeralPod, type EphemeralPodSpec } from '../src/environments/kubernetes/confined.js'
import type { PodEnvironment } from '../src/environments/kubernetes/environment.js'
import type { Process } from '../src/environments/process.js'
import { EnvironmentUnavailableError, type SpawnRequest } from '../src/environments/provider.js'
import { listenForAgents } from '../src/http/agent-listener.js'

const REAL = 'sk-ant-oat01-le-vrai-jeton'
const MASKED = [claudeMaskedCredential({ CLAUDE_CODE_OAUTH_TOKEN: REAL })!]

/** Une API d'écho : rend le chemin et l'en-tête d'autorisation reçus. */
async function echoUpstream(t: TestContext) {
  const seen: Array<{ url: string; headers: IncomingHttpHeaders }> = []
  const server = createServer((incoming, outgoing) => {
    seen.push({ url: incoming.url ?? '', headers: incoming.headers })
    incoming.resume()
    incoming.on('end', () => outgoing.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}'))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  return { origin: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`, seen }
}

/** Le port des agents d'un serveur, ses passerelles comprises. */
async function agentPort(t: TestContext) {
  const app = Fastify()
  await app.ready()
  const routes = new CredentialRoutes('http://placeholder', 'agent port off')
  const server = await listenForAgents(app, '127.0.0.1', 0, [routes])
  t.after(async () => {
    server.close()
    await app.close()
  })
  return { routes, origin: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}` }
}

/** L'URL d'une passerelle, vue depuis le port des agents du test. */
const local = (url: string, origin: string) => origin + new URL(url).pathname

test('pods : sans port des agents, aucune passerelle ne s’ouvre', () => {
  const routes = new CredentialRoutes('http://solera.solera.svc:7518', 'agent port off')
  assert.throws(() => routes.open({ upstream: 'https://api.anthropic.com', credential: REAL, sentinelPrefix: 'sk-ant-oat01-' }), /agent port/)
})

test('pods : la passerelle du port des agents pose le jeton à la place de la sentinelle, et refuse tout le reste', async (t) => {
  const upstream = await echoUpstream(t)
  const { routes, origin } = await agentPort(t)
  const gateway = routes.open({ upstream: upstream.origin, credential: REAL, sentinelPrefix: 'sk-ant-oat01-' })
  assert.match(gateway.url, new RegExp(`^http://placeholder${CREDENTIAL_GATEWAY_PATH}/[\\w-]{32}$`))
  const base = local(gateway.url, origin)

  const ok = await fetch(`${base}/v1/messages?beta=true`, { method: 'POST', headers: { authorization: `Bearer ${gateway.sentinel}` }, body: '{}' })
  assert.equal(ok.status, 200)
  assert.equal(upstream.seen.at(-1)?.url, '/v1/messages?beta=true')
  assert.equal(upstream.seen.at(-1)?.headers.authorization, `Bearer ${REAL}`)

  // Un pod qui vise la passerelle sans sa sentinelle, ou avec une autre, n'obtient rien.
  const before = upstream.seen.length
  assert.equal((await fetch(`${base}/v1/messages`, { method: 'POST', body: '{}' })).status, 401)
  assert.equal((await fetch(`${base}/v1/messages`, { headers: { 'x-api-key': 'sk-ant-oat01-autre' } })).status, 401)
  assert.equal((await fetch(`${origin}${CREDENTIAL_GATEWAY_PATH}/inconnue/v1/messages`, { headers: { authorization: `Bearer ${gateway.sentinel}` } })).status, 404)
  assert.equal(upstream.seen.length, before)

  // Fermée, elle n'existe plus.
  gateway.close()
  assert.equal((await fetch(`${base}/v1/messages`, { headers: { authorization: `Bearer ${gateway.sentinel}` } })).status, 404)
})

test('pods : le `GET /` sans identifiant de Grok reçoit 404, et rien n’est relayé (sondé sur 1.0.62)', async (t) => {
  const upstream = await echoUpstream(t)
  const { routes, origin } = await agentPort(t)
  const gateway = routes.open({ ...grokMaskedCredential('xai-solera-sentinel-fixe'), upstream: upstream.origin, credential: 'xai-la-vraie-cle' })
  const base = local(gateway.url, origin)
  // Grok le vise à l'origine de son URL d'API : le port des agents, qui ne le sert pas.
  assert.equal((await fetch(`${origin}/`)).status, 404)
  // À la racine de la passerelle, sentinelle ou non : 404, comme sous srt.
  assert.equal((await fetch(`${base}/`)).status, 404)
  assert.equal((await fetch(`${base}/?x=1`, { headers: { authorization: `Bearer ${gateway.sentinel}` } })).status, 404)
  assert.equal(upstream.seen.length, 0)
})

/** Une demande de WebSocket, comme Codex l'envoie à son URL d'API : rend le statut reçu. */
function upgradeStatus(url: string, sentinel: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const sent = request(url, {
      headers: {
        authorization: `Bearer ${sentinel}`,
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
      },
    })
    sent.once('response', (answer) => {
      answer.resume()
      resolve(answer.statusCode ?? 0)
    })
    sent.once('upgrade', () => resolve(101))
    sent.once('error', reject)
    sent.end()
  })
}

test('pods : une sentinelle imposée, et un WebSocket refusé par 426 sans rien relayer', async (t) => {
  const upstream = await echoUpstream(t)
  const { routes, origin } = await agentPort(t)
  const gateway = routes.open({ upstream: upstream.origin, credential: REAL, sentinelPrefix: 'sk-proj-', sentinel: 'sk-proj-solera-sentinel-fixe' })
  assert.equal(gateway.sentinel, 'sk-proj-solera-sentinel-fixe')
  const base = local(gateway.url, origin)
  assert.equal(await upgradeStatus(`${base}/v1/responses`, gateway.sentinel), 426)
  assert.equal(upstream.seen.length, 0)
  const ok = await fetch(`${base}/v1/responses`, { method: 'POST', headers: { authorization: `Bearer ${gateway.sentinel}` }, body: '{}' })
  assert.equal(ok.status, 200)
  assert.equal(upstream.seen.at(-1)?.headers.authorization, `Bearer ${REAL}`)
})

/** Un pod de session sur un faux pod d'environnement, qui note les lancements reçus. */
function ephemeral(routes: CredentialRoutes | null, masked: MaskedCredential[] = MASKED) {
  const spawned: SpawnRequest[] = []
  const inner = {
    podName: 'solera-session-1',
    spawn: (request: SpawnRequest) => {
      spawned.push(request)
      return { exit: new Promise(() => undefined) } as unknown as Process
    },
  } as unknown as PodEnvironment
  const removed: string[] = []
  const pod = new EphemeralPod(
    { start: async () => inner, remove: async (name) => void removed.push(name) },
    { project: {}, plan: { placeholders: [] }, cwd: '/w', agent: null, masked } as unknown as EphemeralPodSpec,
    routes,
  )
  return { pod, spawned, removed }
}

const launch = (env: Record<string, string>): SpawnRequest => ({ command: 'claude', args: [], cwd: '/w', env })

test('pods : le pod de session ne reçoit que la sentinelle, la même à chaque lancement, et la passerelle meurt avec lui', async (t) => {
  const upstream = await echoUpstream(t)
  const { routes, origin } = await agentPort(t)
  // L'API visée est celle du test, pas celle d'Anthropic.
  const open = routes.open.bind(routes)
  routes.open = (options) => open({ ...options, upstream: upstream.origin })
  const { pod, spawned, removed } = ephemeral(routes)
  await pod.open()

  pod.spawn(launch({ CLAUDE_CODE_OAUTH_TOKEN: REAL, PATH: '/usr/bin' }))
  pod.spawn(launch({ CLAUDE_CODE_OAUTH_TOKEN: REAL }))
  const [first, second] = spawned.map((request) => request.env!)
  assert.match(first!.CLAUDE_CODE_OAUTH_TOKEN!, /^sk-ant-oat01-solera-sentinel-/)
  assert.ok(!JSON.stringify(spawned).includes(REAL))
  assert.equal(first!.PATH, '/usr/bin')
  assert.equal(second!.CLAUDE_CODE_OAUTH_TOKEN, first!.CLAUDE_CODE_OAUTH_TOKEN)
  assert.equal(second!.ANTHROPIC_BASE_URL, first!.ANTHROPIC_BASE_URL)

  const base = local(first!.ANTHROPIC_BASE_URL!, origin)
  const answer = await fetch(`${base}/v1/messages`, { method: 'POST', headers: { authorization: `Bearer ${first!.CLAUDE_CODE_OAUTH_TOKEN!}` }, body: '{}' })
  assert.equal(answer.status, 200)
  assert.equal(upstream.seen.at(-1)?.headers.authorization, `Bearer ${REAL}`)

  await pod.close()
  assert.deepEqual(removed, ['solera-session-1'])
  assert.equal((await fetch(`${base}/v1/messages`, { headers: { authorization: `Bearer ${first!.CLAUDE_CODE_OAUTH_TOKEN!}` } })).status, 404)
})

test('pods : Codex reçoit l’URL de sa passerelle en argument, et sa sentinelle à la place de la clé', async (t) => {
  const upstream = await echoUpstream(t)
  const { routes, origin } = await agentPort(t)
  const { pod, spawned } = ephemeral(routes, [{ ...codexMaskedCredential('sk-proj-solera-sentinel-fixe'), upstream: upstream.origin }])
  await pod.open()
  pod.spawn({ command: 'codex', args: ['app-server'], cwd: '/w', env: { SOLERA_CODEX_API_KEY: 'sk-proj-la-vraie-cle' } })
  const [request] = spawned
  assert.ok(!JSON.stringify(spawned).includes('sk-proj-la-vraie-cle'))
  assert.equal(request!.env!.SOLERA_CODEX_API_KEY, 'sk-proj-solera-sentinel-fixe')
  const url = request!.env!.SOLERA_CODEX_BASE_URL!
  assert.deepEqual(request!.args, ['app-server', '-c', `openai_base_url="${url}/v1"`])
  await fetch(`${local(url, origin)}/v1/responses`, { method: 'POST', headers: { authorization: 'Bearer sk-proj-solera-sentinel-fixe' }, body: '{}' })
  assert.equal(upstream.seen.at(-1)?.url, '/v1/responses')
  assert.equal(upstream.seen.at(-1)?.headers.authorization, 'Bearer sk-proj-la-vraie-cle')
  await pod.close()
})

test('pods : Grok reçoit l’URL de sa passerelle, avec /v1, et sa sentinelle à la place de la clé', async (t) => {
  const upstream = await echoUpstream(t)
  const { routes, origin } = await agentPort(t)
  const { pod, spawned } = ephemeral(routes, [{ ...grokMaskedCredential('xai-solera-sentinel-fixe'), upstream: upstream.origin }])
  await pod.open()
  pod.spawn({ command: 'grok', args: ['agent', 'stdio'], cwd: '/w', env: { SOLERA_GROK_API_KEY: 'xai-la-vraie-cle' } })
  const [request] = spawned
  assert.ok(!JSON.stringify(spawned).includes('xai-la-vraie-cle'))
  assert.equal(request!.env!.SOLERA_GROK_API_KEY, 'xai-solera-sentinel-fixe')
  assert.deepEqual(request!.args, ['agent', 'stdio'])
  const url = request!.env!.GROK_XAI_API_BASE_URL!
  assert.match(url, /\/v1$/u)
  await fetch(`${local(url, origin)}/responses`, { method: 'POST', headers: { authorization: 'Bearer xai-solera-sentinel-fixe' }, body: '{}' })
  assert.equal(upstream.seen.at(-1)?.url, '/v1/responses')
  assert.equal(upstream.seen.at(-1)?.headers.authorization, 'Bearer xai-la-vraie-cle')
  await pod.close()
})

test('pods : une passerelle qui ne s’ouvre pas refuse le lancement, jamais fait avec le jeton', async () => {
  // Port des agents éteint, puis serveur sans passerelles pour les pods.
  for (const routes of [new CredentialRoutes('http://solera.solera.svc:7518', 'agent port off'), null]) {
    const { pod, spawned } = ephemeral(routes)
    await pod.open()
    assert.throws(
      () => pod.spawn(launch({ CLAUDE_CODE_OAUTH_TOKEN: REAL })),
      (err: unknown) => err instanceof EnvironmentUnavailableError && err.code === 'credential_masking_failed',
    )
    assert.equal(spawned.length, 0)
    // Un lancement sans jeton (une commande de Solera) n'a rien à masquer.
    pod.spawn(launch({ PATH: '/usr/bin' }))
    assert.equal(spawned.length, 1)
  }
})

/** Le serveur principal d'un Solera, ses passerelles pour Docker servies devant son routeur. */
async function mainServer(t: TestContext) {
  const app = Fastify()
  app.get('/api/health', async () => ({ ok: true }))
  await app.listen({ host: '127.0.0.1', port: 0 })
  t.after(() => app.close())
  const origin = `http://127.0.0.1:${String((app.server.address() as AddressInfo).port)}`
  const routes = new CredentialRoutes(origin, 'not listening')
  return { app, routes, origin }
}

/** Un conteneur de session sur un faux conteneur, qui note ce qu'il lance. */
function container(routes: CredentialRoutes | null) {
  const spawned: string[][] = []
  const launcher: EphemeralLauncher = {
    // Remplacé par `ready` plus bas : rien ne passe par l'hôte du conteneur.
    provider: () => ({}) as unknown as ReturnType<EphemeralLauncher['provider']>,
    start: async () =>
      ({
        label: 'l',
        composeCopy: null,
        ports: null,
        container: {
          id: 'c1',
          user: 'node',
          loginShell: '/bin/sh',
          workspace: '/w',
          remoteWorkspaceFolder: '/w',
          solerasMounts: true,
          env: {},
          agents: new Map(),
          hostAddress: 'host.docker.internal',
        },
      }) satisfies StartedEphemeral,
    remove: async () => undefined,
    seal: async () => undefined,
  }
  const ephemeral = new EphemeralContainer(launcher, { projectId: 'p', plan: { placeholders: [] }, cwd: '/w', masked: MASKED } as unknown as EphemeralSpec, routes)
  // Rien n'est lancé : on lit ce que l'hôte du conteneur aurait reçu.
  ;(ephemeral as unknown as { ready(): unknown }).ready = () => ({
    spawn: (request: SpawnRequest) => {
      spawned.push(Object.entries(request.env ?? {}).map(([key, value]) => `${key}=${value ?? ''}`))
      return { exit: new Promise(() => undefined) } as unknown as Process
    },
    urlOfHost: (url: string) => url.replace('127.0.0.1', 'host.docker.internal'),
  })
  return { ephemeral, spawned }
}

test('docker : le serveur principal sert les passerelles devant son routeur, sans rien lui retirer', async (t) => {
  const upstream = await echoUpstream(t)
  const { app, routes, origin } = await mainServer(t)
  assert.throws(() => routes.open({ upstream: upstream.origin, credential: REAL, sentinelPrefix: 'sk-ant-oat01-' }), /not listening/)
  routes.serveOn(app.server)
  const gateway = routes.open({ upstream: upstream.origin, credential: REAL, sentinelPrefix: 'sk-ant-oat01-' })
  assert.ok(gateway.url.startsWith(`${origin}${CREDENTIAL_GATEWAY_PATH}/`))

  const ok = await fetch(`${gateway.url}/v1/messages`, { method: 'POST', headers: { 'x-api-key': gateway.sentinel, 'content-type': 'application/json' }, body: '{"a":1}' })
  assert.equal(ok.status, 200)
  assert.equal(upstream.seen.at(-1)?.headers['x-api-key'], REAL)
  assert.equal((await fetch(`${gateway.url}/v1/messages`, { method: 'POST', body: '{}' })).status, 401)
  // Le reste passe toujours par le routeur de l'application.
  assert.deepEqual(await (await fetch(`${origin}/api/health`)).json(), { ok: true })
})

test('docker : un WebSocket vers une passerelle reçoit 426, même quand le serveur sert les siens', async (t) => {
  const upstream = await echoUpstream(t)
  const app = Fastify()
  await app.register(websocket)
  app.get('/api/ws', { websocket: true }, (socket) => socket.close())
  await app.listen({ host: '127.0.0.1', port: 0 })
  t.after(() => app.close())
  const origin = `http://127.0.0.1:${String((app.server.address() as AddressInfo).port)}`
  const routes = new CredentialRoutes(origin, 'not listening')
  routes.serveOn(app.server)
  const gateway = routes.open({ upstream: upstream.origin, credential: REAL, sentinelPrefix: 'sk-proj-' })
  assert.equal(await upgradeStatus(`${gateway.url}/v1/responses`, gateway.sentinel), 426)
  assert.equal(upstream.seen.length, 0)
  // Les WebSockets du serveur passent toujours.
  assert.equal(await upgradeStatus(`${origin}/api/ws`, ''), 101)
})

test('docker : le conteneur de session ne reçoit que la sentinelle, et l’URL de sa passerelle vue du conteneur', async (t) => {
  const upstream = await echoUpstream(t)
  const { app, routes, origin } = await mainServer(t)
  routes.serveOn(app.server)
  const open = routes.open.bind(routes)
  routes.open = (options) => open({ ...options, upstream: upstream.origin })
  const { ephemeral, spawned } = container(routes)
  await ephemeral.open()

  ephemeral.spawn(launch({ CLAUDE_CODE_OAUTH_TOKEN: REAL, PATH: '/usr/bin' }))
  const env = Object.fromEntries(spawned[0]!.map((line) => line.split(/=(.*)/s).slice(0, 2) as [string, string]))
  assert.ok(!JSON.stringify(spawned).includes(REAL))
  assert.match(env.CLAUDE_CODE_OAUTH_TOKEN!, /^sk-ant-oat01-solera-sentinel-/)
  assert.ok(env.ANTHROPIC_BASE_URL!.startsWith(`${origin.replace('127.0.0.1', 'host.docker.internal')}${CREDENTIAL_GATEWAY_PATH}/`))

  const base = env.ANTHROPIC_BASE_URL!.replace('host.docker.internal', '127.0.0.1')
  const answer = await fetch(`${base}/v1/messages`, { method: 'POST', headers: { authorization: `Bearer ${env.CLAUDE_CODE_OAUTH_TOKEN!}` }, body: '{}' })
  assert.equal(answer.status, 200)
  assert.equal(upstream.seen.at(-1)?.headers.authorization, `Bearer ${REAL}`)

  await ephemeral.close()
  assert.equal((await fetch(`${base}/v1/messages`, { headers: { authorization: `Bearer ${env.CLAUDE_CODE_OAUTH_TOKEN!}` } })).status, 404)
})

test('docker : une passerelle que rien ne sert refuse le lancement, jamais fait avec le jeton', async () => {
  for (const routes of [new CredentialRoutes('http://127.0.0.1:7517', 'not listening'), null]) {
    const { ephemeral, spawned } = container(routes)
    await ephemeral.open()
    assert.throws(
      () => ephemeral.spawn(launch({ CLAUDE_CODE_OAUTH_TOKEN: REAL })),
      (err: unknown) => err instanceof EnvironmentUnavailableError && err.code === 'credential_masking_failed',
    )
    assert.equal(spawned.length, 0)
    ephemeral.spawn(launch({ PATH: '/usr/bin' }))
    assert.equal(spawned.length, 1)
  }
})
