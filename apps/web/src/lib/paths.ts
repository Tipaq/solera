/**
 * Le nom d'un fichier ou d'un dossier : ce qui suit le dernier `/`. Un chemin qui finit
 * par un séparateur, ou qui n'a rien après, se rend tel quel plutôt qu'en chaîne vide.
 */
export function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1) || path
}
