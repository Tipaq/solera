import { useCallback, useSyncExternalStore } from 'react'
import { readJson, storage } from './storage'

export interface ComposerCardDraft {
  title: string
  description: string
}

export interface CardNoteDraft {
  body: string
}

/** Un magasin par saisie ; cartes et notes ne s’effacent pas entre elles. */
function createDraftStore<T>(prefix: string, valid: (value: unknown) => value is T) {
  const drafts = new Map<string, T | null>()
  const listeners = new Set<() => void>()

  function read(key: string): T | null {
    if (!drafts.has(key)) {
      const value = readJson(storage.session.get(key))
      drafts.set(key, valid(value) ? value : null)
    }
    return drafts.get(key) ?? null
  }

  function write(key: string, draft: T | null): void {
    drafts.set(key, draft)
    // Stockage refusé : la fermeture du panneau reste sans perte dans cet onglet.
    storage.session.set(key, draft ? JSON.stringify(draft) : null)
    for (const notify of listeners) notify()
  }

  function subscribe(notify: () => void) {
    listeners.add(notify)
    return () => { listeners.delete(notify) }
  }

  return function useStoredDraft(userId: string, cardId: string) {
    const key = `${prefix}:${userId}:${cardId}`
    const draft = useSyncExternalStore(subscribe, () => read(key), () => null)
    const acknowledge = useCallback((submitted: T) => {
      // Une réponse lente ne doit pas effacer une saisie plus récente, même après
      // fermeture puis réouverture de la carte pendant la requête.
      if (read(key) === submitted) write(key, null)
    }, [key])
    return { draft, setDraft: (next: T | null) => write(key, next), acknowledge }
  }
}

export const useCardDraft = createDraftStore<ComposerCardDraft>('solera.cardDraft', (value): value is ComposerCardDraft =>
  typeof value === 'object' && value !== null && 'title' in value && 'description' in value &&
  typeof value.title === 'string' && typeof value.description === 'string',
)

export const useCardNoteDraft = createDraftStore<CardNoteDraft>('solera.cardNoteDraft', (value): value is CardNoteDraft =>
  typeof value === 'object' && value !== null && 'body' in value && typeof value.body === 'string',
)

/**
 * Le tiroir « Nouveau jalon » d'un projet (#193) : son texte, son titre retouché et son
 * échéance survivent à la fermeture, comme le brouillon d'une carte. Les pièces jointes,
 * elles, tombent : un fichier ne se garde pas dans le stockage de l'onglet.
 */
export interface MilestoneDraft {
  title: string
  text: string
  /** L'échéance du champ, `AAAA-MM-JJ`, vide sans échéance. */
  due: string
}

export const useMilestoneDraft = createDraftStore<MilestoneDraft>('solera.milestoneDraft', (value): value is MilestoneDraft =>
  typeof value === 'object' && value !== null && 'title' in value && 'text' in value && 'due' in value &&
  typeof value.title === 'string' && typeof value.text === 'string' && typeof value.due === 'string',
)
