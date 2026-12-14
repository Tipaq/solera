import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import test, { type TestContext } from 'node:test'
import Fastify from 'fastify'
import { MCP_ENDPOINT_PATH } from '../src/agents/mcp-builtin.js'
import { listenForAgents } from '../src/http/agent-listener.js'

/** L'application principale, qui croit la boucle locale comme le chart croit le CIDR des pods. */
async function harness(t: TestContext) {
  const app = Fastify({ trustProxy: ['loopback'] })
  app.all(MCP_ENDPOINT_PATH, async (request) => ({ ip: request.ip, protocol: request.protocol }))
  app.post('/api/auth/login', async () => ({ ok: true }))
  await app.listen({ host: '127.0.0.1', port: 0 })
  const agents = await listenForAgents(app, '127.0.0.1', 0)
  t.after(async () => {
    agents.close()
    await app.close()
  })
  return {
    ui: `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`,
    agents: `http://127.0.0.1:${(agents.address() as AddressInfo).port}`,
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
