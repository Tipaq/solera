import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { openDatabase, runMigrations, runnerHosts } from '@solera/db'
import type { AgentRegistry } from '../src/agents/registry.js'
import type { AgentRunner } from '../src/agents/types.js'
import type { Config } from '../src/config.js'
import { hostEnvironment } from '../src/environments/host.js'
import { EventLog } from '../src/events/event-log.js'
import { RunnerHosts } from '../src/runner-hosts/registry.js'
import { RemoteRunner } from '../src/runner-hosts/remote-runner.js'
import type { SecretStore } from '../src/secrets/store.js'
import { SessionManager } from '../src/sessions/session-manager.js'

/**
 * Ce que l'app de bureau demande au serveur avant de quitter (D14) : qui travaille
 * encore, et « Arrêter », qui emporte les runners, les hôtes de runner et leurs process.
 * Et le délai d'inactivité, qui n'arrête que les sessions qui ne font vraiment rien.
 */

async function database(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'solera-desktop-quit-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { db, sqlite } = openDatabase(join(dir, 'test.sqlite'))
  runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
  t.after(() => sqlite.close())
  return { db, dir }
}

async function harness(t: TestContext) {
  const { db, dir } = await database(t)
  const config = {
    paths: { threads: join(dir, 'threads') },
    limits: { maxConcurrentSessions: 5, sessionIdleTimeoutMin: 30 },
    retention: { autoArchiveDays: 0, autoArchiveSchedule: '0 4 * * *' },
    vault: { path: '' },
  } as unknown as Config
  const sessions = new SessionManager(db, new EventLog(db), config, {} as AgentRegistry, {} as SecretStore, {} as never, {} as never)
  const terminated: number[] = []
  // Un registre d'hôtes qui ne lance rien : il compte seulement les arrêts demandés.
  sessions.setRunnerHosts({
    terminateAll: async () => {
      terminated.push(Date.now())
      return []
    },
    close() {},
    assigned: () => [],
  } as unknown as RunnerHosts)

  const stopped: string[] = []
  const internals = sessions as unknown as { runners: Map<string, { idleTimer: NodeJS.Timeout | null }> }
  t.after(() => {
    for (const managed of internals.runners.values()) if (managed.idleTimer) clearTimeout(managed.idleTimer)
  })
  /** Pose un runner vivant ; `remote` le place dans un hôte de runner. */
  const runner = (
    conversationId: string,
    { status = 'idle', background = 0, loops = 0, remote = false }: { status?: string; background?: number; loops?: number; remote?: boolean } = {},
  ) => {
    const base = remote ? Object.create(RemoteRunner.prototype) : {}
    const live = Object.assign(base, {
      conversationId,
      async stop() {
        stopped.push(conversationId)
      },
    })
    internals.runners.set(conversationId, {
      runner: live as AgentRunner,
      environment: hostEnvironment,
      lastActivity: Date.now(), status, idleTimer: null, background, loops, pendingRestart: null,
    } as never)
  }
  const reap = (conversationId: string) => (sessions as unknown as { reapIfIdle(id: string): void }).reapIfIdle(conversationId)
  return { sessions, runner, stopped, terminated, reap }
}

test("l'activité compte les tours, les questions, le travail de fond et les boucles, et ce qui survivra", async (t) => {
  const h = await harness(t)
  h.runner('repos')
  h.runner('tour', { status: 'running', remote: true })
  h.runner('question', { status: 'awaiting_input' })
  h.runner('serveur-de-dev', { background: 1, remote: true })
  h.runner('boucle', { loops: 1 })

  assert.deepEqual(h.sessions.activity(), { working: 4, survivors: 2 })
})

test("le délai d'inactivité n'arrête que la session sans tour, sans travail de fond et sans boucle", async (t) => {
  const h = await harness(t)
  h.runner('repos')
  h.runner('tour', { status: 'running' })
  h.runner('serveur-de-dev', { background: 1 })
  h.runner('boucle', { loops: 1 })

  for (const id of ['repos', 'tour', 'serveur-de-dev', 'boucle']) h.reap(id)
  await new Promise((resolve) => setImmediate(resolve))

  assert.deepEqual(h.stopped, ['repos'])
})

test('« Arrêter » arrête chaque runner, puis les hôtes de runner', async (t) => {
  const h = await harness(t)
  h.runner('repos')
  h.runner('tour', { status: 'running', remote: true })

  const result = await h.sessions.stopEverything()

  assert.deepEqual(result, { stopped: 2, remaining: [] })
  assert.deepEqual(h.stopped.sort(), ['repos', 'tour'])
  assert.equal(h.terminated.length, 1)
  assert.deepEqual(h.sessions.activity(), { working: 0, survivors: 0 })
})

/**
 * Un hôte de runner factice : un groupe de process détaché, avec un enfant. `name` est
 * son `$0`, que sa ligne de commande porte : un pid repris par un autre programme ne
 * dit pas `runner-host`.
 */
function fakeHost(script: string, name = 'runner-host'): number {
  const child = spawn('sh', ['-c', script, name], { detached: true, stdio: 'ignore' })
  child.unref()
  return child.pid!
}

function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0)
    return true
  } catch {
    return false
  }
}

test("l'arrêt des hôtes emporte leur groupe entier, même sourd à SIGTERM, épargne un pid repris, et oublie les hôtes", async (t) => {
  if (process.platform === 'win32') return t.skip('le serveur ne tourne pas sous Windows')
  const { db, dir } = await database(t)
  const polite = fakeHost('sleep 30 & wait')
  const deaf = fakeHost('trap "" TERM; sleep 30 & wait')
  const stranger = fakeHost('sleep 30 & wait', 'autre-programme')
  t.after(() => {
    for (const pid of [polite, deaf, stranger]) if (groupAlive(pid)) process.kill(-pid, 'SIGKILL')
  })
  // Le temps que `sh` pose son piège avant le signal.
  await new Promise((resolve) => setTimeout(resolve, 200))
  db.insert(runnerHosts).values([
    { key: 'machine', tokenHash: 'a', pid: polite, createdAt: 1 },
    { key: 'confinee', tokenHash: 'b', pid: deaf, createdAt: 1 },
    { key: 'ancien', tokenHash: 'c', pid: stranger, createdAt: 1 },
  ]).run()
  const hosts = new RunnerHosts({
    db,
    journal: { flush() {} },
    connectUrl: () => 'ws://127.0.0.1:1',
    launch: () => undefined,
    spoolDir: join(dir, 'spool'),
    orphanMs: 1,
  })

  const remaining = await hosts.terminateAll(300)

  assert.deepEqual(remaining, [])
  assert.equal(groupAlive(polite), false)
  assert.equal(groupAlive(deaf), false)
  if (process.platform === 'linux') assert.equal(groupAlive(stranger), true, 'un pid repris par un autre programme est épargné')
  assert.deepEqual(db.select().from(runnerHosts).all(), [])
})
