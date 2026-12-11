import { lstatSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { lstat, rm, rmdir } from 'node:fs/promises'

/** Les emplacements vides posés par les confinements ouverts de ce serveur, et combien chacun en tient. */
const held = new Map<string, number>()

/**
 * Pose un emplacement vide à `path`, pour le monter en lecture seule : un chemin absent
 * ne se monte pas, l'agent le créerait. Si un autre confinement de ce serveur l'a déjà
 * posé, on le tient avec lui : le premier qui se ferme ne le retire pas sous l'autre,
 * dont le montage tomberait avec lui.
 *
 * `adoptEmpty` : un emplacement vide déjà là est repris, pour les chemins où personne
 * d'autre que nous n'en pose (un dossier `.mcp.json`, un fichier `.git` vide) : celui
 * qu'a laissé un serveur mort sans fermer ses confinements part ainsi avec le suivant.
 *
 * Rend `path` quand on le tient, null s'il existait déjà sans être un emplacement, ou
 * s'il n'a pas pu être posé.
 */
export function holdPlaceholder(path: string, kind: 'file' | 'directory', adoptEmpty = false): string | null {
  const count = held.get(path)
  if (count === undefined) {
    try {
      if (kind === 'file') writeFileSync(path, '', { flag: 'wx' })
      else mkdirSync(path)
    } catch {
      if (!adoptEmpty || !isEmpty(path, kind)) return null
    }
  }
  held.set(path, (count ?? 0) + 1)
  return path
}

/** `path` est-il un fichier vide, ou un dossier vide, selon `kind` ? */
export function isEmpty(path: string, kind: 'file' | 'directory'): boolean {
  try {
    const stats = lstatSync(path)
    return kind === 'file' ? stats.isFile() && stats.size === 0 : stats.isDirectory() && readdirSync(path).length === 0
  } catch {
    return false
  }
}

/** `path` est-il un emplacement qu'un confinement ouvert tient ? */
export function isHeldPlaceholder(path: string): boolean {
  return held.has(path)
}

/** Relâche les emplacements d'un confinement qui se ferme. */
export async function releasePlaceholders(paths: readonly string[]): Promise<void> {
  for (const path of paths) await releasePlaceholder(path)
}

/**
 * Relâche un emplacement. Le dernier qui le tient le retire, s'il est resté vide : ce que
 * quelqu'un y a mis depuis n'est pas à nous.
 */
async function releasePlaceholder(path: string): Promise<void> {
  const count = held.get(path)
  if (count === undefined) return
  if (count > 1) {
    held.set(path, count - 1)
    return
  }
  held.delete(path)
  try {
    const stats = await lstat(path)
    if (stats.isFile() && stats.size === 0) await rm(path)
    // `rmdir` refuse un dossier qui n'est plus vide.
    else if (stats.isDirectory()) await rmdir(path)
  } catch {
    // Déjà parti, ou rempli depuis.
  }
}
