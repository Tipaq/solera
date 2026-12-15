import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  localHealthUrl,
  readRollback,
  rollbackFile,
  watchdogCommand,
  watchUpdate,
  type WatchdogDeps,
  type WatchdogPlan,
} from '../src/update/watchdog.js'

async function layout(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'solera-watchdog-'))
  await mkdir(join(dir, 'releases', 'v0.29.0'), { recursive: true })
  await mkdir(join(dir, 'releases', 'v0.30.0'), { recursive: true })
  await symlink('releases/v0.30.0', join(dir, 'current'))
  return dir
}

function plan(installDir: string): WatchdogPlan {
  return { installDir, previous: 'releases/v0.29.0', target: '0.30.0', healthUrl: 'http://x/api/health', timeoutMs: 10_000, intervalMs: 1000 }
}

/** Une horloge qui avance de chaque attente, et des réponses de santé jouées dans l'ordre. */
function deps(answers: (string | null)[]): WatchdogDeps & { restarts: number } {
  let clock = 0
  const fake = {
    restarts: 0,
    probe: async () => (answers.length > 1 ? answers.shift()! : (answers[0] ?? null)),
    restart: async () => {
      fake.restarts += 1
    },
    sleep: async (ms: number) => {
      clock += ms
    },
    now: () => clock,
  }
  return fake
}

test('la nouvelle version qui répond garde le lien et ne redémarre rien', async () => {
  const dir = await layout()
  try {
    // L'ancien serveur répond encore un moment, puis plus rien, puis la nouvelle version.
    const fake = deps(['0.29.0', null, '0.30.0'])
    assert.equal(await watchUpdate(plan(dir), fake), 'healthy')
    assert.equal(await readlink(join(dir, 'current')), 'releases/v0.30.0')
    assert.equal(fake.restarts, 0)
    assert.equal(readRollback(dir), null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('sans réponse au délai, retour à la version d\'avant, redémarrage et récit', async () => {
  const dir = await layout()
  try {
    const fake = deps([null])
    assert.equal(await watchUpdate(plan(dir), fake), 'rolled_back')
    assert.equal(await readlink(join(dir, 'current')), 'releases/v0.29.0')
    assert.equal(fake.restarts, 1)
    const record = readRollback(dir)
    assert.equal(record?.target, '0.30.0')
    assert.equal(record?.previous, 'releases/v0.29.0')
    assert.match(record?.reason ?? '', /n'a pas répondu/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('l\'ancienne version qui répond encore au délai ne vaut pas la nouvelle', async () => {
  const dir = await layout()
  try {
    const fake = deps(['0.29.0'])
    assert.equal(await watchUpdate(plan(dir), fake), 'rolled_back')
    assert.match(readRollback(dir)?.reason ?? '', /encore la version 0\.29\.0/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('sous une unité systemd, le chien de garde prend son propre scope pour survivre au restart', () => {
  const p = plan('/i')
  const linux = watchdogCommand('/n/node', '/r/cli/update-watchdog.js', p, true)
  assert.deepEqual(linux.slice(0, 3), ['systemd-run', '--user', '--scope'])
  assert.deepEqual(linux.slice(-3), ['/n/node', '/r/cli/update-watchdog.js', JSON.stringify(p)])
  // Hors d'une unité (conteneur, WSL sans systemd, launchd), `systemd-run --user` échouerait.
  assert.equal(watchdogCommand('/n/node', '/e', p, false)[0], '/n/node')
})

test('la santé se sonde en local, quelle que soit l\'adresse d\'écoute', () => {
  assert.equal(localHealthUrl('0.0.0.0', 7517), 'http://127.0.0.1:7517/api/health')
  assert.equal(localHealthUrl('::', 7517), 'http://127.0.0.1:7517/api/health')
  assert.equal(localHealthUrl('127.0.0.1', 8080), 'http://127.0.0.1:8080/api/health')
  assert.equal(localHealthUrl('::1', 7517), 'http://[::1]:7517/api/health')
})

test('le serveur revenu d\'un retour arrière annonce l\'échec à l\'interface', async () => {
  const dir = await layout()
  const saved = { install: process.env.SOLERA_INSTALL_DIR, channel: process.env.SOLERA_UPDATE_CHANNEL }
  try {
    await watchUpdate(plan(dir), deps([null]))
    process.env.SOLERA_INSTALL_DIR = dir
    delete process.env.SOLERA_UPDATE_CHANNEL
    const { UpdateExecutor } = await import('../src/update/executor.js')
    const logger = { info: () => undefined, warn: () => undefined, error: () => undefined }
    const executor = new UpdateExecutor({} as never, logger as never, () => 'http://x/api/health')
    const status = executor.getStatus()
    assert.equal(status.phase, 'failed')
    assert.equal(status.targetVersion, '0.30.0')
    assert.match(status.error ?? '', /Retour automatique à v0\.29\.0/)
    // Un redémarrage de plus ne l'efface pas : il attend la prochaine tentative.
    assert.equal(new UpdateExecutor({} as never, logger as never, () => '').getStatus().phase, 'failed')
    assert.ok(readRollback(dir))
  } finally {
    for (const [key, value] of [['SOLERA_INSTALL_DIR', saved.install], ['SOLERA_UPDATE_CHANNEL', saved.channel]] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(dir, { recursive: true, force: true })
  }
})

test('un récit dont la version a fini par arriver est effacé', async () => {
  const dir = await layout()
  const saved = { install: process.env.SOLERA_INSTALL_DIR, channel: process.env.SOLERA_UPDATE_CHANNEL }
  try {
    const { CURRENT_VERSION } = await import('../src/update/version.js')
    await writeFile(rollbackFile(dir), JSON.stringify({ target: CURRENT_VERSION, previous: 'releases/v0.0.1', reason: 'x', at: '' }))
    process.env.SOLERA_INSTALL_DIR = dir
    delete process.env.SOLERA_UPDATE_CHANNEL
    const { UpdateExecutor } = await import('../src/update/executor.js')
    const logger = { info: () => undefined, warn: () => undefined, error: () => undefined }
    assert.equal(new UpdateExecutor({} as never, logger as never, () => '').getStatus().phase, 'idle')
    assert.equal(readRollback(dir), null)
  } finally {
    for (const [key, value] of [['SOLERA_INSTALL_DIR', saved.install], ['SOLERA_UPDATE_CHANNEL', saved.channel]] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(dir, { recursive: true, force: true })
  }
})
