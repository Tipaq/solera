import { execFileSync } from 'node:child_process'
import { and, eq, isNotNull, isNull } from 'drizzle-orm'
import { cards, worktrees, type ConversationRow, type Db } from '@solera/db'
import { parentBranchOf } from '../cards/parent-branch.js'
import type { GitHubAccess } from '../environments/confined/sealed/github.js'
import { linkedWorktrees } from '../worktrees/linked.js'

/** `owner/nom` d'un remote GitHub, sous ses deux écritures (`https://github.com/o/n.git`, `git@github.com:o/n`). */
export function githubRepositoryOf(url: string): string | null {
  const match = /^(?:https?:\/\/(?:[^/@]+@)?|ssh:\/\/git@|git@)github\.com[:/]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/iu.exec(url.trim())
  return match ? `${match[1]}/${match[2]}` : null
}

/** Le dépôt GitHub d'un projet, d'après son remote `origin` ; null s'il n'est pas sur GitHub. */
function originOf(workspacePath: string): string | null {
  try {
    const url = execFileSync('git', ['config', '--get', 'remote.origin.url'], { cwd: workspacePath, encoding: 'utf8', timeout: 5_000 })
    return githubRepositoryOf(url)
  } catch {
    return null
  }
}

/** L'identifiant GraphQL d'un dépôt, lu avec le jeton du compte ; null si GitHub ne le donne pas. */
export type RepositoryIdLookup = (repository: string, token: string | undefined) => Promise<string | null>

export const lookupRepositoryId: RepositoryIdLookup = async (repository, token) => {
  const [owner, name] = repository.split('/')
  try {
    const res = await fetch('https://api.github.com/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'solera', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ query: 'query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { id } }', variables: { owner, name } }),
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) return null
    const json = (await res.json()) as { data?: { repository?: { id?: unknown } | null } }
    const id = json.data?.repository?.id
    return typeof id === 'string' && id ? id : null
  } catch {
    return null
  }
}

/**
 * Ce que le proxy d'une session `sealed` sait de GitHub (#774) : le dépôt du projet, les
 * branches de ses arbres (l'arbre de la session et ceux qu'elle a créés ; jamais la branche
 * d'une carte parente, où seul le serveur fusionne), la branche que sa PR doit viser, et le
 * jeton de son compte. Une PR ne s'ouvre que dans ce dépôt (son identifiant est résolu à part). Rien sans dépôt GitHub : le proxy n'ouvre alors pas GitHub.
 */
export function githubAccessFor(
  db: Db,
  conversation: Pick<ConversationRow, 'id' | 'userId' | 'projectId' | 'worktreeId' | 'cardId'>,
  workspacePath: string,
  token: (userId: string) => string | undefined,
  lookup: RepositoryIdLookup = lookupRepositoryId,
): GitHubAccess | undefined {
  const repository = originOf(workspacePath)
  const projectId = conversation.projectId
  if (!repository || !projectId) return undefined
  // Le décideur est synchrone : l'identifiant se lit en arrière-plan, et tant qu'il manque
  // la création d'une PR est refusée (l'agent réessaie), jamais laissée passer.
  let repositoryId: string | null = null
  let looking = false
  const resolve = (): void => {
    if (looking) return
    looking = true
    void lookup(repository, token(conversation.userId))
      .then((id) => {
        repositoryId = id
      })
      .catch(() => {})
      .finally(() => {
        looking = false
      })
  }
  resolve()
  return {
    repository,
    repositoryId() {
      if (repositoryId === null) resolve()
      return repositoryId
    },
    branches() {
      const live = db
        .select({ id: worktrees.id, name: worktrees.name })
        .from(worktrees)
        .where(and(eq(worktrees.projectId, projectId), isNull(worktrees.removedAt)))
        .all()
      const ids = new Set(linkedWorktrees(db, conversation.id, projectId).map((tree) => tree.id))
      if (conversation.worktreeId) ids.add(conversation.worktreeId)
      const parents = new Set(
        db
          .select({ branch: cards.branch })
          .from(cards)
          .where(and(eq(cards.projectId, projectId), isNotNull(cards.branch)))
          .all()
          .map((card) => card.branch),
      )
      return live.filter((tree) => ids.has(tree.id) && !parents.has(tree.name)).map((tree) => tree.name)
    },
    base() {
      if (!conversation.cardId) return null
      const card = db.select({ parentId: cards.parentId }).from(cards).where(eq(cards.id, conversation.cardId)).get()
      if (!card?.parentId) return null
      const parent = db.select().from(cards).where(eq(cards.id, card.parentId)).get()
      return parent ? parentBranchOf(parent) : null
    },
    token: () => token(conversation.userId),
  }
}
