import { and, eq, or, type SQL } from 'drizzle-orm'
import { projects, type Db, type ProjectRow } from '@solera/db'
import { notFound } from '../http/errors.js'

/**
 * Qui voit un projet : son propriétaire, et tout le monde s'il est partagé. Seul le
 * propriétaire peut le modifier ou le supprimer.
 *
 * La règle vit ici et nulle part ailleurs, sous ses trois formes : le filtre SQL d'une
 * liste, le test d'une ligne déjà lue, et la lecture qui refuse.
 */
export function visibilityFilter(userId: string): SQL {
  return or(eq(projects.ownerId, userId), eq(projects.visibility, 'shared'))!
}

/** Le test d'une ligne déjà lue, jointe ou non : propriétaire, ou projet partagé. */
export function canSeeProject(
  project: { ownerId: string | null; visibility: ProjectRow['visibility'] | null },
  userId: string,
): boolean {
  return project.ownerId === userId || project.visibility === 'shared'
}

/**
 * Le projet, s'il est visible par cet utilisateur.
 *
 * Ici plutôt que dans la route, pour que le hub des terminaux n'ait pas à dépendre de
 * la couche HTTP afin de poser une question de visibilité.
 */
export function visibleProject(db: Db, projectId: string, userId: string): ProjectRow | undefined {
  return db
    .select()
    .from(projects)
    .where(and(eq(projects.id, projectId), visibilityFilter(userId)))
    .get()
}

/**
 * Le projet visible, ou un 404 : un projet qu'on ne voit pas n'existe pas, plutôt
 * qu'interdit, pour ne pas dire qu'il est là.
 */
export function requireVisibleProject(db: Db, projectId: string, userId: string): ProjectRow {
  const project = visibleProject(db, projectId, userId)
  if (!project) throw notFound('project_not_found', 'Project not found.')
  return project
}
