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
    if (takesContextMenu(event)) setOpen(true)
  }
  return { open, onOpenChange: setOpen, onContextMenu }
}

/**
 * La même chose pour des lignes rendues par une fonction et non par un composant, les
 * en-têtes de carte de la colonne (#474) : un seul menu ouvert à la fois, désigné par la
 * clé de sa ligne. `of(key)` rend ce que `useRowMenu` rend pour une ligne.
 */
export function useRowMenus() {
  const [openKey, setOpenKey] = useState<string | null>(null)
  return {
    of: (key: string) => ({
      open: openKey === key,
      onOpenChange: (open: boolean) => setOpenKey((current) => (open ? key : current === key ? null : current)),
      onContextMenu: (event: MouseEvent<HTMLElement>) => {
        if (takesContextMenu(event)) setOpenKey(key)
      },
    }),
  }
}

/** Le clic droit ouvre le menu de la ligne, sauf au doigt et dans un champ. */
function takesContextMenu(event: MouseEvent<HTMLElement>): boolean {
  if (window.matchMedia('(pointer: coarse)').matches) return false
  if (event.target instanceof Element && event.target.closest('input, textarea')) return false
  event.preventDefault()
  return true
}
