import { createStoredStore, readJson } from './storage'

/**
 * Les réglages de la liste « Sessions » de la colonne (#352), retenus sur ce poste.
 *
 * Deux réglages et non un « Regrouper par » qui mêlait projets et cartes : séparer les
 * projets ou non, et ce que la liste fait des cartes. Un magasin local, comme
 * l'apparence : la place n'est pas la même d'un poste à l'autre.
 */

/** Ce que la liste affiche, des deux réglages : rien, les projets, ou les projets et leurs cartes. */
export type SessionsGroup = 'none' | 'project' | 'card' | 'tree' | 'only'
/** Ce que la liste fait des cartes : rien, un niveau, l'arbre, ou l'arbre seul (sans les sessions). */
export type CardsMode = 'none' | 'card' | 'tree' | 'only'
export type SessionsStatus = 'active' | 'all' | 'archived'
export type SessionsAge = 'day' | 'week' | 'month' | 'ever'
export type SessionsSort = 'activity' | 'created'
export type SessionsLimit = 'fit' | '10' | '20' | '50' | 'all'

export interface SessionsListPrefs {
  byProject: boolean
  cards: CardsMode
  status: SessionsStatus
  age: SessionsAge
  planned: boolean
  sort: SessionsSort
  /** Un seul projet, ou tous (`null`). */
  focus: string | null
  /** Combien en montrer : remplir la colonne, un nombre, ou toutes. */
  limit: SessionsLimit
}

export const SESSIONS_LIST_DEFAULTS: SessionsListPrefs = {
  byProject: true,
  cards: 'card',
  status: 'active',
  age: 'ever',
  planned: false,
  sort: 'activity',
  focus: null,
  limit: 'fit',
}

const pick = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T =>
  allowed.includes(value as T) ? (value as T) : fallback

/** Une valeur abîmée ou d'une version plus ancienne retombe, réglage par réglage, sur le défaut. */
export function parseSessionsListPrefs(raw: string | null): SessionsListPrefs {
  const stored = readJson(raw)
  if (!stored || typeof stored !== 'object') return SESSIONS_LIST_DEFAULTS
  const value = stored as Record<string, unknown>
  const d = SESSIONS_LIST_DEFAULTS
  return {
    byProject: typeof value.byProject === 'boolean' ? value.byProject : d.byProject,
    cards: pick(value.cards, ['none', 'card', 'tree', 'only'], d.cards),
    status: pick(value.status, ['active', 'all', 'archived'], d.status),
    age: pick(value.age, ['day', 'week', 'month', 'ever'], d.age),
    planned: typeof value.planned === 'boolean' ? value.planned : d.planned,
    sort: pick(value.sort, ['activity', 'created'], d.sort),
    focus: typeof value.focus === 'string' ? value.focus : null,
    limit: pick(value.limit, ['fit', '10', '20', '50', 'all'], d.limit),
  }
}

const prefs = createStoredStore<SessionsListPrefs>({
  key: 'solera.sidebar.sessions',
  read: parseSessionsListPrefs,
  write: (value) => JSON.stringify(value),
})

export const useSessionsListPrefs = prefs.use
export const setSessionsListPrefs = (patch: Partial<SessionsListPrefs>): void => prefs.set({ ...prefs.get(), ...patch })

/**
 * Ce que la liste affiche, des deux réglages. En projet seul, regrouper par projet n'a
 * pas de sens : seules les cartes comptent.
 */
export function sessionsGroup(value: SessionsListPrefs): SessionsGroup {
  if (value.focus) return value.cards
  if (!value.byProject) return 'none'
  return value.cards === 'none' ? 'project' : value.cards
}
