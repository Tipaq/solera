import { useCallback, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { VIEW_PARAM, resolveView, viewStorageKey } from './view-pref'
import { storage } from './storage'

/**
 * La vue d'une page et son réglage, selon `resolveView` : l'adresse, puis la mémoire du
 * projet, puis la première. Changer de vue la retient et réécrit `?vue=` **sans** ajouter
 * d'entrée d'historique : c'est un réglage, et « Retour » doit quitter la page, pas
 * rejouer les vues essayées.
 */
export function useView<K extends string>(scope: string, projectId: string | null | undefined, keys: readonly K[]): [K, (next: K) => void] {
  const [params, setParams] = useSearchParams()
  const key = viewStorageKey(scope, projectId ?? null)
  const view = resolveView(params.get(VIEW_PARAM), storage.local.get(key), keys)
  const setView = useCallback(
    (next: K) => {
      // Stockage refusé (navigation privée) : la vue tient encore par l'adresse.
      storage.local.set(key, next)
      // De l'adresse courante, pas de celle du dernier rendu que passe la forme
      // fonctionnelle de `setParams` : le routeur suit l'adresse sous transition, et une
      // vue choisie juste après un autre réglage de l'adresse l'aurait défait (#296).
      // Sous un MemoryRouter (les stories), `window.location` n'est pas son adresse (#297).
      const latest = new URLSearchParams(window.location.search)
      latest.set(VIEW_PARAM, next)
      setParams(latest, { replace: true })
    },
    [setParams, key],
  )
  return [view, setView]
}

/**
 * Un réglage de page retenu par projet dans le navigateur (filtres, affichage), relu par
 * `read` qui écarte ce qui n'a plus cours. Changer de projet relit le sien.
 *
 * Un état React, et pas `createStoredStore` : la clé dépend du projet affiché, donc
 * n'est connue qu'au rendu, et un seul écran la lit à la fois. Un magasin partagé ne
 * servirait qu'à un réglage lu par plusieurs écrans à la fois, ou hors de React.
 */
export function useStoredPref<T>(key: string, read: (raw: string | null) => T): [T, (next: T) => void] {
  const [state, setState] = useState(() => ({ key, value: read(storage.local.get(key)) }))
  const value = state.key === key ? state.value : read(storage.local.get(key))
  const set = useCallback(
    (next: T) => {
      // Stockage refusé : le réglage tient jusqu'au rechargement.
      storage.local.set(key, JSON.stringify(next))
      setState({ key, value: next })
    },
    [key],
  )
  return [value, set]
}
