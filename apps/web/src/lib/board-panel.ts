import { persistedWidth } from './storage'

/**
 * Largeur du tiroir de détail d'une carte, publiée en variable CSS.
 *
 * Séparée de celle du panneau d'outils d'une conversation (`solera.sheetWidth`) parce
 * que les deux ne servent pas la même chose : celui-là doit loger un explorateur et un
 * éditeur côte à côte, celui-ci une description et une liste de sessions. Partager la
 * valeur ferait qu'élargir l'un élargit l'autre sans qu'on l'ait demandé.
 */

const width = persistedWidth('solera.cardPanelWidth', '--card-panel-width')

/** En deçà, le titre d'une session et sa branche ne tiennent plus sur une ligne. */
const MIN_WIDTH = 480

/** Ce qui reste du board derrière le tiroir, pour qu'une colonne garde une prise. */
const MIN_BOARD = 200

function maxWidth(): number {
  return Math.max(MIN_WIDTH, window.innerWidth - MIN_BOARD)
}

/** Une fiche assez large pour écrire, avec une partie du board toujours visible. */
function defaultWidth(): number {
  return Math.min(680, Math.round(window.innerWidth * 0.52))
}

/** Écrit la largeur retenue et la renvoie, bornes appliquées (voir `persistedWidth`). */
export function setCardPanelWidth(px: number, persist: boolean): number {
  return width.write(Math.min(maxWidth(), Math.max(MIN_WIDTH, px)), persist)
}

export function restoreCardPanelWidth(): void {
  setCardPanelWidth(width.stored() ?? defaultWidth(), false)
}
