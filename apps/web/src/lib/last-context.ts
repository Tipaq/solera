import { useEffect } from 'react'
import { useLocation } from 'react-router-dom'
import type { ConversationDto, ProjectDto } from '@solera/protocol'
import { useCurrentUser } from './session'
import { storage } from './storage'

const storageKey = (userId: string) => `solera.lastContext:${userId}`
/** Un fil d'un projet, la page d'un projet ou celle d'une de ses cartes ; pas ses réglages. */
const contextPattern = /^\/(?:p\/([\w-]+)\/c\/([\w-]+)|cartes\/([\w-]+)(?:\/\d+)?)(?:\?[^#]*)?$/
/** Les fils libres, qui n'ont pas de projet dans leur chemin. */
const freePattern = /^\/c\/([\w-]+)(?:\?[^#]*)?$/

/** Un ancien favori ne doit pas renvoyer vers un projet supprimé ou devenu privé. */
function accessible(path: string, projects: ProjectDto[], conversations: ConversationDto[]): boolean {
  const free = freePattern.exec(path)
  if (free) {
    // Rien à vérifier côté projet, il n'y en a pas ; reste que le fil existe encore et
    // qu'il n'a pas été rangé entre-temps, auquel cas son adresse a changé.
    return (
      free[1] === 'new' ||
      conversations.some((conversation) => conversation.id === free[1] && conversation.projectId === null)
    )
  }
  const match = contextPattern.exec(path)
  if (!match) return false
  const [, threadProject, conversationId, pageProject] = match
  // Une carte disparue depuis, la page carte le dit elle-même : seul le projet compte.
  if (pageProject) return projects.some((project) => project.id === pageProject)
  if (!projects.some((project) => project.id === threadProject)) return false
  return conversationId === 'new' || conversations.some(
    (conversation) => conversation.id === conversationId && conversation.projectId === threadProject,
  )
}

export function lastContext(userId: string, projects: ProjectDto[], conversations: ConversationDto[]): string | null {
  const path = storage.local.get(storageKey(userId))
  return path && accessible(path, projects, conversations) ? path : null
}

/** Les réglages et la page d'accueil ne remplacent jamais le travail à reprendre. */
export function useRememberContext(): void {
  const { pathname, search } = useLocation()
  const { data: user } = useCurrentUser()
  useEffect(() => {
    const path = pathname + search
    // Mémoriser dès la navigation : attendre les listes perd une visite courte.
    // Les droits et l'existence du fil seront vérifiés au moment de la reprise.
    if (!user || !(contextPattern.test(path) || freePattern.test(path))) return
    storage.local.set(storageKey(user.id), path)
  }, [pathname, search, user])
}
