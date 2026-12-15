import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { openForeignDatabase, type SqliteHandle } from '@solera/db'

/**
 * Ce que la mise à jour intégrée sait des migrations, de part et d'autre de la bascule.
 *
 * Une nouvelle version migre la base à son premier démarrage, et l'ancienne ne sait pas
 * lire une base migrée plus loin qu'elle : un retour arrière qui remettrait l'ancienne
 * version sur cette base l'enverrait vers des colonnes inconnues. L'exécuteur compte
 * donc les migrations avant la bascule, et prend une sauvegarde si la nouvelle version
 * en apporte ; le chien de garde recompte au moment de revenir en arrière, pour savoir
 * s'il doit restaurer cette sauvegarde.
 */

/** Les migrations appliquées à la base ; 0 pour une base sans journal. */
export function appliedMigrations(databaseFile: string): number {
  if (!existsSync(databaseFile)) return 0
  const sqlite = openForeignDatabase(databaseFile)
  try {
    return migrationCount(sqlite)
  } finally {
    sqlite.close()
  }
}

/** Les migrations appliquées à une base ouverte ; 0 pour une base sans journal. */
export function migrationCount(sqlite: SqliteHandle): number {
  try {
    return (sqlite.prepare('SELECT count(*) AS n FROM __drizzle_migrations').get() as { n: number }).n
  } catch {
    return 0
  }
}

/**
 * Les migrations qu'une release embarque, d'après le journal Drizzle de son arbre
 * (`server/migrations`, voir `scripts/stage-runtime.mjs`). `null` si le journal manque ou
 * ne se lit pas : l'appelant doit alors supposer que la release migre.
 */
export function bundledMigrations(releaseDir: string): number | null {
  try {
    const journal = JSON.parse(readFileSync(join(releaseDir, 'server', 'migrations', 'meta', '_journal.json'), 'utf8')) as {
      entries?: unknown
    }
    return Array.isArray(journal.entries) ? journal.entries.length : null
  } catch {
    return null
  }
}
