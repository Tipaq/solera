import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import test, { type TestContext } from 'node:test'
import websocket from '@fastify/websocket'
import Fastify from 'fastify'
import { RUNNER_CONNECT_PATH } from '@solera/protocol'
import { MCP_ENDPOINT_PATH } from '../src/agents/mcp-builtin.js'
import { listenForAgents, listenForRunners } from '../src/http/agent-listener.js'

/** L'application principale, qui croit la boucle locale comme le chart croit le CIDR des pods. */
async function harness(t: TestContext) {
  const app = Fastify({ trustProxy: ['loopback'] })
  await app.register(websocket)
  // La route des hôtes de runner, comme `RunnerHosts.register` la pose.
  app.get(RUNNER_CONNECT_PATH, { websocket: true }, (socket, request) => {
    socket.send(JSON.stringify({ authorization: request.headers.authorization, forwarded: request.headers['x-forwarded-for'] ?? null }))
  })
  app.all(MCP_ENDPOINT_PATH, async (request) => ({ ip: request.ip, protocol: request.protocol }))
  app.post('/api/auth/login', async () => ({ ok: true }))
  await app.listen({ host: '127.0.0.1', port: 0 })
  const agents = await listenForAgents(app, '127.0.0.1', 0)
  const runners = await listenForRunners(app, '127.0.0.1', 0)
  t.after(async () => {
    agents.close()
    runners.close()
    await app.close()
  })
  return {
    ui: `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`,
    agents: `http://127.0.0.1:${(agents.address() as AddressInfo).port}`,
    runners: `http://127.0.0.1:${(runners.address() as AddressInfo).port}`,
  }
}

const forged = { 'x-forwarded-for': '198.51.100.7', 'x-forwarded-proto': 'https' }

test("port des agents : le MCP y répond, sans croire l'X-Forwarded-For qu'un pod écrirait", async (t) => {
  const { ui, agents } = await harness(t)
  const viaAgents = await fetch(`${agents}${MCP_ENDPOINT_PATH}`, { method: 'POST', headers: forged }).then((res) => res.json())
  assert.deepEqual(viaAgents, { ip: '127.0.0.1', protocol: 'http' })
  // Témoin : le port de l'interface, lui, croit le proxy de confiance.
  const viaUi = await fetch(`${ui}${MCP_ENDPOINT_PATH}`, { method: 'POST', headers: forged }).then((res) => res.json())
  assert.deepEqual(viaUi, { ip: '198.51.100.7', protocol: 'https' })
})

test('port des agents : rien d’autre que le MCP, la connexion comprise', async (t) => {
  const { agents } = await harness(t)
  const login = await fetch(`${agents}/api/auth/login`, { method: 'POST' })
  assert.equal(login.status, 404)
  assert.equal(((await login.json()) as { error: { code: string } }).error.code, 'not_found')
  assert.equal((await fetch(`${agents}${MCP_ENDPOINT_PATH}?x=1`, { method: 'POST' })).status, 200)
})

/** Le premier message d'un WebSocket, ou l'erreur qui l'a empêché. */
function firstMessage(url: string, headers: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers } as unknown as string[])
    socket.addEventListener('message', (event) => {
      resolve(String(event.data))
      socket.close()
    })
    socket.addEventListener('error', () => reject(new Error('websocket refused')))
  })
}

test('port des agents : la connexion des hôtes de runner y passe, sans les en-têtes de proxy (#637)', async (t) => {
  const { agents } = await harness(t)
  const ws = agents.replace(/^http/, 'ws')
  const received = JSON.parse(await firstMessage(`${ws}${RUNNER_CONNECT_PATH}`, { authorization: 'Bearer solera_runner_x', ...forged }))
  assert.deepEqual(received, { authorization: 'Bearer solera_runner_x', forwarded: null })
  // Aucun autre WebSocket.
  await assert.rejects(firstMessage(`${ws}/api/v1/terminals/1`, {}), /refused/)
})

test('port des hôtes : la seule connexion des hôtes de runner, ni MCP ni autre route (#416)', async (t) => {
  const { runners } = await harness(t)
  const ws = runners.replace(/^http/, 'ws')
  const received = JSON.parse(await firstMessage(`${ws}${RUNNER_CONNECT_PATH}`, { authorization: 'Bearer solera_runner_x', ...forged }))
  assert.deepEqual(received, { authorization: 'Bearer solera_runner_x', forwarded: null })
  await assert.rejects(firstMessage(`${ws}/api/v1/terminals/1`, {}), /refused/)
  // Un pod scellé joint ce port : le MCP n'y est pas.
  const mcp = await fetch(`${runners}${MCP_ENDPOINT_PATH}`, { method: 'POST' })
  assert.equal(mcp.status, 404)
  assert.equal((await fetch(`${runners}/api/auth/login`, { method: 'POST' })).status, 404)
})
