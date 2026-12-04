import { useCallback, useContext } from 'react'
import { UNSAFE_NavigationContext, useNavigate } from 'react-router-dom'

/*
 * Écrire les paramètres de l'adresse (#348) : une seule façon, qui part de l'adresse
 * **courante** et non de celle du dernier rendu.
 *
 * `BrowserRouter` (react-router 7) suit l'adresse sous `startTransition` : l'historique
 * change tout de suite, le rendu suit plus tard. Les paramètres que rend
 * `useSearchParams`, et ceux que passe la forme fonctionnelle de son setter, sont ceux
 * du dernier rendu : un geste fait juste après un autre réécrivait ce que l'autre venait
 * de changer (#296, #298 ; la fiche fermée se rouvrait, #299).
 *
 * L'adresse courante se lit sur l'historique du routeur, pas sur `window.location` : sous
 * le `MemoryRouter` des stories, `window.location` est celle de l'iframe (#297).
 */

/** Une retouche des paramètres : modifie la copie reçue, ou en rend une autre. */
export type ParamEdit = (params: URLSearchParams) => URLSearchParams | void

export interface ParamWriteOptions {
  /** Sans entrée d'historique : un réglage, que « Retour » ne doit pas rejouer. */
  replace?: boolean
}

/** Les paramètres de l'adresse au moment de l'appel, même si la page ne les a pas encore rendus. */
export function useLatestParams(): () => URLSearchParams {
  const { navigator } = useContext(UNSAFE_NavigationContext)
  return useCallback(() => new URLSearchParams(currentSearch(navigator)), [navigator])
}

/**
 * Écrit les paramètres de l'adresse à partir de l'adresse courante. À préférer au setter
 * de `useSearchParams`, partout : c'est la seule écriture de `?…` de l'application.
 */
export function useParamWriter(): (edit: ParamEdit, options?: ParamWriteOptions) => void {
  const latest = useLatestParams()
  const navigate = useNavigate()
  return useCallback(
    (edit: ParamEdit, options?: ParamWriteOptions) => {
      const params = latest()
      const next = edit(params) ?? params
      navigate({ search: `?${next.toString()}` }, { replace: options?.replace })
    },
    [latest, navigate],
  )
}

/**
 * Le `search` de l'historique du routeur. `BrowserRouter` et `MemoryRouter` lui passent
 * chacun leur historique, qui tient `location` à jour dès la navigation ; un autre
 * navigateur n'en aurait pas, et l'on retombe alors sur celle de la fenêtre.
 */
function currentSearch(navigator: object): string {
  const location = 'location' in navigator ? (navigator.location as { search?: unknown }) : null
  return typeof location?.search === 'string' ? location.search : window.location.search
}
