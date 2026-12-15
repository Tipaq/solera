import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { createServer, request, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { isSealedDomain } from '@solera/protocol'
import { CLI_HOSTS, endpointOf, MCP_PATH, sealedPolicy } from '../src/environments/confined/sealed/policy.js'
import { sealedCa, startSealedProxy, type SealedCa } from '../src/environments/confined/sealed/proxy.js'

test('sealedPolicy: la liste du hello tient le CLI, le MCP et les domaines valides du projet, sans télémétrie', () => {
  const policy = sealedPolicy({
    agent: 'codex',
    mcp: { host: '127.0.0.1', port: 7517 },
    local: [{ host: '::1', port: 9000 }],
    projectDomains: ['pypi.org', '*.example.com', '*', '*.com', '10.0.0.1', 'evil.com/path'],
  })
  assert.deepEqual(policy.allowedDomains, ['api.openai.com', 'chatgpt.com', 'pypi.org', '*.example.com', '127.0.0.1:7517', '[::1]:9000'])
  assert.ok(!policy.allowedDomains.includes('ab.chatgpt.com'))
})

test('sealedPolicy: vers le MCP, seul le chemin exact passe', () => {
  const policy = sealedPolicy({ agent: 'claude', mcp: { host: '127.0.0.1', port: 7517 } })
  const to = (path: string, host = '127.0.0.1', port = 7517) => policy.decide({ method: 'GET', host, port, path }).action
  assert.equal(to(MCP_PATH), 'allow')
  assert.equal(to('/api/v1/health'), 'deny')
  assert.equal(to('/api/v1/mcp/../projects'), 'deny')
  assert.equal(to('/api/v1/mcp/%2e%2e/projects'), 'deny')
  assert.equal(to('/api/v1/mcpx'), 'deny')
  // Les passerelles de jetons du port des agents (D12), sans échappée.
  assert.equal(to('/api/v1/credential-gateway/abc_DEF-1/v1/messages'), 'allow')
  assert.equal(to('/api/v1/credential-gateway/abc/../../projects'), 'deny')
  assert.equal(to('/api/v1/credential-gateway/abc/%2e%2e/projects'), 'deny')
  assert.equal(to('/api/v1/credential-gateway/'), 'deny')
  assert.equal(to('/v1/messages', CLI_HOSTS.claude[0], 443), 'allow')
  // Un point d'entrée local donné au départ (la passerelle de jetons) : tous chemins,
  // mais par son seul littéral. Un nom résolu vers la boucle locale n'y mène pas.
  const withGateway = sealedPolicy({ agent: 'claude', mcp: { host: '127.0.0.1', port: 7517 }, local: [{ host: '127.0.0.1', port: 9000 }] })
  const via = (host: string, port: number, path = '/v1/messages') => withGateway.decide({ method: 'POST', host, port, path }).action
  assert.equal(via('127.0.0.1', 9000), 'allow')
  assert.equal(via('rebind.example.com', 9000), 'deny')
  assert.equal(via('rebind.example.com', 7517, MCP_PATH), 'deny')
  assert.equal(via('pypi.org', 443, '/simple/'), 'allow')
})

test('isSealedDomain, endpointOf', () => {
  assert.ok(isSealedDomain('registry.npmjs.org'))
  assert.ok(isSealedDomain('*.githubusercontent.com'))
  assert.ok(isSealedDomain('example.com:8443'))
  for (const bad of ['*', '*.com', 'localhost', '127.0.0.1', 'a.b/c', 'example.com:0', 'example.com:70000', 'https://x.org']) {
    assert.ok(!isSealedDomain(bad), bad)
  }
  assert.deepEqual(endpointOf('http://127.0.0.1:7517/api/v1/mcp'), { host: '127.0.0.1', port: 7517 })
  assert.deepEqual(endpointOf('https://api.x.ai/v1'), { host: 'api.x.ai', port: 443 })
})

let dataDir: string
let ca: SealedCa
let target: Server
let targetPort: number
let other: Server
let otherPort: number

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'sealed-proxy-'))
  ca = sealedCa(dataDir)
  target = createServer((req, res) => {
    res.end(`target ${req.url}`)
  })
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve))
  targetPort = (target.address() as { port: number }).port
  other = createServer((req, res) => res.end(`target ${req.url}`))
  await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve))
  otherPort = (other.address() as { port: number }).port
})

after(() => {
  target.close()
  other.close()
  rmSync(dataDir, { recursive: true, force: true })
})

test('sealedCa: créée une fois, clé en 0600, relue ensuite', () => {
  assert.equal(statSync(join(dataDir, 'sealed-ca', 'ca.key')).mode & 0o777, 0o600)
  assert.deepEqual(sealedCa(dataDir), ca)
})

/** Une requête HTTP en clair par le proxy, comme la fait un client qui suit HTTP_PROXY. */
function viaProxy(proxy: { host: string; port: number }, url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: proxy.host, port: proxy.port, path: url, method: 'GET', headers: { host: new URL(url).host } }, (res) => {
      let body = ''
      res.on('data', (chunk: Buffer) => (body += chunk.toString()))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
    })
    req.on('error', reject)
    req.end()
  })
}

test('startSealedProxy: le MCP au chemin près, le reste hors liste refusé', async () => {
  const policy = sealedPolicy({ agent: 'claude', mcp: { host: '127.0.0.1', port: targetPort } })
  const proxy = await startSealedProxy({
    policy,
    listen: { host: '127.0.0.1' },
    ca,
  })
  try {
    assert.equal(proxy.host, '127.0.0.1')
    const mcp = await viaProxy(proxy, `http://127.0.0.1:${targetPort}${MCP_PATH}?x=1`)
    assert.equal(mcp.status, 200)
    assert.equal(mcp.body, `target ${MCP_PATH}?x=1`)
    assert.equal((await viaProxy(proxy, `http://127.0.0.1:${targetPort}/api/v1/health`)).status, 403)
    // `localhost` mène à la boucle locale par un nom : srt le refuse.
    assert.equal((await viaProxy(proxy, `http://localhost:${targetPort}${MCP_PATH}`)).status, 403)
    assert.equal((await viaProxy(proxy, 'http://example.org/')).status, 403)
    // Un autre port de la machine : hors de la liste, refusé par srt.
    assert.equal((await viaProxy(proxy, `http://127.0.0.1:${otherPort}/x`)).status, 403)
  } finally {
    await proxy.close()
  }
  assert.equal(await proxy.closed, 'closed')
})
