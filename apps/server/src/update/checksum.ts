import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'

/**
 * Somme attendue pour `name` dans un fichier SHA256SUMS, tel que `sha256sum *.tar.gz`
 * l'écrit dans le workflow de release : `<64 hex>  <nom>`, ou `<64 hex> *<nom>` en mode
 * binaire. null si le nom n'y figure pas.
 */
export function expectedSha256(sums: string, name: string): string | null {
  for (const line of sums.split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{64}) [ *](.+)$/.exec(line.trim())
    if (match && match[2] === name) return match[1]!.toLowerCase()
  }
  return null
}

export async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256')
  await pipeline(createReadStream(path), hash)
  return hash.digest('hex')
}

/**
 * Vérifie l'archive téléchargée `path`, publiée sous le nom `name`, contre le contenu
 * du SHA256SUMS de sa release. Lève une erreur si le nom manque ou si la somme diffère :
 * dans les deux cas, rien de l'archive ne doit être déballé.
 */
export async function verifyArchive(path: string, name: string, sums: string): Promise<void> {
  const expected = expectedSha256(sums, name)
  if (!expected) throw new Error(`${name} absente du SHA256SUMS de la release`)
  const actual = await sha256File(path)
  if (actual !== expected) {
    throw new Error(`somme de contrôle de ${name} incorrecte (attendue ${expected}, obtenue ${actual})`)
  }
}
