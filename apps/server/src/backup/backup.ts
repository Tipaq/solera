import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { chmod, copyFile, cp, link, mkdir, open, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Worker } from 'node:worker_threads'
import { createGzip } from 'node:zlib'
import { z } from 'zod'
import type { Paths } from '../config.js'
import { errorMessage } from '../text.js'
import { CURRENT_VERSION } from '../update/version.js'

/**
 * Les sauvegardes de l'instance : la base, la mémoire des agents, et les deux clés que
 * rien ne régénère. Voir `docs/backup.md` et l'ADR 0005.
 *
 * Une sauvegarde est un dossier daté, `AAAA-MM-JJTHH-MM-SSZ`, qui n'apparaît sous ce nom
 * qu'une fois complet : il s'écrit sous `.partial` et se renomme à la fin. Un passage
 * tient le verrou `.lock` du dossier des sauvegardes du début à la fin : un dossier
 * `.partial` trouvé verrou en main est donc toujours un passage interrompu, qu'on efface.
 *
 *   solera.db.gz        la base, prise par VACUUM INTO puis compressée
 *   memory/             la mémoire des agents
 *   skill-library/      les skills écrites dans Solera
 *   secrets/secret.key  la clé des secrets chiffrés en base
 *   secrets/vapid.json  les clés du push : sans elles, chaque abonnement est à refaire
 *   manifest.json       la version qui l'a prise et ce qu'elle contient
 *
 * Les connexions des CLI (`*-accounts`, le HOME) n'y sont pas : elles se refont en se
 * reconnectant, et un jeton de rafraîchissement restauré a souvent déjà été remplacé.
 */

export type BackupPaths = Pick<Paths, 'database' | 'memory' | 'skillLibrary' | 'secretKey' | 'vapidKeys'>

/** L'entrée de la base dans une sauvegarde : prise à part, par `VACUUM INTO` puis gzip. */
export const DATABASE_ENTRY = 'solera.db.gz'

/**
 * Le reste de ce qu'une sauvegarde contient, la seule liste que la sauvegarde et la
 * restauration parcourent : `entry` est son chemin dans la sauvegarde, `path` sa place
 * dans l'instance. Ce qui manque à l'instance n'est pas sauvegardé, et ce qui manque à
 * la sauvegarde n'est pas restauré.
 */
export const BACKUP_ENTRIES: readonly { entry: string; kind: 'dir' | 'secret'; path: (paths: BackupPaths) => string }[] = [
  { entry: 'memory', kind: 'dir', path: (p) => p.memory },
  { entry: 'skill-library', kind: 'dir', path: (p) => p.skillLibrary },
  { entry: 'secrets/secret.key', kind: 'secret', path: (p) => p.secretKey },
  { entry: 'secrets/vapid.json', kind: 'secret', path: (p) => p.vapidKeys },
]

const manifestSchema = z.object({
  createdAt: z.string(),
  soleraVersion: z.string(),
  /** Taille de la base avant compression, pour juger de la place qu'une restauration demande. */
  databaseBytes: z.number(),
  contents: z.array(z.string()),
})

export type BackupManifest = z.infer<typeof manifestSchema>

/** Lit le `manifest.json` d'une sauvegarde, et dit en quoi il est illisible plutôt que de planter. */
export async function readManifest(file: string): Promise<BackupManifest> {
  let raw: unknown
  try {
    raw = JSON.parse(await readFile(file, 'utf8'))
  } catch (err) {
    throw new Error(`${file} est illisible : ${errorMessage(err)}`)
  }
  const parsed = manifestSchema.safeParse(raw)
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join('.')} ${issue.message}`)
    throw new Error(`${file} n'est pas un manifeste de sauvegarde : ${issues.join(', ')}`)
  }
  return parsed.data
}

export interface BackupResult {
  dir: string
  /** Taille du dossier écrit, base compressée comprise. */
  bytes: number
  pruned: string[]
}

const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z$/
const PARTIAL = '.partial'
const LOCK = '.lock'
/** Au-delà, un verrou est tenu pour abandonné : un passage dure des minutes. */
const LOCK_STALE_MS = 6 * 60 * 60 * 1000

/** Le nom du dossier d'une sauvegarde, triable comme une chaîne. */
export function backupStamp(at: Date): string {
  return at.toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/:/g, '-')
}

/** Les sauvegardes complètes de `root`, de la plus ancienne à la plus récente. */
export async function listBackups(root: string): Promise<string[]> {
  if (!existsSync(root)) return []
  const names = await readdir(root)
  return names.filter((name) => STAMP.test(name)).sort()
}

/**
 * Prend une sauvegarde dans `root`, puis n'y garde que les `keep` plus récentes.
 *
 * Peut tourner serveur en marche : la base est lue par une connexion à elle, dans une
 * seule transaction de lecture, que le mode WAL laisse cohabiter avec les écritures.
 */
export async function takeBackup(
  paths: BackupPaths,
  root: string,
  options: { keep: number; now?: Date },
): Promise<BackupResult> {
  const now = options.now ?? new Date()
  const name = backupStamp(now)
  const dir = join(root, name)
  if (existsSync(dir)) throw new Error(`La sauvegarde ${dir} existe déjà.`)

  await mkdir(root, { recursive: true })
  return withBackupLock(root, () => takeBackupLocked(paths, root, dir, now, options.keep))
}

async function takeBackupLocked(
  paths: BackupPaths,
  root: string,
  dir: string,
  now: Date,
  keep: number,
): Promise<BackupResult> {
  await removePartials(root)
  const partial = dir + PARTIAL
  // 0700 : le dossier porte la clé des secrets.
  await mkdir(partial, { mode: 0o700 })
  await chmod(partial, 0o700)

  try {
    const contents: string[] = []

    const raw = join(partial, 'solera.db')
    await flushingWhile(raw, snapshotDatabase(paths.database, raw))
    const databaseBytes = (await stat(raw)).size
    await flushingWhile(
      `${raw}.gz`,
      pipeline(createReadStream(raw), createGzip({ level: 6 }), createWriteStream(`${raw}.gz`)),
    )
    await unlink(raw)
    contents.push(DATABASE_ENTRY)

    await mkdir(join(partial, 'secrets'), { mode: 0o700 })
    for (const { entry, kind, path } of BACKUP_ENTRIES) {
      const from = path(paths)
      if (!existsSync(from)) continue
      await copyEntry(kind, from, join(partial, entry))
      contents.push(kind === 'dir' ? `${entry}/` : entry)
    }

    const manifest: BackupManifest = {
      createdAt: now.toISOString(),
      soleraVersion: CURRENT_VERSION,
      databaseBytes,
      contents,
    }
    await writeFile(join(partial, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
    await rename(partial, dir)
  } catch (err) {
    await rm(partial, { recursive: true, force: true })
    throw err
  }

  const pruned = await pruneBackups(root, keep)
  return { dir, bytes: await sizeOf(dir), pruned }
}

/** Copie une entrée de `BACKUP_ENTRIES`, dans un sens ou dans l'autre ; un secret reste en 0600. */
export async function copyEntry(kind: 'dir' | 'secret', from: string, to: string): Promise<void> {
  if (kind === 'dir') {
    await cp(from, to, { recursive: true, preserveTimestamps: true })
  } else {
    await copyFile(from, to)
    await chmod(to, 0o600)
  }
}

/** Efface les sauvegardes au-delà des `keep` plus récentes, et rend leurs noms. */
export async function pruneBackups(root: string, keep: number): Promise<string[]> {
  const all = await listBackups(root)
  const stale = all.slice(0, Math.max(0, all.length - keep))
  for (const name of stale) await rm(join(root, name), { recursive: true, force: true })
  return stale
}

/**
 * Tient le verrou `.lock` de `root` le temps de `work`. Sans lui, un `backup.js` lancé
 * pendant le passage de la nuit effaçait son `.partial`, et l'autre échouait.
 *
 * Le verrou porte la machine, le pid et l'heure de celui qui le tient. Il naît complet :
 * écrit à part, puis lié sous son nom, ce qui échoue s'il existe déjà. Celui d'un
 * processus mort sur cette machine, ou pris il y a plus de six heures, est repris ; un
 * verrou illisible compte par son âge sur le disque.
 */
export async function withBackupLock<T>(root: string, work: () => Promise<T>): Promise<T> {
  const file = join(root, LOCK)
  const mine: LockHolder = { host: hostname(), pid: process.pid, since: new Date().toISOString() }
  for (let attempt = 0; !(await tryLock(file, mine)); attempt++) {
    const other = await readLock(file)
    if (other === 'gone') continue
    if (attempt > 2 || !isStale(other)) {
      const who = other.holder ? `pid ${other.holder.pid} sur ${other.holder.host}, depuis ${other.holder.since}` : file
      throw new Error(`Une sauvegarde est déjà en cours dans ${root} (${who}).`)
    }
    await takeOver(file)
  }
  try {
    return await work()
  } finally {
    // Seulement s'il est encore à nous : un autre a pu le reprendre, nous croyant morts.
    const still = await readLock(file)
    if (still !== 'gone' && still.holder?.pid === mine.pid && still.holder.since === mine.since) {
      await rm(file, { force: true })
    }
  }
}

interface LockHolder {
  host: string
  pid: number
  since: string
}

/** Ce que porte le verrou en place ; `holder` est `null` s'il est illisible. */
interface LockState {
  holder: LockHolder | null
  mtimeMs: number
}

async function tryLock(file: string, mine: LockHolder): Promise<boolean> {
  const tmp = `${file}.${process.pid}.${randomUUID()}`
  await writeFile(tmp, JSON.stringify(mine))
  try {
    await link(tmp, file)
    return true
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw new Error(`Impossible de prendre le verrou ${file} : ${errorMessage(err)}`)
  } finally {
    await rm(tmp, { force: true })
  }
}

async function readLock(file: string): Promise<LockState | 'gone'> {
  let mtimeMs: number
  let text: string
  try {
    mtimeMs = (await stat(file)).mtimeMs
    text = await readFile(file, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'gone'
    throw err
  }
  try {
    const raw = JSON.parse(text) as Partial<LockHolder>
    if (typeof raw.host === 'string' && typeof raw.pid === 'number' && typeof raw.since === 'string') {
      return { holder: raw as LockHolder, mtimeMs }
    }
  } catch {
    // Illisible : on en juge par son âge.
  }
  return { holder: null, mtimeMs }
}

function isStale({ holder, mtimeMs }: LockState): boolean {
  const since = holder ? Date.parse(holder.since) : mtimeMs
  // L'âge vaut aussi pour cette machine : un conteneur relancé reprend souvent le même pid.
  if (Number.isNaN(since) || Date.now() - since > LOCK_STALE_MS) return true
  if (!holder || holder.host !== hostname()) return false
  try {
    process.kill(holder.pid, 0)
    return false
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

/**
 * Écarte un verrou jugé abandonné, par un renommage plutôt qu'un effacement : de deux
 * preneurs, un seul l'obtient. Si ce qui a été écarté est en fait le verrou tout neuf
 * d'un autre preneur, il est remis en place.
 */
async function takeOver(file: string): Promise<void> {
  const aside = `${file}.abandonne.${randomUUID()}`
  try {
    await rename(file, aside)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
    throw err
  }
  try {
    const moved = await readLock(aside)
    if (moved !== 'gone' && !isStale(moved)) await link(aside, file).catch(() => {})
  } finally {
    await rm(aside, { force: true })
  }
}

async function removePartials(root: string): Promise<void> {
  for (const name of await readdir(root)) {
    if (name.endsWith(PARTIAL) && STAMP.test(name.slice(0, -PARTIAL.length))) {
      await rm(join(root, name), { recursive: true, force: true })
    }
  }
}

async function sizeOf(path: string): Promise<number> {
  const info = await stat(path)
  if (!info.isDirectory()) return info.size
  let total = 0
  for (const name of await readdir(path)) total += await sizeOf(join(path, name))
  return total
}

/**
 * Vide sur disque, toutes les deux secondes, ce que `work` écrit dans `file`.
 *
 * Le cache disque compte dans la limite mémoire d'un conteneur, et des pages sales ne
 * se rendent qu'une fois écrites : copier une base de 2,5 Go a mené le pod de Solera à
 * 7,49 Go sur 7,52, une session ayant dû lancer `sync` en boucle pour s'en sortir.
 * Vider le seul fichier écrit suffit, sans toucher au reste de la machine.
 */
export async function flushingWhile<T>(file: string, work: Promise<T>): Promise<T> {
  let flushing: Promise<void> = Promise.resolve()
  const timer = setInterval(() => {
    flushing = flushing.then(async () => {
      const handle = await open(file, 'r').catch(() => null)
      if (!handle) return
      await handle.datasync().catch(() => {})
      await handle.close()
    })
  }, 2000)
  try {
    return await work
  } finally {
    clearInterval(timer)
    await flushing
  }
}

/**
 * Le code du worker, en CommonJS évalué : il ne dépend ainsi d'aucun fichier à côté du
 * bundle, ce module étant embarqué à la fois dans `main.js` et dans `cli/backup.js`.
 * Le pilote lui arrive par son chemin résolu ici.
 */
const SNAPSHOT_WORKER = `
const { workerData } = require('node:worker_threads')
const Database = require(workerData.driver)
const source = new Database(workerData.source, { fileMustExist: true })
try {
  source.pragma('busy_timeout = 5000')
  source.prepare('VACUUM INTO ?').run(workerData.target)
} finally {
  source.close()
}
const copy = new Database(workerData.target, { readonly: true, fileMustExist: true })
try {
  const verdict = copy.pragma('quick_check', { simple: true })
  if (verdict !== 'ok') throw new Error('quick_check de la copie : ' + verdict)
} finally {
  copy.close()
}
`

/**
 * Copie cohérente de la base par `VACUUM INTO`, vérifiée par `quick_check`.
 *
 * Dans un worker : sur une base de plusieurs Go, l'appel est synchrone et tiendrait la
 * boucle d'événements du serveur une minute entière. Le worker a sa propre connexion,
 * dont la transaction de lecture voit la base telle qu'elle était à son début.
 */
export function snapshotDatabase(source: string, target: string): Promise<void> {
  const driver = createRequire(import.meta.url).resolve('better-sqlite3')
  return new Promise((resolve, reject) => {
    const worker = new Worker(SNAPSHOT_WORKER, { eval: true, workerData: { driver, source, target } })
    let failed = false
    worker.once('error', (err) => {
      failed = true
      reject(err)
    })
    worker.once('exit', (code) => {
      if (failed) return
      if (code === 0) resolve()
      else reject(new Error(`La copie de la base s'est arrêtée (code ${code}).`))
    })
  })
}
