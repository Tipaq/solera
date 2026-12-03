import { useQuery } from '@tanstack/react-query'
import { queryKeys } from './query-keys'

/**
 * Rendu d'un diagramme Mermaid en SVG.
 *
 * La bibliothèque est lourde : elle n'est chargée qu'au premier diagramme. Le SVG produit
 * est montré en `<img>` (voir `svgDataUrl`), où aucun script ne tourne ; `securityLevel:
 * 'strict'` retire en plus le HTML et les clics du source.
 */
let loaded: Promise<typeof import('mermaid').default> | null = null
let counter = 0

function load() {
  loaded ??= import('mermaid').then(({ default: mermaid }) => {
    mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: 'neutral' })
    return mermaid
  })
  return loaded
}

export async function renderMermaid(source: string): Promise<string> {
  const mermaid = await load()
  const { svg } = await mermaid.render(`sg-mermaid-${counter++}`, source)
  return svg
}

/** Le SVG d'un diagramme, rendu une fois par source ; une erreur dit que le source est invalide. */
export function useMermaidSvg(code: string) {
  return useQuery({
    queryKey: queryKeys.mermaid(code),
    queryFn: () => renderMermaid(code),
    staleTime: Infinity,
    retry: false,
  })
}
