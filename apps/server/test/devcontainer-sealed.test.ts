import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { connect, createServer, type AddressInfo } from 'node:net'
import { DIRECT_PROBE, untilCutOff } from '../src/environments/confined/sealed/cutoff.js'
import { startFilteredRelay } from '../src/environments/confined/sealed/relay.js'
import { networkCapabilities } from '../src/environments/devcontainer/containers.js'
import { sealedPolicy } from '../src/environments/confined/sealed/policy.js'
import { sealedCa, writeTrustFiles } from '../src/environments/confined/sealed/proxy.js'
import { EphemeralContainer, type EphemeralLauncher, type EphemeralSpec, type StartedEphemeral } from '../src/environments/devcontainer/ephemeral.js'
import { ContainerRefusal } from '../src/environments/devcontainer/refusal.js'
import { internalGatewayOf } from '../src/environments/devcontainer/tools.js'
import type { ExecRequest } from '../src/environments/provider.js'

/**
 * Le dev container `sealed` sous Docker (#740) : son proxy à la passerelle de son réseau
 * interne, la coupure de ses autres réseaux, puis la vérification qu'il ne joint plus le
 * serveur en direct, avant tout lancement de l'agent.
 */

const MCP = { host: '127.0.0.1', port: 7517 }

function sealedSpec(t: test.TestContext): EphemeralSpec {
  const dataDir = mkdtempSync(join(tmpdir(), 'solera-sealed-container-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const ca = sealedCa(dataDir)
  return {
    projectId: 'p',
    plan: { placeholders: [] },
    cwd: '/w',
    sealed: { policy: sealedPolicy({ agent: 'claude', mcp: MCP }), ca, trust: writeTrustFiles(join(dataDir, 'trust'), ca), mcp: MCP },
  } as unknown as EphemeralSpec
}

/** Un conteneur démarré sur un faux hôte, qui note ce qu'on lui fait, dans l'ordre. */
function fakeSealedContainer(probeCode: () => number) {
  const calls: string[] = []
  const forced: Array<Record<string, string>> = []
  const inner = {
    containerId: 'c1',
    exec: async (request: ExecRequest) => {
      const script = request.args[1] ?? ''
      calls.push(script.startsWith('mkdir') ? 'mkdir' : `probe ${request.args.slice(2).join(':')}`)
      return { stdout: '', stderr: '', code: script.startsWith('mkdir') ? 0 : probeCode() }
    },
    copyIn: async (_host: string, inside: string) => void calls.push(`copy ${inside}`),
    force: (env: Record<string, string>) => void forced.push(env),
    urlOfHost: (url: string) => url.replace('127.0.0.1', '172.17.0.1'),
  }
  const started: StartedEphemeral = {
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
      hostAddress: '172.17.0.1',
      runnerUrl: 'http://127.0.0.1:40000',
    },
    // La passerelle du réseau interne : la boucle locale, pour que le proxy du test y écoute.
    sealed: { network: 'solera-x-sealed', gateway: '127.0.0.1', address: '127.0.0.1', probe: { host: '172.17.0.1', port: 7517 } },
  }
  const launcher: EphemeralLauncher = {
    provider: () => inner as unknown as ReturnType<EphemeralLauncher['provider']>,
    start: async () => started,
    remove: async () => void calls.push('remove'),
    seal: async (_started, port) => void calls.push(`seal ${port > 0 ? 'port' : ''}`),
  }
  return { calls, forced, launcher }
}

test('docker sealed (#740) : la CA, la coupure des autres réseaux, la vérification, puis le proxy', async (t) => {
  const { calls, forced, launcher } = fakeSealedContainer(() => 1)
  const container = new EphemeralContainer(launcher, sealedSpec(t))
  t.after(() => container.close())
  assert.deepEqual(container.environment, { toolchain: 'devcontainer', profile: 'sealed' })
  await container.open()
  assert.equal(container.isSealed, false)
  await container.seal!()
  assert.deepEqual(calls, ['mkdir', 'copy /tmp/solera-sealed/ca.crt', 'copy /tmp/solera-sealed/ca-bundle.crt', 'seal port', 'probe 172.17.0.1:7517'])
  assert.match(forced[0]!.HTTPS_PROXY!, /^http:\/\/127\.0\.0\.1:\d+$/u)
  assert.equal(forced[0]!.NO_PROXY, '')
  assert.equal(forced[0]!.SSL_CERT_FILE, '/tmp/solera-sealed/ca-bundle.crt')
  // Le runner tourne dans l'hôte, lancé avant la coupure : ses CLI reçoivent le proxy par lui.
  assert.deepEqual(container.runnerEnv!(), forced[0])
  // La boucle locale de Solera reste la sienne : le proxy, dans le serveur, joint le MCP.
  assert.equal(container.urlOfHost('http://127.0.0.1:7517/api/v1/mcp'), 'http://127.0.0.1:7517/api/v1/mcp')
  assert.equal(container.urlOfHost('http://localhost:7517'), 'http://127.0.0.1:7517')
  assert.ok(container.isSealed)
})

test('docker sealed (#740) : une image sans outil pour vérifier la coupure refuse la session', async (t) => {
  const { forced, launcher } = fakeSealedContainer(() => 2)
  const container = new EphemeralContainer(launcher, sealedSpec(t))
  t.after(() => container.close())
  await container.open()
  await assert.rejects(container.seal!(), (err: unknown) => err instanceof ContainerRefusal && err.code === 'sealed_unverifiable')
  assert.equal(forced.length, 0, 'jamais de proxy posé sur un conteneur qui n’est pas vérifié coupé')
  assert.equal(container.isSealed, false)
})

test('docker workspace : ni seal, ni runnerEnv, et l’adresse du MCP reste celle de l’hôte vu du conteneur', async () => {
  const { launcher } = fakeSealedContainer(() => 1)
  const container = new EphemeralContainer(launcher, { projectId: 'p', plan: { placeholders: [] }, cwd: '/w' } as unknown as EphemeralSpec)
  await container.open()
  assert.equal(container.seal, undefined)
  assert.equal(container.runnerEnv, undefined)
  assert.equal(container.urlOfHost('http://127.0.0.1:7517/api/v1/mcp'), 'http://172.17.0.1:7517/api/v1/mcp')
  await container.close()
})

test('la coupure : encore jointe au bout du délai, la session est refusée', async () => {
  let probes = 0
  const environment = {
    exec: async () => (probes++, { stdout: '', stderr: '', code: 0 }),
  }
  await assert.rejects(
    untilCutOff(environment, { host: '172.17.0.1', port: 7517 }, { unverifiable: 'u', notEnforced: 'still reachable' }, -1),
    (err: unknown) => err instanceof ContainerRefusal && err.code === 'sealed_not_enforced' && err.message === 'still reachable',
  )
  assert.equal(probes, 1)
})

test('la passerelle IPv4 du réseau interne, d’après docker network inspect', () => {
  assert.equal(internalGatewayOf('172.30.0.1 \n'), '172.30.0.1')
  assert.equal(internalGatewayOf('fd00::1 172.30.0.1 '), '172.30.0.1')
  assert.equal(internalGatewayOf(' \n'), null)
})

/** Ce que le relais rend à un client de la boucle locale : l'écho de l'amont, ou rien s'il le coupe. */
async function throughRelay(allowed: string): Promise<string> {
  const upstream = createServer((socket) => socket.pipe(socket))
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  const relay = await startFilteredRelay({
    listen: { host: '127.0.0.1' },
    target: { host: '127.0.0.1', port: (upstream.address() as AddressInfo).port },
    allowed,
  })
  try {
    return await new Promise<string>((resolve) => {
      const client = connect(relay.port, relay.host, () => client.write('ping'))
      let received = ''
      client.on('data', (chunk) => {
        received += String(chunk)
        client.end()
      })
      client.on('close', () => resolve(received))
      client.on('error', () => undefined)
    })
  } finally {
    await relay.close()
    upstream.close()
  }
}

test('le relais d’un conteneur scellé ne laisse entrer que son adresse : pas le proxy d’une autre session', async () => {
  assert.equal(await throughRelay('127.0.0.1'), 'ping')
  assert.equal(await throughRelay('172.30.0.2'), '')
})

test('un conteneur scellé ne garde ni NET_ADMIN ni toutes les capacités ; NET_RAW reste', () => {
  assert.deepEqual(networkCapabilities(['NET_ADMIN', 'SYS_PTRACE']), ['the NET_ADMIN capability'])
  assert.deepEqual(networkCapabilities(['CAP_NET_ADMIN']), ['the NET_ADMIN capability'])
  assert.deepEqual(networkCapabilities(['all']), ['the ALL capability'])
  assert.deepEqual(networkCapabilities(['NET_RAW']), [])
})

test('la sonde de coupure ne compte pas un nom qui ne se résout pas comme une connexion', { skip: !hasCurl() && 'curl absent' }, () => {
  const code = (() => {
    try {
      execFileSync('/bin/sh', ['-c', DIRECT_PROBE, 'solera-sealed-probe.invalid', '80'], { stdio: 'ignore', timeout: 20_000 })
      return 0
    } catch (err) {
      return (err as { status?: number }).status
    }
  })()
  assert.equal(code, 1)
})

function hasCurl(): boolean {
  try {
    execFileSync('/bin/sh', ['-c', 'command -v curl'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}
