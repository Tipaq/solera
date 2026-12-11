import { join } from 'node:path'
import { realPathOf } from './paths.js'
import { holdPlaceholder } from './placeholders.js'

/**
 * Ce que l'hôte exécute plus tard depuis un dossier de travail, hors de tout bac à
 * sable : les tâches et lanceurs de VS Code et de JetBrains, les hooks et serveurs MCP
 * de Claude, le dev container que Solera ou un éditeur démarrera, les sous-modules que
 * git ira chercher. La liste de srt (sandbox-runtime), plus `.devcontainer.json`.
 */
const RUN_LATER = ['.vscode', '.idea', '.claude', '.devcontainer', '.devcontainer.json', '.mcp.json', '.gitmodules']

/** Ce qu'un dossier de travail protège de ce que l'hôte exécutera plus tard. */
export interface RunLaterMounts {
  /** En lecture seule à l'intérieur du dossier de travail. */
  protected: string[]
  /** Les emplacements posés pour ce confinement, à relâcher à sa fermeture. */
  placeholders: string[]
}

/**
 * Les chemins de `RUN_LATER` à la racine de `dir`, en lecture seule. Un chemin absent
 * reçoit un dossier vide, qu'on peut monter : git ne voit pas un dossier vide, il ne
 * finit donc ni dans `git status` ni dans un commit, et Solera ne prend pas un
 * `.devcontainer.json` vide pour une configuration.
 *
 * Un lien symbolique est protégé par sa cible : celle d'un lien qui ne mène nulle part,
 * ou hors des dossiers inscriptibles, ne l'est pas, et le lien lui-même reste remplaçable.
 */
export function runLaterMounts(dir: string): RunLaterMounts {
  const mounts: RunLaterMounts = { protected: [], placeholders: [] }
  for (const name of RUN_LATER) {
    const path = join(dir, name)
    const placeholder = holdPlaceholder(path, 'directory')
    if (placeholder) mounts.placeholders.push(placeholder)
    const real = placeholder ?? realPathOf(path)
    if (real) mounts.protected.push(real)
  }
  return mounts
}
