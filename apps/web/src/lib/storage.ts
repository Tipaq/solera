import { useSyncExternalStore } from 'react'

/**
 * Le stockage du navigateur, protégé.
 *
 * `localStorage` et `sessionStorage` lèvent une exception quand le navigateur les refuse
 * (navigation privée, quota plein, iframe sans droits) : une préférence qu'on ne peut pas
 * retenir doit tenir en mémoire, pas faire tomber l'écran qui la lit. Tout accès passe
 * donc par ici. Écrire `null` retire la clé : un réglage revenu à son défaut ne laisse
 * rien derrière lui, et un défaut changé plus tard s'appliquera.
 */
function guarded(area: () => Storage) {
  return {
    get(key: string): string | null {
      try {
        return area().getItem(key)
      } catch {
        return null
      }
    },
    set(key: string, value: string | null): void {
      try {
        if (value === null) area().removeItem(key)
        else area().setItem(key, value)
      } catch {
        // Stockage refusé : la valeur tient en mémoire jusqu'au rechargement.
      }
    },
  }
}

export const storage = {
  /** Ce qui survit au rechargement et à la fermeture : les préférences d'écran. */
  local: guarded(() => localStorage),
  /** Ce qui ne vit que dans l'onglet : les brouillons. */
  session: guarded(() => sessionStorage),
}

/** Une valeur JSON retenue, `null` si elle est absente ou abîmée. */
export function readJson(raw: string | null): unknown {
  if (raw === null) return null
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return null
  }
}

export interface StoredStore<T> {
  get(): T
  /** `persist` à faux pour un état imposé (la place manque), qui ne doit pas être retenu. */
  set(next: T, persist?: boolean): void
  subscribe(listener: () => void): () => void
  use(): T
}

/**
 * Une préférence locale, partagée hors de React : lue une fois dans `localStorage`,
 * tenue en mémoire, réécrite à chaque changement, et suivie par `useSyncExternalStore`.
 *
 * `read` reçoit la valeur brute (`null` si absente) et rend toujours une valeur valide :
 * une clé abîmée ou d'une version plus ancienne retombe sur le défaut. `write` rend la
 * chaîne à retenir, ou `null` pour retirer la clé (le défaut). `apply` reporte la valeur
 * hors du magasin, sur `<html>` par exemple. `apply` et l'écriture ont lieu à chaque `set`,
 * même sans changement ; seuls les abonnés n'en sont prévenus qu'au changement.
 */
export function createStoredStore<T>(options: {
  key: string
  read: (raw: string | null) => T
  write?: (value: T) => string | null
  apply?: (value: T) => void
}): StoredStore<T> {
  const { key, read, write = String, apply } = options
  let value = read(storage.local.get(key))
  const listeners = new Set<() => void>()

  const get = () => value
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  return {
    get,
    subscribe,
    set(next, persist = true) {
      apply?.(next)
      // Écrit même sans changement : un thème venu du système et choisi tel quel doit
      // être retenu, pour ne plus suivre le système ensuite.
      if (persist) storage.local.set(key, write(next))
      if (Object.is(next, value)) return
      value = next
      for (const notify of listeners) notify()
    },
    use: () => useSyncExternalStore(subscribe, get, get),
  }
}

export interface StoredRecord<K extends string, V> {
  get(): Readonly<Record<K, V>>
  /** Pose les valeurs données, les autres restent. */
  set(next: Partial<Record<K, V>>): void
  subscribe(listener: () => void): () => void
  use(): Readonly<Record<K, V>>
}

/**
 * Une famille de préférences locales, une clé de `localStorage` chacune, lues et suivies
 * ensemble : les interrupteurs d'affichage, les curseurs d'apparence. Mêmes règles que
 * `createStoredStore`, réglage par réglage : `write` rend `null` pour le défaut, `apply`
 * reporte la valeur hors du magasin à chaque `set`, et les abonnés ne sont prévenus que
 * d'un changement. L'objet rendu par `get` ne change d'identité qu'à ce moment-là.
 */
export function createStoredRecord<K extends string, V>(options: {
  keys: Record<K, string>
  read: (raw: string | null, name: K) => V
  write: (value: V, name: K) => string | null
  apply?: (name: K, value: V) => void
}): StoredRecord<K, V> {
  const { keys, read, write, apply } = options
  const names = Object.keys(keys) as K[]
  let values = Object.fromEntries(names.map((name) => [name, read(storage.local.get(keys[name]), name)])) as Record<
    K,
    V
  >
  const listeners = new Set<() => void>()

  const get = () => values
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  return {
    get,
    subscribe,
    set(next) {
      let changed = false
      const merged = { ...values }
      for (const [name, value] of Object.entries(next) as [K, V][]) {
        apply?.(name, value)
        storage.local.set(keys[name], write(value, name))
        if (Object.is(value, merged[name])) continue
        merged[name] = value
        changed = true
      }
      if (!changed) return
      values = merged
      for (const notify of listeners) notify()
    },
    use: () => useSyncExternalStore(subscribe, get, get),
  }
}

/** Une liste fermée : la valeur retenue si elle en fait partie, le défaut sinon. */
export function oneOf<T extends string>(values: readonly T[], fallback: T): (raw: string | null) => T {
  return (raw) => (values.includes(raw as T) ? (raw as T) : fallback)
}

/** Un booléen retenu en « 1 » / « 0 ». Seule la valeur contraire au défaut le change. */
export const flag = {
  read: (fallback: boolean) => (raw: string | null) => (fallback ? raw !== '0' : raw === '1'),
  write: (value: boolean) => (value ? '1' : '0'),
}

/**
 * Une largeur réglable à la poignée, publiée en variable CSS et retenue en pixels.
 *
 * En variable CSS plutôt qu'en état React : le glissement émet un événement par image,
 * et re-rendre ce qui l'entoure à chacun rendrait la poignée pâteuse. `persist` n'est
 * vrai qu'en fin de geste, une écriture par image dans `localStorage` étant synchrone.
 * Les bornes restent à l'appelant : chacune dépend de ce qui doit rester visible à côté.
 */
export function persistedWidth(key: string, property: string) {
  return {
    /** Pose la largeur, arrondie, et la renvoie. */
    write(px: number, persist: boolean, element: HTMLElement = document.documentElement): number {
      const width = Math.round(px)
      element.style.setProperty(property, `${width}px`)
      if (persist) storage.local.set(key, String(width))
      return width
    },
    /** La largeur retenue, `null` s'il n'y en a pas d'utilisable. */
    stored(): number | null {
      const stored = Number(storage.local.get(key))
      return Number.isFinite(stored) && stored > 0 ? stored : null
    },
  }
}
