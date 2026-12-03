/**
 * Le nom d'un fichier ou d'un dossier : ce qui suit le dernier `/`. Le séparateur final
 * d'un dossier (`a/b/`) ne compte pas, et un chemin sans nom (`/`) se rend tel quel
 * plutôt qu'en chaîne vide.
 */
export function baseName(path: string): string {
  return splitPath(path).name || path
}

/**
 * Un chemin découpé en dossier et nom : `a/b/c.ts` → `{ dir: 'a/b', name: 'c.ts' }`. Le
 * dossier est vide à la racine et ne garde pas son séparateur final, à remettre à
 * l'affichage.
 */
export function splitPath(path: string): { dir: string; name: string } {
  const trimmed = path.endsWith('/') ? path.replace(/\/+$/, '') : path
  const at = trimmed.lastIndexOf('/')
  return { dir: at === -1 ? '' : trimmed.slice(0, at), name: trimmed.slice(at + 1) }
}
