import assert from 'node:assert/strict'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import test, { type TestContext } from 'node:test'
import Fastify from 'fastify'
import { claudeMaskedCredential } from '../src/environments/confined/egress/masking.js'
import { CREDENTIAL_GATEWAY_PATH, CredentialRoutes } from '../src/environments/confined/egress/routes.js'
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
  const routes = new CredentialRoutes('http://placeholder')
  const server = await listenForAgents(app, '127.0.0.1', 0, routes)
  t.after(async () => {
    server.close()
    await app.close()
  })
  return { routes, origin: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}` }
}

/** L'URL d'une passerelle, vue depuis le port des agents du test. */
const local = (url: string, origin: string) => origin + new URL(url).pathname

test('pods : sans port des agents, aucune passerelle ne s’ouvre', () => {
  const routes = new CredentialRoutes('http://solera.solera.svc:7518')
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
  for (const routes of [new CredentialRoutes('http://solera.solera.svc:7518'), null]) {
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
