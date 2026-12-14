import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { chmod, copyFile, cp, readFile, rename, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'
import Database from 'better-sqlite3'
import { backupStamp, type BackupManifest, type BackupPaths } from './backup.js'

export interface RestoreResult {
  manifest: BackupManifest
  /** Ce qui était en place, renommé à côté plutôt qu'effacé : c'est le retour arrière. */
  setAside: string[]
}

/**
 * Remet une sauvegarde de `takeBackup` à la place des données de l'instance.
 *
 * **Serveur arrêté** : il tient la base ouverte et réécrirait derrière. Rien n'est
 * effacé : ce qui est remplacé est renommé `<nom>.avant-restauration-<date>`. La base
 * est décompressée et vérifiée avant de toucher à quoi que ce soit, pour qu'une
 * sauvegarde abîmée ne laisse pas l'instance à moitié remplacée.
 */
export async function restoreBackup(
  paths: BackupPaths,
  backupDir: string,
  options: { now?: Date } = {},
): Promise<RestoreResult> {
  const manifestFile = join(backupDir, 'manifest.json')
  const archive = join(backupDir, 'solera.db.gz')
  if (!existsSync(manifestFile) || !existsSync(archive)) {
    throw new Error(`${backupDir} n'est pas une sauvegarde complète (manifest.json et solera.db.gz attendus).`)
  }
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8')) as BackupManifest
  const suffix = `.avant-restauration-${backupStamp(options.now ?? new Date())}`
  const setAside: string[] = []
  const putAside = async (path: string) => {
    if (!existsSync(path)) return
    await rename(path, path + suffix)
    setAside.push(path + suffix)
  }

  const incoming = `${paths.database}.restauration`
  await rm(incoming, { force: true })
  await pipeline(createReadStream(archive), createGunzip(), createWriteStream(incoming))
  try {
    checkDatabase(incoming)
  } catch (err) {
    await rm(incoming, { force: true })
    throw err
  }

  // La base avec son WAL et son index partagé, renommés du même suffixe : le WAL porte
  // les dernières écritures, et SQLite ne le relit qu'à côté de sa base.
  for (const ext of ['', '-wal', '-shm']) await putAside(paths.database + ext)
  await rename(incoming, paths.database)

  for (const [name, target] of [
    ['memory', paths.memory],
    ['skill-library', paths.skillLibrary],
  ] as const) {
    const from = join(backupDir, name)
    if (!existsSync(from)) continue
    await putAside(target)
    await cp(from, target, { recursive: true, preserveTimestamps: true })
  }

  for (const target of [paths.secretKey, paths.vapidKeys]) {
    const from = join(backupDir, 'secrets', basename(target))
    if (!existsSync(from)) continue
    await putAside(target)
    await copyFile(from, target)
    await chmod(target, 0o600)
  }

  return { manifest, setAside }
}

function checkDatabase(file: string): void {
  const db = new Database(file, { readonly: true, fileMustExist: true })
  try {
    const verdict = db.pragma('quick_check', { simple: true })
    if (verdict !== 'ok') throw new Error(`La base de la sauvegarde est abîmée (quick_check : ${String(verdict)}).`)
  } finally {
    db.close()
  }
}
