import { posix } from 'node:path'
import { eq } from 'drizzle-orm'
import { appSettings, type Db } from '@solera/db'
import { HttpError } from '../http/errors.js'
import { parseVersion } from '../update/version.js'
import type { SkillSources } from './sources.js'
import type { SkillLibrary } from './store.js'

/**
 * Les skills écrits pour Solera, livrés par le dossier `skills/` de son dépôt et posés
 * en source préconfigurée par la migration 0080.
 */
export const SOLERA_SKILLS_SOURCE_ID = 'builtin:solera-skills'

/** Posé une fois l'installation d'office faite, pour qu'un skill désinstallé ne revienne pas. */
const MARKER = 'solera_skills_installed'

/** Un skill du même nom dans la bibliothèque : celui de l'instance reste. */
const NAME_CONFLICTS = new Set(['skill_name_taken', 'skill_directory_exists'])

/**
 * Le tag d'où lire les skills de Solera : celui de la version installée, pour qu'un skill
 * ne cite pas un outil MCP que la release qui tourne n'a pas encore. Une version
 * construite hors tag (`0.20.0-3-g1a2b3c4`) lit le tag dont elle part. Null pour une
 * version qui n'en a pas (`dev`) : la branche par défaut.
 */
export function versionRef(version: string): string | null {
  const parsed = parseVersion(version)
  return parsed ? `v${parsed.join('.')}` : null
}

/**
 * Installation d'office des skills de Solera dans la bibliothèque globale, au premier
 * démarrage qui connaît leur source. Rend les noms installés.
 *
 * Une seule fois : ensuite, ils se désinstallent comme les autres et ne reviennent pas.
 * Seuls les skills rangés directement sous le dossier de la source sont installés ; ceux
 * d'un sous-dossier (`skills/extras/<nom>`) restent proposés dans le catalogue. Un clone
 * raté ne pose pas la marque : le démarrage suivant réessaie.
 */
export async function installSoleraSkills(db: Db, sources: SkillSources, library: SkillLibrary): Promise<string[]> {
  if (db.select().from(appSettings).where(eq(appSettings.key, MARKER)).get()) return renameSoleraSkills(sources, library)

  const installed: string[] = []
  const source = sources.list().find((row) => row.id === SOLERA_SKILLS_SOURCE_ID)
  if (source?.enabled) {
    // Le dépôt est public : aucun identifiant git à prêter.
    const row = await sources.refresh(source, {})
    for (const entry of sources.entries(row)) {
      if (entry.problem || posix.dirname(entry.path) !== (row.subpath ?? '.')) continue
      try {
        library.install(sources.files(row, entry.path), { scope: 'global', projectId: null }, null, {
          sourceId: row.id,
          path: entry.path,
          commit: row.lastCommit!,
          hash: entry.hash,
        })
        installed.push(entry.name)
      } catch (err) {
        if (!(err instanceof HttpError && NAME_CONFLICTS.has(err.code))) throw err
      }
    }
  }
  db.insert(appSettings).values({ key: MARKER, value: '1', updatedAt: Date.now() }).run()
  return installed
}

/**
 * Les skills de Solera renommés, l'ancien nom vers le nouveau (#453 : noms en anglais).
 * L'installation d'office ne se faisant qu'une fois, une instance qui a l'ancien le
 * garderait sans cela.
 */
export const RENAMED_SOLERA_SKILLS: Readonly<Record<string, string>> = {
  'affiner-un-jalon': 'prepare-card',
  'ranger-une-idee': 'file-idea',
}

/**
 * Remplace un skill installé depuis la source de Solera sous un ancien nom par le
 * nouveau, désactivé s'il l'était. Rend les nouveaux noms.
 *
 * Seuls les skills venus de la source sont touchés : un homonyme écrit sur l'instance
 * reste le sien. Tant que le tag lu n'a pas le nouveau nom, ou qu'un skill de
 * l'instance le porte déjà, l'ancien reste. Rien à faire, rien à cloner.
 */
async function renameSoleraSkills(sources: SkillSources, library: SkillLibrary): Promise<string[]> {
  const stale = library
    .installedFrom(SOLERA_SKILLS_SOURCE_ID)
    .filter((row) => row.scope === 'global' && RENAMED_SOLERA_SKILLS[row.name] !== undefined)
  const source = sources.list().find((row) => row.id === SOLERA_SKILLS_SOURCE_ID)
  if (stale.length === 0 || !source?.enabled) return []

  const row = await sources.refresh(source, {})
  const entries = sources.entries(row).filter((entry) => !entry.problem && posix.dirname(entry.path) === (row.subpath ?? '.'))
  const renamed: string[] = []
  for (const old of stale) {
    const entry = entries.find((candidate) => candidate.name === RENAMED_SOLERA_SKILLS[old.name])
    if (!entry) continue
    try {
      const installed = library.install(sources.files(row, entry.path), { scope: 'global', projectId: null }, null, {
        sourceId: row.id,
        path: entry.path,
        commit: row.lastCommit!,
        hash: entry.hash,
      })
      if (!old.enabled) library.update(library.row(installed.id), { enabled: false })
    } catch (err) {
      if (err instanceof HttpError && NAME_CONFLICTS.has(err.code)) continue
      throw err
    }
    library.remove(old)
    renamed.push(entry.name)
  }
  return renamed
}
