import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { openDatabase, type SqliteHandle } from '@solera/db'
import { backupStamp, listBackups, pruneBackups, takeBackup } from '../src/backup/backup.js'
import { restoreBackup } from '../src/backup/restore.js'
import { dataPaths } from '../src/config.js'

async function instance(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'solera-backup-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const paths = dataPaths(join(root, 'data'))
  const { sqlite } = openDatabase(paths.database)
  sqlite.exec('CREATE TABLE marque (id TEXT PRIMARY KEY)')
  t.after(() => sqlite.close())

  mkdirSync(join(paths.memory, 'projects', 'p1'), { recursive: true })
  writeFileSync(join(paths.memory, 'projects', 'p1', 'MEMORY.md'), '- [Fait](fait.md)\n')
  mkdirSync(join(paths.skillLibrary, 'global'), { recursive: true })
  writeFileSync(join(paths.skillLibrary, 'global', 'SKILL.md'), '# skill\n')
  writeFileSync(paths.secretKey, 'clé-avant')
  writeFileSync(paths.vapidKeys, '{"publicKey":"a"}')
  return { root, paths, sqlite, backups: join(root, 'backups') }
}

function mark(sqlite: SqliteHandle, id: string) {
  sqlite.prepare('INSERT INTO marque (id) VALUES (?)').run(id)
}

function marks(file: string): string[] {
  const { sqlite } = openDatabase(file)
  try {
    return (sqlite.prepare('SELECT id FROM marque ORDER BY id').all() as { id: string }[]).map((r) => r.id)
  } finally {
    sqlite.close()
  }
}

test('une sauvegarde prise serveur ouvert se restaure à l’identique', async (t) => {
  const { paths, sqlite, backups } = await instance(t)
  mark(sqlite, 'gardé')
  // Une écriture dans le WAL, pas encore reportée dans le fichier de la base : la copie
  // doit la voir quand même.
  sqlite.pragma('wal_autocheckpoint = 0')
  mark(sqlite, 'dans-le-wal')

  const done = await takeBackup(paths, backups, { keep: 3, now: new Date('2026-12-14T03:30:00Z') })
  assert.equal(done.dir, join(backups, '2026-12-14T03-30-00Z'))
  assert.deepEqual(readdirSync(done.dir).sort(), ['manifest.json', 'memory', 'secrets', 'skill-library', 'solera.db.gz'])
  assert.equal(statSync(done.dir).mode & 0o777, 0o700)
  assert.equal(statSync(join(done.dir, 'secrets', 'secret.key')).mode & 0o777, 0o600)

  // Ce qui se passe ensuite, et que la restauration doit défaire.
  mark(sqlite, 'après')
  writeFileSync(join(paths.memory, 'projects', 'p1', 'MEMORY.md'), 'écrasé\n')
  writeFileSync(paths.secretKey, 'clé-après')
  sqlite.close()

  const now = new Date('2026-12-15T10:00:00Z')
  const { manifest, setAside } = await restoreBackup(paths, done.dir, { now })
  assert.ok(manifest.contents.includes('secrets/secret.key'))
  const suffix = `.avant-restauration-${backupStamp(now)}`
  assert.ok(setAside.includes(paths.database + suffix))
  assert.ok(setAside.includes(paths.memory + suffix))

  assert.deepEqual(marks(paths.database), ['dans-le-wal', 'gardé'])
  assert.equal(readFileSync(join(paths.memory, 'projects', 'p1', 'MEMORY.md'), 'utf8'), '- [Fait](fait.md)\n')
  assert.equal(readFileSync(join(paths.skillLibrary, 'global', 'SKILL.md'), 'utf8'), '# skill\n')
  assert.equal(readFileSync(paths.secretKey, 'utf8'), 'clé-avant')
  // Rien n'est perdu : l'état remplacé reste à côté.
  assert.equal(readFileSync(paths.secretKey + suffix, 'utf8'), 'clé-après')
  assert.deepEqual(marks(paths.database + suffix), ['après', 'dans-le-wal', 'gardé'])
})

test('seules les plus récentes restent, et un passage interrompu s’efface', async (t) => {
  const { paths, backups } = await instance(t)
  for (const day of ['10', '11', '12']) {
    await takeBackup(paths, backups, { keep: 10, now: new Date(`2026-12-${day}T03:30:00Z`) })
  }
  mkdirSync(join(backups, '2026-12-13T03-30-00Z.partial'))
  writeFileSync(join(backups, 'à-moi.txt'), 'pas une sauvegarde')

  const done = await takeBackup(paths, backups, { keep: 2, now: new Date('2026-12-14T03:30:00Z') })
  assert.deepEqual(done.pruned, ['2026-12-10T03-30-00Z', '2026-12-11T03-30-00Z'])
  assert.deepEqual(await listBackups(backups), ['2026-12-12T03-30-00Z', '2026-12-14T03-30-00Z'])
  assert.ok(!existsSync(join(backups, '2026-12-13T03-30-00Z.partial')))
  assert.ok(existsSync(join(backups, 'à-moi.txt')))
  assert.deepEqual(await pruneBackups(backups, 5), [])
})

test('une sauvegarde abîmée ne touche pas à l’instance', async (t) => {
  const { paths, sqlite, backups } = await instance(t)
  const done = await takeBackup(paths, backups, { keep: 3 })
  sqlite.close()
  const { gzipSync } = await import('node:zlib')
  writeFileSync(join(done.dir, 'solera.db.gz'), gzipSync(Buffer.from('pas une base sqlite, mais assez longue pour un en-tête'.repeat(100))))

  await assert.rejects(restoreBackup(paths, done.dir))
  assert.equal(readFileSync(paths.secretKey, 'utf8'), 'clé-avant')
  assert.ok(!existsSync(`${paths.database}.restauration`))
  assert.deepEqual(readdirSync(join(paths.database, '..')).filter((n) => n.includes('avant-restauration')), [])
})

test('une restauration qui échoue à mi-chemin remet l’instance comme avant', async (t) => {
  const { paths, sqlite, backups } = await instance(t)
  mark(sqlite, 'sauvegardé')
  const done = await takeBackup(paths, backups, { keep: 3 })
  mark(sqlite, 'en place')
  writeFileSync(join(paths.memory, 'projects', 'p1', 'MEMORY.md'), 'en place\n')
  writeFileSync(paths.secretKey, 'clé-en-place')
  sqlite.close()
  // La dernière entrée ne peut pas se copier : un dossier là où un fichier est attendu.
  rmSync(join(done.dir, 'secrets', 'vapid.json'))
  mkdirSync(join(done.dir, 'secrets', 'vapid.json'))

  await assert.rejects(restoreBackup(paths, done.dir), /revenue à son état d'avant/)
  assert.deepEqual(marks(paths.database), ['en place', 'sauvegardé'])
  assert.equal(readFileSync(join(paths.memory, 'projects', 'p1', 'MEMORY.md'), 'utf8'), 'en place\n')
  assert.equal(readFileSync(paths.secretKey, 'utf8'), 'clé-en-place')
  assert.equal(readFileSync(paths.vapidKeys, 'utf8'), '{"publicKey":"a"}')
  assert.deepEqual(readdirSync(join(paths.database, '..')).filter((n) => n.includes('restauration')), [])
})

test('un manifeste tronqué est refusé avant de toucher à l’instance', async (t) => {
  const { paths, sqlite, backups } = await instance(t)
  const done = await takeBackup(paths, backups, { keep: 3 })
  sqlite.close()
  const manifest = join(done.dir, 'manifest.json')
  writeFileSync(manifest, readFileSync(manifest, 'utf8').slice(0, 30))
  await assert.rejects(restoreBackup(paths, done.dir), /manifest\.json est illisible/)

  writeFileSync(manifest, '{"createdAt": "hier"}')
  await assert.rejects(restoreBackup(paths, done.dir), /n'est pas un manifeste de sauvegarde/)
  assert.equal(readFileSync(paths.secretKey, 'utf8'), 'clé-avant')
})

test('deux passages ne se marchent pas dessus, et un verrou abandonné se reprend', async (t) => {
  const { paths, backups } = await instance(t)
  const first = takeBackup(paths, backups, { keep: 3, now: new Date('2026-12-14T03:30:00Z') })
  await assert.rejects(takeBackup(paths, backups, { keep: 3, now: new Date('2026-12-14T03:31:00Z') }), /déjà en cours/)
  await first
  assert.deepEqual(await listBackups(backups), ['2026-12-14T03-30-00Z'])
  assert.ok(!existsSync(join(backups, '.lock')))

  // Un passage tué en route : son pid n'existe plus.
  const dead = { host: hostname(), pid: 2 ** 22 + 1, since: new Date().toISOString() }
  writeFileSync(join(backups, '.lock'), JSON.stringify(dead))
  await takeBackup(paths, backups, { keep: 3, now: new Date('2026-12-15T03:30:00Z') })
  assert.equal((await listBackups(backups)).length, 2)
  assert.deepEqual(readdirSync(backups).filter((n) => n.startsWith('.lock')), [])

  // Un verrou vide, celui d'un passage qui vient de le créer : on ne le lui prend pas.
  writeFileSync(join(backups, '.lock'), '')
  mkdirSync(join(backups, '2026-12-16T03-30-00Z.partial'))
  await assert.rejects(takeBackup(paths, backups, { keep: 3, now: new Date('2026-12-16T03:31:00Z') }), /déjà en cours/)
  assert.ok(existsSync(join(backups, '2026-12-16T03-30-00Z.partial')))
  assert.ok(existsSync(join(backups, '.lock')))
})
