import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openDatabase } from '@solera/db'
import { listBackups } from '../src/backup/backup.js'
import { dataPaths } from '../src/config.js'
import { backupBeforeMigrations, pruneOldReleases } from '../src/update/executor.js'
import { LAUNCHD_LABEL, SYSTEMD_UNIT } from '../src/update/layout.js'
import { appliedMigrations, bundledMigrations } from '../src/update/migrations-guard.js'
import {
  clearRollback,
  localHealthUrl,
  readRollback,
  rollbackFile,
  watchdogCommand,
  watchUpdate,
  type WatchdogDeps,
  type WatchdogPlan,
} from '../src/update/watchdog.js'

function executorOptions(dir: string) {
  return { healthUrl: () => 'http://x/api/health', backup: () => ({ paths: dataPaths(join(dir, 'data')), root: join(dir, 'backups'), keep: 3 }) }
}

async function layout(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'solera-watchdog-'))
  await mkdir(join(dir, 'releases', 'v0.29.0'), { recursive: true })
  await mkdir(join(dir, 'releases', 'v0.30.0'), { recursive: true })
  await symlink('releases/v0.30.0', join(dir, 'current'))
  return dir
}

function plan(installDir: string, database: Partial<WatchdogPlan['database']> = {}): WatchdogPlan {
  return {
    installDir,
    previous: 'releases/v0.29.0',
    target: '0.30.0',
    healthUrl: 'http://x/api/health',
    timeoutMs: 10_000,
    intervalMs: 1000,
    database: { paths: dataPaths(join(installDir, 'data')), applied: 100, backup: null, ...database },
  }
}

/**
 * Une horloge qui avance de chaque attente, des réponses de santé jouées dans l'ordre, une
 * base qui compte `applied` migrations, et chaque geste sur le service noté dans `events`.
 */
function deps(
  answers: (string | null)[],
  options: { applied?: number | (() => number); restore?: () => Promise<void>; stop?: () => Promise<void> } = {},
) {
  let clock = 0
  const fake = {
    events: [] as string[],
    probe: async () => (answers.length > 1 ? answers.shift()! : (answers[0] ?? null)),
    stop: async () => {
      await options.stop?.()
      fake.events.push('stop')
    },
    start: async () => {
      fake.events.push('start')
    },
    applied: () => (typeof options.applied === 'function' ? options.applied() : (options.applied ?? 100)),
    restore: async (_paths: unknown, dir: string) => {
      fake.events.push(`restore ${dir}`)
      await options.restore?.()
    },
    sleep: async (ms: number) => {
      clock += ms
    },
    now: () => clock,
  } satisfies WatchdogDeps & Record<string, unknown>
  return fake
}

test('la nouvelle version qui répond garde le lien et ne redémarre rien', async () => {
  const dir = await layout()
  try {
    // L'ancien serveur répond encore un moment, puis plus rien, puis la nouvelle version.
    const fake = deps(['0.29.0', null, '0.30.0'])
    assert.equal(await watchUpdate(plan(dir), fake), 'healthy')
    assert.equal(await readlink(join(dir, 'current')), 'releases/v0.30.0')
    assert.deepEqual(fake.events, [])
    assert.equal(readRollback(dir), null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('sans réponse au délai, retour à la version d\'avant, redémarrage et récit', async () => {
  const dir = await layout()
  try {
    // La nouvelle version ne répond jamais ; l'ancienne, remise, répond.
    const fake = deps([...Array<null>(10).fill(null), '0.29.0'])
    assert.equal(await watchUpdate(plan(dir), fake), 'rolled_back')
    assert.equal(await readlink(join(dir, 'current')), 'releases/v0.29.0')
    assert.deepEqual(fake.events, ['stop', 'start'])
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
    assert.equal(await readlink(join(dir, 'current')), 'releases/v0.29.0')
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
    await watchUpdate(plan(dir), deps(['0.29.0']))
    process.env.SOLERA_INSTALL_DIR = dir
    delete process.env.SOLERA_UPDATE_CHANNEL
    const { UpdateExecutor } = await import('../src/update/executor.js')
    const logger = { info: () => undefined, warn: () => undefined, error: () => undefined }
    const executor = new UpdateExecutor({} as never, logger as never, executorOptions(dir))
    const status = executor.getStatus()
    assert.equal(status.phase, 'failed')
    assert.equal(status.targetVersion, '0.30.0')
    assert.match(status.error ?? '', /Retour automatique à v0\.29\.0/)
    // Un redémarrage de plus ne l'efface pas : il attend la prochaine tentative.
    assert.equal(new UpdateExecutor({} as never, logger as never, executorOptions(dir)).getStatus().phase, 'failed')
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
    assert.equal(new UpdateExecutor({} as never, logger as never, executorOptions(dir)).getStatus().phase, 'idle')
    assert.equal(readRollback(dir), null)
  } finally {
    for (const [key, value] of [['SOLERA_INSTALL_DIR', saved.install], ['SOLERA_UPDATE_CHANNEL', saved.channel]] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(dir, { recursive: true, force: true })
  }
})

test('une base migrée par la nouvelle version est remise à la sauvegarde avant le retour arrière', async () => {
  const dir = await layout()
  try {
    const fake = deps([null, null, null, null, null, null, null, null, null, null, '0.29.0'], { applied: 102 })
    const outcome = await watchUpdate(plan(dir, { applied: 100, backup: '/b/2026-12-15T10-00-00Z' }), fake)
    assert.equal(outcome, 'rolled_back')
    // Service arrêté avant de toucher la base, relancé une fois le lien remis.
    assert.deepEqual(fake.events, ['stop', 'restore /b/2026-12-15T10-00-00Z', 'start'])
    assert.equal(await readlink(join(dir, 'current')), 'releases/v0.29.0')
    assert.match(readRollback(dir)?.notes?.join(' ') ?? '', /sauvegarde d'avant la mise à jour/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('une base migrée sans sauvegarde : retour arrière refusé, la nouvelle version reste', async () => {
  const dir = await layout()
  try {
    const fake = deps([null], { applied: 102 })
    assert.equal(await watchUpdate(plan(dir, { applied: 100, backup: null }), fake), 'rollback_refused')
    assert.deepEqual(fake.events, [])
    assert.equal(await readlink(join(dir, 'current')), 'releases/v0.30.0')
    assert.match(readRollback(dir)?.notes?.join(' ') ?? '', /retour arrière refusé/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('une restauration ratée laisse la nouvelle version en place et la relance', async () => {
  const dir = await layout()
  try {
    const fake = deps([null], {
      applied: 102,
      restore: async () => {
        throw new Error('disque plein')
      },
    })
    assert.equal(await watchUpdate(plan(dir, { applied: 100, backup: '/b/x' }), fake), 'rollback_refused')
    assert.deepEqual(fake.events, ['stop', 'restore /b/x', 'start'])
    assert.equal(await readlink(join(dir, 'current')), 'releases/v0.30.0')
    assert.match(readRollback(dir)?.notes?.join(' ') ?? '', /disque plein/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('une version d\'avant qui ne répond pas non plus est dite dans le récit', async () => {
  const dir = await layout()
  try {
    const fake = deps([null])
    assert.equal(await watchUpdate(plan(dir), fake), 'rollback_down')
    assert.equal(await readlink(join(dir, 'current')), 'releases/v0.29.0')
    assert.match(readRollback(dir)?.notes?.join(' ') ?? '', /0\.29\.0 ne répond pas non plus/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('une trace de retour arrière qu\'on ne peut pas effacer ne fait pas planter', async () => {
  const dir = await layout()
  try {
    await writeFile(rollbackFile(dir), '{}')
    // Un dossier sans droit d'écriture : rmSync y lève EACCES.
    await chmod(dir, 0o500)
    assert.doesNotThrow(() => clearRollback(dir))
    assert.ok(readRollback(dir))
  } finally {
    await chmod(dir, 0o700)
    await rm(dir, { recursive: true, force: true })
  }
})

test('l\'élagage garde les trois plus récentes, la cible et celle d\'avant la bascule', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'solera-prune-'))
  try {
    for (const name of ['v0.25.0', 'v0.26.0', 'v0.27.0', 'v0.28.0', 'v0.29.0', 'v0.30.0', '.staging-v0.31.0']) {
      await mkdir(join(dir, 'releases', name), { recursive: true })
    }
    // On monte de 0.25.0, la plus ancienne : c'est le retour arrière, elle reste.
    const removed = await pruneOldReleases(dir, '0.30.0', 'releases/v0.25.0')
    assert.deepEqual(removed.sort(), ['v0.26.0', 'v0.27.0'])
    assert.deepEqual((await readdir(join(dir, 'releases'))).sort(), ['.staging-v0.31.0', 'v0.25.0', 'v0.28.0', 'v0.29.0', 'v0.30.0'])
    // Une cible plus ancienne que les trois plus récentes n'est pas effacée non plus.
    assert.deepEqual(await pruneOldReleases(dir, '0.25.0', 'releases/v0.30.0'), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('la sauvegarde d\'avant bascule n\'est prise que si la nouvelle version migre', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'solera-premigrate-'))
  try {
    const paths = dataPaths(join(dir, 'data'))
    const { sqlite } = openDatabase(paths.database)
    sqlite.exec('CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash TEXT, created_at NUMERIC)')
    sqlite.exec("INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('a', 1), ('b', 2)")
    sqlite.close()
    assert.equal(appliedMigrations(paths.database), 2)

    const release = join(dir, 'releases', 'v0.30.0')
    const journal = (n: number) =>
      writeFile(join(release, 'server', 'migrations', 'meta', '_journal.json'), JSON.stringify({ entries: Array(n).fill({}) }))
    await mkdir(join(release, 'server', 'migrations', 'meta'), { recursive: true })
    const backup = { paths, root: join(dir, 'backups'), keep: 3 }
    const said: string[] = []

    await journal(2)
    assert.equal(bundledMigrations(release), 2)
    assert.deepEqual(await backupBeforeMigrations(release, '0.30.0', backup, (l) => said.push(l)), { paths, applied: 2, backup: null })
    assert.deepEqual(await listBackups(backup.root), [])

    await journal(3)
    const database = await backupBeforeMigrations(release, '0.30.0', backup, (l) => said.push(l))
    assert.equal(database.applied, 2)
    assert.equal(database.backup, join(backup.root, (await listBackups(backup.root))[0]!))
    assert.match(said.join('\n'), /apporte 1 migration/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('les noms du service sont ceux que pose l\'installeur', async () => {
  const repo = join(import.meta.dirname, '..', '..', '..')
  const read = (file: string) => readFile(join(repo, file), 'utf8')
  assert.match(await read('deploy/solera.plist.tmpl'), new RegExp(`<string>${LAUNCHD_LABEL.replace(/\./g, '\\.')}</string>`))
  const install = await read('install.sh')
  assert.ok(install.includes(`LABEL="${LAUNCHD_LABEL}"`))
  assert.ok(install.includes(`systemctl --user restart ${SYSTEMD_UNIT}`))
  assert.ok(install.includes('RELEASE_DIR="$APP_DIR/releases/v$VERSION"'))
})

/** Un compte de migrations qui rend `counts` dans l'ordre, puis le dernier. */
function counting(...counts: number[]) {
  return () => (counts.length > 1 ? counts.shift()! : counts[0]!)
}

test('une migration faite entre le premier compte et l\'arrêt est vue, et la base restaurée', async () => {
  const dir = await layout()
  try {
    // La nouvelle version finit de migrer pendant qu'on l'arrête.
    let stopped = false
    const fake = deps([...Array<null>(10).fill(null), '0.29.0'], {
      applied: () => (stopped ? 102 : 100),
      stop: async () => {
        stopped = true
      },
    })
    assert.equal(await watchUpdate(plan(dir, { applied: 100, backup: '/b/x' }), fake), 'rolled_back')
    assert.deepEqual(fake.events, ['stop', 'restore /b/x', 'start'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('une migration faite avant l\'arrêt, sans sauvegarde : refus, et le service est relancé', async () => {
  const dir = await layout()
  try {
    const fake = deps([null], { applied: counting(100, 102) })
    assert.equal(await watchUpdate(plan(dir), fake), 'rollback_refused')
    assert.deepEqual(fake.events, ['stop', 'start'])
    assert.equal(await readlink(join(dir, 'current')), 'releases/v0.30.0')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('un arrêt qui échoue n\'empêche pas le retour arrière d\'une base non migrée', async () => {
  const dir = await layout()
  try {
    const fake = deps([...Array<null>(10).fill(null), '0.29.0'], {
      stop: async () => {
        throw new Error('pas de bus')
      },
    })
    assert.equal(await watchUpdate(plan(dir), fake), 'rolled_back')
    assert.deepEqual(fake.events, ['start'])
    assert.equal(await readlink(join(dir, 'current')), 'releases/v0.29.0')
    assert.match(readRollback(dir)?.notes?.join(' ') ?? '', /pas pu être arrêté \(pas de bus\)/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('un arrêt qui échoue sur une base migrée : pas de restauration sous le service, refus', async () => {
  const dir = await layout()
  try {
    const fake = deps([null], {
      applied: 102,
      stop: async () => {
        throw new Error('pas de bus')
      },
    })
    assert.equal(await watchUpdate(plan(dir, { applied: 100, backup: '/b/x' }), fake), 'rollback_refused')
    assert.deepEqual(fake.events, [])
    assert.equal(await readlink(join(dir, 'current')), 'releases/v0.30.0')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('un retour refusé se montre tel quel, même quand la version visée a fini par démarrer', async () => {
  const dir = await layout()
  const saved = { install: process.env.SOLERA_INSTALL_DIR, channel: process.env.SOLERA_UPDATE_CHANNEL }
  try {
    const { CURRENT_VERSION } = await import('../src/update/version.js')
    await writeFile(
      rollbackFile(dir),
      JSON.stringify({ target: CURRENT_VERSION, previous: 'releases/v0.0.1', reason: 'Lente.', notes: ['Refusé.'], refused: true, at: '' }),
    )
    process.env.SOLERA_INSTALL_DIR = dir
    delete process.env.SOLERA_UPDATE_CHANNEL
    const { UpdateExecutor } = await import('../src/update/executor.js')
    const logger = { info: () => undefined, warn: () => undefined, error: () => undefined }
    const status = new UpdateExecutor({} as never, logger as never, executorOptions(dir)).getStatus()
    assert.equal(status.phase, 'failed')
    assert.equal(status.error, 'Lente. Refusé.')
    assert.ok(readRollback(dir))
  } finally {
    for (const [key, value] of [['SOLERA_INSTALL_DIR', saved.install], ['SOLERA_UPDATE_CHANNEL', saved.channel]] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(dir, { recursive: true, force: true })
  }
})
