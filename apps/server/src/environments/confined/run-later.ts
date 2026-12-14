import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { MACHINE_WORKSPACE_ENVIRONMENT } from '@solera/protocol'
import { EnvironmentUnavailableError } from '../provider.js'
import { realPathOf } from './paths.js'
import { holdPlaceholder } from './placeholders.js'

/**
 * Ce que l'hôte exécute plus tard depuis un dossier de travail, hors de tout bac à
 * sable : les tâches et lanceurs de VS Code et de JetBrains, les hooks et serveurs MCP
 * de Claude, le dev container que Solera ou un éditeur démarrera, les sous-modules que
 * git ira chercher. La liste de srt (sandbox-runtime), plus `.devcontainer.json`.
 */
const RUN_LATER_DIRS = ['.vscode', '.idea', '.claude', '.devcontainer']
/** Des fichiers : un dossier vide à leur nom ne peut être qu'un emplacement de Solera. */
const RUN_LATER_FILES = ['.devcontainer.json', '.mcp.json', '.gitmodules']

/** Ce qu'un dossier de travail protège de ce que l'hôte exécutera plus tard. */
export interface RunLaterMounts {
  /** En lecture seule à l'intérieur du dossier de travail. */
  protected: string[]
  /** Les emplacements posés pour ce confinement, à relâcher à sa fermeture. */
  placeholders: string[]
}

/**
 * Les chemins exécutés plus tard à la racine de `dir`, en lecture seule. Un chemin
 * absent reçoit un dossier vide, qu'on peut monter : git ne voit pas un dossier vide,
 * il ne finit donc ni dans `git status` ni dans un commit, et Solera ne prend pas un
 * `.devcontainer.json` vide pour une configuration. Celui d'un fichier, laissé par un
 * serveur mort, est repris et part avec ce confinement.
 */
export function runLaterMounts(dir: string): RunLaterMounts {
  const mounts: RunLaterMounts = { protected: [], placeholders: [] }
  for (const name of [...RUN_LATER_DIRS, ...RUN_LATER_FILES]) {
    const path = join(dir, name)
    const placeholder = holdPlaceholder(path, 'directory', RUN_LATER_FILES.includes(name))
    if (placeholder) mounts.placeholders.push(placeholder)
    const real = placeholder ?? realPathOf(path)
    if (real) mounts.protected.push(real)
  }
  return mounts
}

/**
 * Refuse un dossier de travail dont un chemin exécuté plus tard est un lien symbolique :
 * monté en lecture seule, c'est sa cible qui le serait, et l'agent remplacerait le lien
 * lui-même par un dossier à lui.
 */
export function assertNoRunLaterLink(dir: string): void {
  for (const name of [...RUN_LATER_DIRS, ...RUN_LATER_FILES]) {
    let link: boolean
    try {
      link = lstatSync(join(dir, name)).isSymbolicLink()
    } catch {
      continue
    }
    if (!link) continue
    throw new EnvironmentUnavailableError(MACHINE_WORKSPACE_ENVIRONMENT, `${name} is a symbolic link: a confined session cannot protect it.`, {
      code: 'confinement_run_later_link',
      params: { path: name },
    })
  }
}
