/**
 * Fait tourner un hôte de runner construit à une autre version contre le serveur de ce
 * dépôt (ADR 0006, #644) : le serveur promet d'accepter les hôtes d'une version en
 * arrière, et c'est ce que la CI vérifie à chaque PR avec l'hôte de la dernière release.
 *
 *   tsx src/cli/runner-skew.ts <chemin de runner-host/main.js>
 *
 * Le scénario passe par le vrai protocole : connexion, `hello`, lancement d'un vrai
 * runner de Claude sur un CLI absent, dont la panne revient en événements validés.
 * Sort en erreur si quoi que ce soit manque.
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import websocket from '@fastify/websocket'
import Fastify from 'fastify'
import { conversations, openDatabase, runMigrations, users } from '@solera/db'
import { RUNNER_CONNECT_PATH, defaultConfigFor, type SoleraEvent } from '@solera/protocol'
import type { RunnerContext } from '../agents/types.js'
import { hostEnvironment } from '../environments/host.js'
import { RunnerHosts } from '../runner-hosts/registry.js'

const entry = process.argv[2]
if (!entry) {
  console.error('usage : runner-skew <chemin de runner-host/main.js>')
  process.exit(2)
}

const dir = mkdtempSync(join(tmpdir(), 'solera-runner-skew-'))
const { db, sqlite } = openDatabase(join(dir, 'solera.db'))
runMigrations(db, fileURLToPath(new URL('../../../../packages/db/migrations', import.meta.url)))
db.insert(users).values({ id: 'owner', username: 'owner', displayName: 'owner', passwordHash: '', createdAt: 1 }).run()
db.insert(conversations)
  .values({ id: 'skew', projectId: null, userId: 'owner', title: 'skew', agent: 'claude', config: '{}', status: 'idle', createdAt: 1, updatedAt: 1 })
  .run()

const app = Fastify()
await app.register(websocket)
let url = ''
let pid: number | undefined
const hosts = new RunnerHosts({
  db,
  journal: { flush: () => undefined },
  connectUrl: () => url,
  spoolDir: join(dir, 'spool'),
  orphanMs: 60_000,
  connectTimeoutMs: 20_000,
  log: (line) => console.log(`[serveur] ${line}`),
  launch: (_key, boot) => {
    const child = spawn(process.execPath, [resolve(entry)], { stdio: ['pipe', 'inherit', 'inherit'] })
    child.stdin.end(JSON.stringify(boot))
    pid = child.pid
    return child.pid
  },
})
hosts.register(app)
await app.listen({ port: 0, host: '127.0.0.1' })
const address = app.server.address()
if (!address || typeof address === 'string') throw new Error('no address')
url = `ws://127.0.0.1:${address.port}${RUNNER_CONNECT_PATH}`

const events: SoleraEvent[] = []
const statuses: string[] = []
const ctx: RunnerContext = {
  conversationId: 'skew',
  cwd: dir,
  config: defaultConfigFor('claude'),
  binary: join(dir, 'pas-de-cli'),
  environment: hostEnvironment,
  attachmentsRoot: dir,
  prototypesDir: null,
  resumeSessionId: null,
  resolveMcpServers: () => ({ servers: [], failures: [] }),
  projectOverview: () => null,
  maskedInstructionRoots: () => [],
  memoryDir: () => null,
  skillRoots: () => [],
  emit: (event) => void events.push(event),
  setStatus: (status) => void statuses.push(status),
  setAgentSessionId: () => undefined,
  updateConfig: () => undefined,
  openPermissionRequest: (_tool, _input, requestId) => requestId ?? 'server',
  closePermissionRequest: () => undefined,
}

let failure: string | null = null
try {
  const runner = await hosts.createRunner('machine', ctx, false)
  await runner.start()
  await runner.send('bonjour', [], [], [])
  const deadline = Date.now() + 15_000
  while (!statuses.includes('error') && Date.now() < deadline) await new Promise((done) => setTimeout(done, 50))
  const error = events.find((event) => event.type === 'error')
  if (!error || error.type !== 'error' || error.code !== 'runner_failed') failure = `panne du CLI absente : ${JSON.stringify(events)}`
} catch (err) {
  failure = String(err)
} finally {
  hosts.close()
  if (pid) process.kill(pid, 'SIGTERM')
  await app.close()
  sqlite.close()
  rmSync(dir, { recursive: true, force: true })
}

if (failure) {
  console.error(`runner-skew : échec — ${failure}`)
  process.exit(1)
}
console.log(`runner-skew : l'hôte ${entry} parle au serveur de ce dépôt.`)
