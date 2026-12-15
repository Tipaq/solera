import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import Fastify from 'fastify'
import { openDatabase } from '@solera/db'
import { MACHINE_ENVIRONMENT, DEVCONTAINER_ENVIRONMENT } from '@solera/protocol'
import { assertDistinctPorts } from '../src/config.js'
import { registerHealthRoutes } from '../src/http/routes/health.js'
import { registerServerMetrics, type MetricSources } from '../src/metrics/collect.js'
import { listenForMetrics } from '../src/metrics/listener.js'
import { Histogram, MetricRegistry, collected } from '../src/metrics/prometheus.js'

const GIB = 1024 ** 3

function sources(overrides: Partial<MetricSources> = {}): MetricSources {
  return {
    runners: () => ({
      runners: [
        { status: 'running', environment: MACHINE_ENVIRONMENT, pod: null },
        { status: 'running', environment: MACHINE_ENVIRONMENT, pod: null },
        { status: 'idle', environment: DEVCONTAINER_ENVIRONMENT, pod: 'solera-dev-abc' },
      ],
      hosts: [{ key: 'machine', connected: true, conversations: 2, inbox: 5 }],
    }),
    pendingFragments: () => 3,
    hostLogLinesDropped: () => 7,
    serverMemory: async () => ({ total: 8 * GIB, available: 3 * GIB, limited: true }),
    podMemory: async () => ({ memoryBytes: GIB, memoryLimitBytes: 4 * GIB }),
    ready: () => true,
    ...overrides,
  }
}

test('le format texte : en-têtes, étiquettes échappées, histogramme cumulatif', async () => {
  const registry = new MetricRegistry()
  collected(registry, { name: 'g', help: 'une\njauge', collect: () => [{ labels: { path: 'a"b\\c' }, value: 2 }] })
  const histogram = new Histogram(registry, 'h_seconds', 'durée', [0.1, 1])
  histogram.observe(0.05, { kind: 'event' })
  histogram.observe(0.5, { kind: 'event' })
  histogram.observe(5, { kind: 'event' })

  const text = await registry.render()
  assert.match(text, /^# HELP g une\\njauge$/m)
  assert.match(text, /^# TYPE g gauge$/m)
  assert.match(text, /^g\{path="a\\"b\\\\c"\} 2$/m)
  assert.match(text, /^# TYPE h_seconds histogram$/m)
  assert.match(text, /^h_seconds_bucket\{kind="event",le="0.1"\} 1$/m)
  assert.match(text, /^h_seconds_bucket\{kind="event",le="1"\} 2$/m)
  assert.match(text, /^h_seconds_bucket\{kind="event",le="\+Inf"\} 3$/m)
  assert.match(text, /^h_seconds_count\{kind="event"\} 3$/m)
  assert.throws(() => collected(registry, { name: 'g', help: '', collect: () => [] }), /déjà déclarée/)
})

test("une jauge qui échoue n'emporte pas le scrape", async () => {
  const registry = new MetricRegistry()
  collected(registry, { name: 'broken', help: '', collect: () => Promise.reject(new Error('non')) })
  collected(registry, { name: 'fine', help: '', collect: () => [{ value: 1 }] })
  const text = await registry.render()
  assert.match(text, /^fine 1$/m)
  assert.doesNotMatch(text, /broken/)
})

test('les métriques du serveur : runners, hôtes, tampon du journal, mémoire par environnement', async () => {
  const registry = new MetricRegistry()
  let podCalls = 0
  registerServerMetrics(
    sources({
      podMemory: async () => {
        podCalls += 1
        return { memoryBytes: GIB, memoryLimitBytes: 4 * GIB }
      },
    }),
    registry,
  )
  const text = await registry.render()

  assert.match(text, /^solera_ready 1$/m)
  assert.match(text, /^solera_event_log_pending_fragments 3$/m)
  assert.match(text, /^solera_runners\{status="running",toolchain="machine",profile="open"\} 2$/m)
  assert.match(text, /^solera_runners\{status="idle",toolchain="devcontainer",profile="open"\} 1$/m)
  assert.match(text, /^solera_runner_host_connected\{host="machine"\} 1$/m)
  assert.match(text, /^solera_runner_host_inbox_events\{host="machine"\} 5$/m)
  assert.match(text, /^# TYPE solera_runner_host_log_lines_dropped_total counter$/m)
  assert.match(text, /^solera_runner_host_log_lines_dropped_total 7$/m)
  assert.match(text, new RegExp(`^solera_memory_available_bytes\\{environment="server",pod=""\\} ${3 * GIB}$`, 'm'))
  assert.match(text, new RegExp(`^solera_memory_used_bytes\\{environment="server",pod=""\\} ${5 * GIB}$`, 'm'))
  assert.match(text, new RegExp(`^solera_memory_available_bytes\\{environment="pod",pod="solera-dev-abc"\\} ${3 * GIB}$`, 'm'))
  assert.match(text, /^nodejs_eventloop_lag_p99_seconds \d/m)
  assert.match(text, /^process_resident_memory_bytes \d+$/m)
  // Trois jauges de mémoire, une seule mesure du pod par scrape.
  assert.equal(podCalls, 1)
})

test("un pod qui ne répond pas est omis, le serveur reste mesuré", async () => {
  const registry = new MetricRegistry()
  registerServerMetrics(sources({ podMemory: () => Promise.reject(new Error('exec')) }), registry)
  const text = await registry.render()
  assert.match(text, /environment="server"/)
  assert.doesNotMatch(text, /environment="pod"/)
})

async function metricsPort(t: TestContext): Promise<string> {
  const registry = new MetricRegistry()
  collected(registry, { name: 'solera_ready', help: '', collect: () => [{ value: 1 }] })
  const server = await listenForMetrics('127.0.0.1', 0, registry)
  t.after(() => server.close())
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

test('le port des métriques ne sert que GET /metrics', async (t) => {
  const base = await metricsPort(t)
  const ok = await fetch(`${base}/metrics`)
  assert.equal(ok.status, 200)
  assert.match(ok.headers.get('content-type') ?? '', /^text\/plain; version=0.0.4/)
  assert.match(await ok.text(), /^solera_ready 1$/m)
  assert.equal((await fetch(`${base}/api/health`)).status, 404)
  assert.equal((await fetch(`${base}/metrics`, { method: 'POST' })).status, 404)
})

test("la readiness échoue dès l'arrêt, la liveness répond toujours", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'solera-ready-'))
  const { db, sqlite } = openDatabase(join(dir, 'test.sqlite'))
  const app = Fastify()
  registerHealthRoutes(app, db)
  t.after(async () => {
    await app.close()
    sqlite.close()
    rmSync(dir, { recursive: true, force: true })
  })

  assert.equal((await app.inject('/api/ready')).statusCode, 200)
  app.readiness.drain()
  const draining = await app.inject('/api/ready')
  assert.equal(draining.statusCode, 503)
  assert.equal(draining.json().reason, 'draining')
  assert.equal((await app.inject('/api/health')).statusCode, 200)
})

test('la readiness échoue quand la base ne répond plus', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'solera-ready-'))
  const { db, sqlite } = openDatabase(join(dir, 'test.sqlite'))
  const app = Fastify()
  registerHealthRoutes(app, db)
  t.after(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  sqlite.close()
  const closed = await app.inject('/api/ready')
  assert.equal(closed.statusCode, 503)
  assert.equal(closed.json().reason, 'database')
})

test('un pod figé : le scrape suivant reprend la mesure en vol au lieu de relancer un exec', async () => {
  const registry = new MetricRegistry()
  let podCalls = 0
  registerServerMetrics(
    sources({
      podMemory: () => {
        podCalls += 1
        return new Promise(() => {})
      },
    }),
    registry,
  )
  await registry.render()
  await registry.render()
  assert.equal(podCalls, 1)
})

test('les ports des agents et des métriques ne reprennent pas un port pris', () => {
  assert.doesNotThrow(() => assertDistinctPorts({ port: 7517, agentPort: 7518, metricsPort: 9464 }))
  assert.doesNotThrow(() => assertDistinctPorts({ port: 7517, agentPort: 0, metricsPort: 0 }))
  assert.throws(() => assertDistinctPorts({ port: 7517, agentPort: 0, metricsPort: 7517 }), /server.metrics_port \(7517\) reprend le port de server.port/)
  assert.throws(() => assertDistinctPorts({ port: 7517, agentPort: 9464, metricsPort: 9464 }), /server.metrics_port \(9464\) reprend le port de server.agent_port/)
  assert.throws(() => assertDistinctPorts({ port: 7517, agentPort: 7518, runnerPort: 7518, metricsPort: 0 }), /server.runner_port \(7518\) reprend le port de server.agent_port/)
})
