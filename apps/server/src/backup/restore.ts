import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { chmod, copyFile, cp, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'
import { openForeignDatabase } from '@solera/db'
import {
  BACKUP_ENTRIES,
  backupStamp,
  DATABASE_ENTRY,
  flushingWhile,
  readManifest,
  type BackupManifest,
  type BackupPaths,
} from './backup.js'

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
 * sauvegarde abîmée ne laisse pas l'instance à moitié remplacée ; et si une étape
 * échoue ensuite, ce qui a été remis est retiré et ce qui a été mis de côté reprend sa
 * place.
 */
export async function restoreBackup(
  paths: BackupPaths,
  backupDir: string,
  options: { now?: Date } = {},
): Promise<RestoreResult> {
  const manifestFile = join(backupDir, 'manifest.json')
  const archive = join(backupDir, DATABASE_ENTRY)
  if (!existsSync(manifestFile) || !existsSync(archive)) {
    throw new Error(`${backupDir} n'est pas une sauvegarde complète (manifest.json et ${DATABASE_ENTRY} attendus).`)
  }
  const manifest = await readManifest(manifestFile)
  const suffix = `.avant-restauration-${backupStamp(options.now ?? new Date())}`

  const incoming = `${paths.database}.restauration`
  await rm(incoming, { force: true })
  try {
    // Le cache disque compte dans la limite mémoire d'un pod : voir `flushingWhile`.
    await flushingWhile(incoming, pipeline(createReadStream(archive), createGunzip(), createWriteStream(incoming)))
    checkDatabase(incoming)
  } catch (err) {
    await rm(incoming, { force: true })
    throw err
  }

  // Chaque chemin touché, dans l'ordre, avec ce qui l'occupait avant : de quoi défaire.
  const replaced: Replaced[] = []
  const replace = async (target: string, put: () => Promise<void>) => {
    const aside = existsSync(target) ? target + suffix : null
    if (aside) await rename(target, aside)
    replaced.push({ target, aside })
    await put()
  }

  try {
    // La base avec son WAL et son index partagé, renommés du même suffixe : le WAL porte
    // les dernières écritures, et SQLite ne le relit qu'à côté de sa base.
    await replace(`${paths.database}-wal`, async () => {})
    await replace(`${paths.database}-shm`, async () => {})
    await replace(paths.database, () => rename(incoming, paths.database))

    for (const { entry, kind, path } of BACKUP_ENTRIES) {
      const from = join(backupDir, entry)
      if (!existsSync(from)) continue
      const target = path(paths)
      await replace(target, async () => {
        if (kind === 'dir') {
          await cp(from, target, { recursive: true, preserveTimestamps: true })
        } else {
          await copyFile(from, target)
          await chmod(target, 0o600)
        }
      })
    }
  } catch (err) {
    await rm(incoming, { force: true })
    throw await rollBack(replaced, err)
  }

  return { manifest, setAside: replaced.flatMap(({ aside }) => (aside ? [aside] : [])) }
}

interface Replaced {
  target: string
  /** Où ce qui l'occupait a été mis de côté, `null` s'il était libre. */
  aside: string | null
}

/**
 * Défait une restauration interrompue, du dernier chemin touché au premier, et rend
 * l'erreur à remonter : si le retour arrière échoue lui aussi, elle liste ce qui reste
 * mis de côté, pour le remettre à la main.
 */
async function rollBack(replaced: Replaced[], cause: unknown): Promise<Error> {
  const reason = cause instanceof Error ? cause.message : String(cause)
  const left: string[] = []
  let failure: unknown = null
  for (const { target, aside } of [...replaced].reverse()) {
    try {
      await rm(target, { recursive: true, force: true })
      if (aside) await rename(aside, target)
    } catch (err) {
      failure ??= err
      if (aside) left.push(`${aside} → ${target}`)
    }
  }
  if (failure === null) {
    return new Error(`La restauration a échoué : ${reason}. L'instance est revenue à son état d'avant.`, { cause })
  }
  const detail = failure instanceof Error ? failure.message : String(failure)
  return new Error(
    `La restauration a échoué : ${reason}. Le retour arrière aussi (${detail}) : ` +
      `remets à la main, service arrêté, ce qui a été mis de côté :\n${left.map((line) => `  ${line}`).join('\n')}`,
    { cause },
  )
}

function checkDatabase(file: string): void {
  const db = openForeignDatabase(file)
  try {
    const verdict = db.pragma('quick_check', { simple: true })
    if (verdict !== 'ok') throw new Error(`La base de la sauvegarde est abîmée (quick_check : ${String(verdict)}).`)
  } finally {
    db.close()
  }
}
