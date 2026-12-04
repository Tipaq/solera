import { languageFromPath } from './highlight'
import { createStoredStore, oneOf } from './storage'

/**
 * Mode d'affichage des fichiers markdown dans l'éditeur : rendu ou source.
 *
 * Une préférence unique et non un état par onglet : on ouvre un `.md` soit pour le lire,
 * soit pour le corriger, et cette intention change rarement d'un fichier à l'autre. La
 * retenir évite de rebasculer à chaque ouverture. Elle est persistée pour la même raison.
 *
 * Hors de React parce que l'en-tête de la conversation la pilote aussi : le raccourci vers
 * les consignes de l'agent ouvre son fichier en rendu, quel que soit le mode courant.
 */

export type MarkdownView = 'preview' | 'source'

/** Extensions dont le rendu est proposé. `mdx` en est exclu : c'est du JSX, pas du texte. */
const MARKDOWN_EXTENSIONS = new Set(['md', 'markdown', 'mdown', 'mkd'])

export function isMarkdownPath(path: string): boolean {
  return MARKDOWN_EXTENSIONS.has(languageFromPath(path))
}

// Le rendu par défaut : un markdown ouvert depuis l'explorateur est presque toujours de la
// documentation, qu'on vient lire.
const view = createStoredStore<MarkdownView>({
  key: 'solera.markdownView',
  read: oneOf(['preview', 'source'], 'preview'),
})

export const useMarkdownView = view.use
export const setMarkdownView = (next: MarkdownView): void => view.set(next)
