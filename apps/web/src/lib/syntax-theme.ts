import type { MessageKey } from './i18n'
import { SYNTAX_THEMES, type SyntaxTheme } from '@solera/ui/tokens'
import { createStoredStore } from './storage'

/**
 * Palette de coloration syntaxique, indépendante du thème de l'interface.
 *
 * Elle ne redéfinit que les sept jetons `--sg-syn-*` : le reste de l'interface ne
 * bouge pas. Les valeurs vivent dans `tokens.css`, comme tous les autres jetons ;
 * ce module ne fait que poser l'attribut qui les sélectionne.
 *
 * Le thème contrasté garde sa propre palette quoi qu'il arrive : son contraste est sa
 * raison d'être, et une palette d'ambiance l'annulerait.
 */

// La liste vient du design system, qui définit les palettes dans sa feuille de jetons.
export { SYNTAX_THEMES, type SyntaxTheme } from '@solera/ui/tokens'

export const SYNTAX_THEME_LABELS: Record<SyntaxTheme, MessageKey> = {
  solera: 'syntax.theme.solera',
  ocean: 'syntax.theme.ocean',
  nuit: 'syntax.theme.nuit',
  agrume: 'syntax.theme.agrume',
  cerise: 'syntax.theme.cerise',
  foret: 'syntax.theme.forest',
  sable: 'syntax.theme.sable',
  ardoise: 'syntax.theme.ardoise',
  sobre: 'syntax.theme.sobre',
  encre: 'syntax.theme.encre',
}

/** Comme le thème : posée sur `<html>` par `index.html`, relue là. */
const store = createStoredStore<SyntaxTheme>({
  key: 'solera.syntax',
  read: () => {
    const value = document.documentElement.dataset.syntax
    return SYNTAX_THEMES.includes(value as SyntaxTheme) ? (value as SyntaxTheme) : 'solera'
  },
  apply: (next) => {
    // La palette par défaut est celle qui vit dans `:root[data-theme=...]` : elle
    // s'obtient en retirant l'attribut, pas en dupliquant ses valeurs.
    if (next === 'solera') delete document.documentElement.dataset.syntax
    else document.documentElement.dataset.syntax = next
  },
})

export const currentSyntaxTheme = store.get
export const subscribeSyntaxTheme = store.subscribe
export const applySyntaxTheme = (next: SyntaxTheme): void => store.set(next)

export function useSyntaxTheme(): [SyntaxTheme, (theme: SyntaxTheme) => void] {
  return [store.use(), applySyntaxTheme]
}
