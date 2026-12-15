import assert from 'node:assert/strict'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import test, { type TestContext } from 'node:test'
import Fastify from 'fastify'
import { claudeMaskedCredential } from '../src/environments/confined/egress/masking.js'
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

/** Un pod de session sur un faux pod d'environnement, qui note les lancements reçus. */
function ephemeral(routes: CredentialRoutes | null) {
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
    { project: {}, plan: { placeholders: [] }, cwd: '/w', agent: null, masked: MASKED } as unknown as EphemeralPodSpec,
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
