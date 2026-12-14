import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { chmod, copyFile, cp, mkdir, open, readdir, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Worker } from 'node:worker_threads'
import { createGzip } from 'node:zlib'
import type { Paths } from '../config.js'
import { CURRENT_VERSION } from '../update/version.js'

/**
 * Les sauvegardes de l'instance : la base, la mémoire des agents, et les deux clés que
 * rien ne régénère. Voir `docs/backup.md` et l'ADR 0005.
 *
 * Une sauvegarde est un dossier daté, `AAAA-MM-JJTHH-MM-SSZ`, qui n'apparaît sous ce nom
 * qu'une fois complet : il s'écrit sous `.partial` et se renomme à la fin. Un dossier
 * `.partial` est donc toujours un passage interrompu, que le suivant efface.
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

export interface BackupManifest {
  createdAt: string
  soleraVersion: string
  /** Taille de la base avant compression, pour juger de la place qu'une restauration demande. */
  databaseBytes: number
  contents: string[]
}

export interface BackupResult {
  dir: string
  /** Taille du dossier écrit, base compressée comprise. */
  bytes: number
  pruned: string[]
}

const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z$/
const PARTIAL = '.partial'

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
    contents.push('solera.db.gz')

    for (const [from, to] of [
      [paths.memory, 'memory'],
      [paths.skillLibrary, 'skill-library'],
    ] as const) {
      if (!existsSync(from)) continue
      await cp(from, join(partial, to), { recursive: true, preserveTimestamps: true })
      contents.push(`${to}/`)
    }

    const secrets = join(partial, 'secrets')
    await mkdir(secrets, { mode: 0o700 })
    for (const file of [paths.secretKey, paths.vapidKeys]) {
      if (!existsSync(file)) continue
      const target = join(secrets, basename(file))
      await copyFile(file, target)
      await chmod(target, 0o600)
      contents.push(`secrets/${basename(file)}`)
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

  const pruned = await pruneBackups(root, options.keep)
  return { dir, bytes: await sizeOf(dir), pruned }
}

/** Efface les sauvegardes au-delà des `keep` plus récentes, et rend leurs noms. */
export async function pruneBackups(root: string, keep: number): Promise<string[]> {
  const all = await listBackups(root)
  const stale = all.slice(0, Math.max(0, all.length - keep))
  for (const name of stale) await rm(join(root, name), { recursive: true, force: true })
  return stale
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
async function flushingWhile<T>(file: string, work: Promise<T>): Promise<T> {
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
