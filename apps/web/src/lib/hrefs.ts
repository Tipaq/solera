/*
 * Les adresses des pages qu'on ouvre de partout (#348) : un seul endroit où les composer.
 * Une conversation se compose par `conversationPath` (`conversation-route.ts`), une carte
 * par `cardHref` (`card-refs.ts`), une action par `actionHref` (`portfolio-actions.ts`).
 */

/** Ce qu'un brouillon de session lit dans son adresse (`DraftConversationPage`). */
export interface NewSessionParams {
  /** La carte à laquelle la session se rattache. */
  card?: string
  /** Le worktree où elle travaillera. */
  worktree?: string | null
  /** Un découpage : la carte (ou `new`) à découper. */
  split?: string
  mode?: string
  /** Le premier message, pré-rempli. */
  prompt?: string
  agent?: string | null
}

/**
 * Un brouillon de session, dans un projet ou hors projet : `/p/<projet>/c/new`, ou
 * `/c/new` sans projet. Les paramètres vides ne s'écrivent pas.
 */
export function newSessionHref(projectId: string | null | undefined, params: NewSessionParams = {}): string {
  const base = projectId ? `/p/${projectId}/c/new` : '/c/new'
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) if (value) search.set(key, value)
  const query = search.toString()
  return query ? `${base}?${query}` : base
}

/** La page d'un jalon, dans la frise de son projet. */
export function milestoneHref(projectId: string, number: number): string {
  return `/p/${projectId}/timeline/${number}`
}

/** Les onglets de la page d'un projet, en dehors des Cartes qui sont son défaut. */
export type ProjectPageTab = 'sessions' | 'worktrees' | 'actions'

/** La page d'un projet (#352), sur un onglet ; d'autres paramètres suivent l'onglet. */
export function projectPageHref(projectId: string, tab?: ProjectPageTab, params: Record<string, string> = {}): string {
  const search = new URLSearchParams(tab ? { onglet: tab, ...params } : params).toString()
  return search ? `/cartes/${projectId}?${search}` : `/cartes/${projectId}`
}

/** Les sessions de tous les projets, dans la Bibliothèque (#459), une recherche déjà posée. */
export function librarySessionsHref(search = ''): string {
  return search ? `/bibliotheque/sessions?${new URLSearchParams({ q: search })}` : '/bibliotheque/sessions'
}
