import { useState, type MouseEvent } from 'react'

/**
 * Le clic droit sur une ligne de la colonne ouvre son menu « ⋯ » : viser le bouton est
 * fastidieux, et un explorateur de fichiers a habitué à ce geste.
 *
 * Le menu du bouton lui-même, et non un menu contextuel au curseur : celui des
 * conversations a un sous-menu (*Ranger*), que le `ContextMenu` du design system ne sait
 * pas rendre. Un second menu aux entrées amputées ferait deux menus différents selon la
 * main qui ouvre. Le prix : il s'ouvre sous le bouton, pas sous le curseur.
 *
 * Au doigt, rien : l'appui long y sert déjà au glissement, et le `⋯` y est toujours
 * visible. Dans un champ de renommage, le menu du navigateur garde son coller.
 *
 * `open` et `onOpenChange` vont au `Menu` du `⋯`, `onContextMenu` à la ligne.
 */
export function useRowMenu() {
  const [open, setOpen] = useState(false)
  const onContextMenu = (event: MouseEvent<HTMLElement>) => {
    if (window.matchMedia('(pointer: coarse)').matches) return
    if (event.target instanceof Element && event.target.closest('input, textarea')) return
    event.preventDefault()
    setOpen(true)
  }
  return { open, onOpenChange: setOpen, onContextMenu }
}
