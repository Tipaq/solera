import type { MessageKey } from './i18n'
import { THEMES, type Theme } from '@solera/ui/tokens'
import { createStoredStore } from './storage'

// La liste vient du design system, qui définit les thèmes dans sa feuille de jetons.
export { THEMES, type Theme } from '@solera/ui/tokens'

export const THEME_LABELS: Record<Theme, MessageKey> = {
  light: 'theme.light',
  dark: 'theme.dark',
  'dark-contrast': 'theme.darkContrast',
}


/**
 * Recopie le canevas résolu dans `theme-color`.
 *
 * iOS peint avec cette couleur les bandes hors viewport d'une application installée,
 * celle de la barre d'état et celle de l'indicateur d'accueil. Écrite en dur dans le
 * document, elle restait au bleu sombre du thème par défaut et jurait sous un thème
 * clair. Le thème et les réglages d'apparence écrivent tous les deux sur `<html>`, un
 * observateur les couvre donc sans qu'aucun des deux ait à connaître cette balise.
 *
 * La balise est remplacée plutôt que réécrite : iOS ne relit pas un `content` modifié en
 * place, et la bande du haut gardait la couleur du lancement jusqu'à ce qu'on referme
 * l'application. L'observateur ne surveille que `<html>`, ce remplacement ne le relance
 * donc pas.
 */
export function watchThemeColor(): void {
  const initial = document.querySelector('meta[name="theme-color"]')
  if (!(initial instanceof HTMLMetaElement)) return
  let meta: HTMLMetaElement = initial

  const sync = () => {
    const canvas = getComputedStyle(document.documentElement).getPropertyValue('--sg-canvas').trim()
    // Les curseurs d'apparence tirent une rafale de mutations : on ne remplace la balise
    // que quand la couleur a réellement bougé.
    if (!canvas || canvas === meta.content) return

    const next = document.createElement('meta')
    next.name = 'theme-color'
    next.content = canvas
    meta.replaceWith(next)
    meta = next
  }

  sync()
  new MutationObserver(sync).observe(document.documentElement, {
    attributeFilter: ['data-theme', 'style'],
  })
}

/**
 * Le thème vit sur `<html>`, où `index.html` le pose depuis `localStorage` avant le
 * premier rendu : c'est donc là qu'il se relit, et le magasin n'en garde que l'écho.
 */
const store = createStoredStore<Theme>({
  key: 'solera.theme',
  read: () => {
    const value = document.documentElement.dataset.theme
    return THEMES.includes(value as Theme) ? (value as Theme) : 'dark'
  },
  apply: (next) => {
    document.documentElement.dataset.theme = next
  },
})

export const currentTheme = store.get
export const subscribeTheme = store.subscribe
export const applyTheme = (next: Theme): void => store.set(next)

export function useTheme(): [Theme, (theme: Theme) => void] {
  return [store.use(), applyTheme]
}
