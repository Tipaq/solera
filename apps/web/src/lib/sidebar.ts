import { createStoredStore, flag, persistedWidth } from './storage'

/**
 * État de la navigation latérale, partagé hors de React.
 *
 * Le repli est lu par la coque, qui le referme, et par les vues qui ont un en-tête :
 * le bouton de réaffichage se pose par-dessus leur coin haut-gauche, et sans place
 * réservée il recouvrirait leur contenu. Un magasin plutôt qu'un contexte, comme pour
 * le thème : ces vues ne sont pas dans la même branche que la sidebar.
 */

const width = persistedWidth('solera.sidebarWidth', '--sidebar-desktop-width')

/**
 * En deçà, un titre de conversation ne tient plus sur une ligne utile ; au-delà, la
 * navigation prend plus de place que ce qu'elle sert à atteindre.
 */
const MIN_WIDTH = 200
const MAX_WIDTH = 480

const hidden = createStoredStore({ key: 'solera.sidebarHidden', read: flag.read(false), write: flag.write })

export const useSidebarHidden = hidden.use
export const setSidebarHidden = (next: boolean): void => hidden.set(next)

/**
 * Largeur sur grand écran, publiée en variable CSS (voir `persistedWidth`).
 *
 * Posée sur la sidebar elle-même et non sur `:root` : elle seule la lit (sa largeur et
 * la marge de son repli). Une variable réécrite à la racine fait recalculer les styles
 * du document entier, fil compris, à chaque image du glissement.
 *
 * Renvoie la largeur réellement retenue, bornes appliquées.
 */
export function setSidebarWidth(sidebar: HTMLElement, px: number, persist: boolean): number {
  return width.write(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, px)), persist, sidebar)
}

/**
 * Rétablit la largeur choisie. Sans valeur enregistrée, rien n'est écrit : la largeur
 * par défaut reste celle de la feuille de style, au lieu d'en exister une seconde ici.
 */
export function restoreSidebarWidth(sidebar: HTMLElement): void {
  const stored = width.stored()
  if (stored !== null) setSidebarWidth(sidebar, stored, false)
}
