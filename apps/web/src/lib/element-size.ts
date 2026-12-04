import { useLayoutEffect, useState, type RefObject } from 'react'

export interface ElementSize {
  width: number
  height: number
}

const NONE: ElementSize = { width: 0, height: 0 }

/**
 * La taille intérieure d'un élément (`clientWidth`, `clientHeight` : sans bordure ni barre
 * de défilement), suivie au redimensionnement. Zéro tant qu'il n'est pas monté, ou que
 * `enabled` est faux. Mesurée avant la peinture : le premier rendu visible la connaît.
 *
 * Pour une taille qu'on lit. Un observateur qui déclenche autre chose (recaler un
 * terminal, un zoom) garde son propre `ResizeObserver`.
 */
export function useElementSize(ref: RefObject<HTMLElement | null>, enabled = true): ElementSize {
  const [size, setSize] = useState(NONE)
  useLayoutEffect(() => {
    const element = ref.current
    if (!element || !enabled) {
      setSize(NONE)
      return
    }
    const measure = () =>
      setSize((current) =>
        current.width === element.clientWidth && current.height === element.clientHeight
          ? current
          : { width: element.clientWidth, height: element.clientHeight },
      )
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [ref, enabled])
  return size
}
