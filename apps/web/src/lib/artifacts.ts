import type { ArtifactDto } from '@solera/protocol'
import { outputText } from './tool-payload'

/**
 * L'artefact que `share_artifact` rend dans sa réponse, lu sans rien présumer : le
 * journal le garde tel que l'outil l'a écrit, et un autre outil ou une version plus
 * ancienne ne doit pas casser le fil.
 */
export function artifactOf(output: unknown): ArtifactDto | null {
  const raw = outputText(output)
  if (!raw) return null
  try {
    const artifact = (JSON.parse(raw) as { artifact?: Partial<ArtifactDto> }).artifact
    if (!artifact || typeof artifact.url !== 'string' || typeof artifact.filename !== 'string') return null
    return {
      id: String(artifact.id ?? artifact.url),
      filename: artifact.filename,
      mimeType: String(artifact.mimeType ?? 'application/octet-stream'),
      sizeBytes: Number(artifact.sizeBytes ?? 0),
      caption: artifact.caption ?? null,
      createdAt: Number(artifact.createdAt ?? 0),
      version: Number(artifact.version ?? 1),
      url: artifact.url,
    }
  } catch {
    return null
  }
}

const INLINE_IMAGES = /^image\/(png|jpeg|gif|webp)$/

export function isImageArtifact(artifact: Pick<ArtifactDto, 'mimeType'>): boolean {
  return INLINE_IMAGES.test(artifact.mimeType)
}

async function artifactBlob(artifact: ArtifactDto): Promise<Blob> {
  const response = await fetch(artifact.url, { credentials: 'same-origin' })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return response.blob()
}

/** Enregistre le fichier : un téléchargement, sur téléphone comme sur ordinateur. */
export async function downloadArtifact(artifact: ArtifactDto): Promise<void> {
  const href = URL.createObjectURL(await artifactBlob(artifact))
  const link = document.createElement('a')
  link.href = href
  link.download = artifact.filename
  link.click()
  URL.revokeObjectURL(href)
}

/** Vrai quand le navigateur offre une feuille de partage pour des fichiers. */
export function canShareFiles(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.canShare === 'function'
}

/**
 * Ouvre la feuille de partage de l'appareil avec le fichier. Fermer la feuille n'est
 * pas un échec ; un appareil qui refuse ce type de fichier, si.
 */
export async function shareArtifact(artifact: ArtifactDto): Promise<void> {
  const file = new File([await artifactBlob(artifact)], artifact.filename, { type: artifact.mimeType })
  if (!navigator.canShare({ files: [file] })) throw new Error('share_unsupported')
  try {
    await navigator.share({ files: [file], title: artifact.filename })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return
    throw error
  }
}

/** Les versions livrées sous le même nom dans le même fil, la plus ancienne d'abord. */
export async function fetchArtifactVersions(id: string): Promise<ArtifactDto[]> {
  const response = await fetch(`/api/artifacts/${encodeURIComponent(id)}/versions`, { credentials: 'same-origin' })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return (await response.json()) as ArtifactDto[]
}
