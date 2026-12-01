import { useSyncExternalStore } from 'react'
import type { ArtifactDto } from '@solera/protocol'
import { setPanelOpen, setPanelTab } from './panel'

/**
 * La vue *Artefact* du panneau : le fichier que l'agent a livré et qu'on ouvre depuis
 * le fil, par portée. Hors de React et non persistée, comme la vue *Web* : c'est le fil
 * qui ouvre, le panneau qui montre. Elle ne dépend d'aucun dossier : un fil libre
 * livre des fichiers comme un autre.
 */

const byScope = new Map<string, ArtifactDto>()
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useArtifactPane(scope: string): ArtifactDto | null {
  return useSyncExternalStore(subscribe, () => byScope.get(scope) ?? null, () => null)
}

/** Ouvre l'artefact dans le panneau, que l'écran soit large (onglet) ou étroit (plein écran). */
export function openArtifact(scope: string, artifact: ArtifactDto): void {
  byScope.set(scope, artifact)
  setPanelTab('artifact')
  setPanelOpen(true)
  emit()
}

export function closeArtifact(scope: string): void {
  if (!byScope.delete(scope)) return
  setPanelTab('files')
  emit()
}

/** Ce qui se lit comme du texte dans la vue ; le reste se télécharge. */
export function isTextArtifact(artifact: Pick<ArtifactDto, 'mimeType'>): boolean {
  return /^text\/|^application\/(json|xml|x-yaml|yaml)$|\+(json|xml)$/.test(artifact.mimeType)
}
