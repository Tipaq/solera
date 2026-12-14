import { and, eq, isNotNull, isNull } from 'drizzle-orm'
import { cardReviews, cards, conversations, worktrees, type ConversationRow, type Db, type ProjectRow } from '@solera/db'
import { parentBranchFor } from '../cards/parent-branch.js'
import { GIT_NETWORK_TIMEOUT_MS, gitLine, gitMessage, gitOk, gitResult } from '../git/exec.js'
import { Refusal } from '../sessions/refusal.js'
import { errorMessage } from '../text.js'
import { linkedWorktrees } from '../worktrees/linked.js'
import { ForgeError, type Forge } from './forge.js'
import { reviewOf } from './reviews.js'

/**
 * Le broker de push (#417) : le serveur pousse et ouvre la PR à la place de l'agent.
 *
 * Les identifiants GitHub restent au serveur (ADR 0006) : une session confinée n'en a
 * aucun, et c'est par ces deux gestes qu'elle livre. Ce qu'ils garantissent :
 *
 * - **seulement la branche de la session** : celle qui est extraite dans un worktree
 *   Solera de la session, son cwd ou un arbre qu'elle a créé ; jamais la branche par
 *   défaut ni celle d'une carte parente, où seul le serveur fusionne ;
 * - **jamais en force** : la refspec n'a pas de `+` et la commande pas de `--force`,
 *   donc la forge refuse ce qui n'avance pas en avance rapide. Le refus ramène la
 *   version distante en `origin/<branche>`, pour que l'agent l'intègre sans fetch à lui.
 *
 * Le push part du dépôt du projet, pas de l'arbre de l'agent : la configuration lue est
 * celle de `.git/config`, que la session confinée ne peut pas écrire, et les hooks sont
 * coupés, pour que rien de ce que l'agent a écrit ne s'exécute avec les identifiants du
 * serveur. Les objets sont communs aux worktrees : le commit de l'arbre y est.
 */

type Requester = Pick<ConversationRow, 'id' | 'userId' | 'worktreeId' | 'cardId'>

/** Ce que l'on passe à git pour que rien du dépôt ne s'exécute : hooks et fsmonitor. */
const INERT = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false']

const MAX_TITLE_CHARS = 256
const MAX_BODY_CHARS = 60_000

interface SessionBranch {
  name: string
  /** L'arbre où elle est extraite. */
  path: string
  /** Son dernier commit, tel que l'arbre le voit. */
  head: string
}

export class BranchBroker {
  constructor(
    private readonly db: Db,
    private readonly forge: Forge,
    /** Un jeton GitHub enregistré pour ce compte, passé à la forge s'il existe. */
    private readonly token?: (userId: string) => string | undefined,
  ) {}

  // --- push_branch -----------------------------------------------------------------

  async push(requester: Requester, project: ProjectRow, payload: Record<string, unknown>): Promise<string> {
    this.refuseReviewer(requester)
    const branch = await this.sessionBranch(requester, project, payload.branch)
    const repo = project.workspacePath
    this.refuseMerging(project, branch.name)
    if (!(await gitOk(repo, ['remote', 'get-url', 'origin']))) {
      throw new Refusal("Ce dépôt n'a pas de remote `origin` : il n'y a nulle part où pousser.")
    }

    // Le commit nommé plutôt que la branche : c'est celui qu'on vient de lire dans l'arbre.
    const pushed = await gitResult(
      repo,
      [...INERT, 'push', '--no-verify', '--porcelain', 'origin', `${branch.head}:refs/heads/${branch.name}`],
      { timeout: GIT_NETWORK_TIMEOUT_MS },
    )
    if (pushed.code === 0) {
      const unchanged = /^=\s/m.test(pushed.stdout)
      return unchanged
        ? `\`${branch.name}\` est déjà à jour sur la forge, à ${branch.head.slice(0, 8)}.`
        : `\`${branch.name}\` poussée sur la forge, à ${branch.head.slice(0, 8)}.`
    }

    const output = `${pushed.stdout}\n${pushed.stderr}`
    if (/\[rejected\]|non-fast-forward|fetch first|stale info/.test(output)) {
      const fetched = await gitOk(repo, ['fetch', '--quiet', 'origin', `+refs/heads/${branch.name}:refs/remotes/origin/${branch.name}`], {
        timeout: GIT_NETWORK_TIMEOUT_MS,
      })
      throw new Refusal(
        [
          `La forge a refusé : \`${branch.name}\` y porte des commits que ton arbre n'a pas, et Solera ne pousse jamais en force.`,
          fetched
            ? `Sa version distante est maintenant en \`origin/${branch.name}\` : intègre-la (\`git rebase origin/${branch.name}\` ou \`git merge origin/${branch.name}\`), puis rappelle push_branch.`
            : 'Solera n’a pas pu ramener sa version distante : dis-le à l’utilisateur plutôt que de réécrire ta branche.',
        ].join(' '),
      )
    }
    throw new Refusal(`Solera n'a pas pu pousser \`${branch.name}\` : ${gitMessage(pushed)}`)
  }

  // --- open_pr ---------------------------------------------------------------------

  async openPullRequest(requester: Requester, project: ProjectRow, payload: Record<string, unknown>): Promise<string> {
    this.refuseReviewer(requester)
    const title = typeof payload.title === 'string' ? payload.title.trim() : ''
    if (!title) throw new Refusal('Le paramètre `title` est requis : le titre de la PR.')
    if (title.length > MAX_TITLE_CHARS) throw new Refusal(`Titre trop long (${title.length} caractères, ${MAX_TITLE_CHARS} au plus).`)
    const body = typeof payload.body === 'string' ? payload.body : ''
    if (body.length > MAX_BODY_CHARS) throw new Refusal(`Description trop longue (${body.length} caractères, ${MAX_BODY_CHARS} au plus).`)
    const asked = typeof payload.base === 'string' && payload.base.trim() ? payload.base.trim() : null

    const branch = await this.sessionBranch(requester, project, payload.branch)
    const repo = project.workspacePath

    // Une carte enfant vise la branche de sa parente, comme request_review l'exige.
    let expected: string | null
    try {
      expected = await parentBranchFor(this.db, project, requester.cardId)
    } catch (err) {
      throw new Refusal(errorMessage(err))
    }
    if (expected && asked && asked !== expected) {
      throw new Refusal(`Ta carte appartient à une carte parente : sa PR vise \`${expected}\`, pas \`${asked}\`. Omets \`base\`.`)
    }
    const base = expected ?? asked ?? (await forgeDefaultBranch(repo))
    if (!base) throw new Refusal('Solera ne trouve pas la branche par défaut de ce dépôt : donne `base`.')
    if (base === branch.name) throw new Refusal(`La PR ne peut pas viser sa propre branche \`${base}\`.`)

    const remote = await gitResult(repo, ['ls-remote', '--heads', 'origin', `refs/heads/${branch.name}`], { timeout: GIT_NETWORK_TIMEOUT_MS })
    if (remote.code !== 0) throw new Refusal(`Solera n'a pas pu lire la forge : ${gitMessage(remote)}`)
    const remoteHead = remote.stdout.trim().split(/\s/)[0] ?? ''
    if (remoteHead !== branch.head) {
      throw new Refusal(
        remoteHead
          ? `La forge a \`${branch.name}\` à ${remoteHead.slice(0, 8)}, ton arbre est à ${branch.head.slice(0, 8)} : pousse avec push_branch, puis rappelle open_pr.`
          : `\`${branch.name}\` n'est pas encore sur la forge : pousse-la avec push_branch, puis rappelle open_pr.`,
      )
    }

    let pr
    try {
      pr = await this.forge.createPullRequest(repo, { head: branch.name, base, title, body }, this.token?.(requester.userId))
    } catch (err) {
      if (err instanceof ForgeError) throw new Refusal(err.message)
      throw err
    }
    return [
      `PR #${pr.number} ouverte (${pr.url}), \`${branch.name}\` → \`${base}\`.`,
      requester.cardId ? `Appelle request_review avec ${pr.number} pour lancer sa revue.` : '',
    ]
      .filter(Boolean)
      .join(' ')
  }

  // --- la branche de la session ----------------------------------------------------

  /**
   * La branche que cette session peut pousser : le nom, gardé en base, d'un worktree
   * Solera qui est le sien, son cwd d'abord, puis ceux qu'elle a créés ou écrits et qui ne
   * sont le cwd d'aucune autre session. La racine du projet n'en fait pas partie : sa
   * branche est celle de l'utilisateur.
   *
   * Le nom vient de la base, jamais de l'arbre : une session confinée écrit le HEAD de son
   * worktree et les refs du dépôt commun, et pourrait sinon désigner la branche d'une autre
   * session. Le HEAD doit seulement y être encore.
   */
  private async sessionBranch(requester: Requester, project: ProjectRow, wanted: unknown): Promise<SessionBranch> {
    const live = this.db
      .select({ id: worktrees.id, name: worktrees.name, path: worktrees.path })
      .from(worktrees)
      .where(and(eq(worktrees.projectId, project.id), isNull(worktrees.removedAt)))
      .all()
    const own = live.find((tree) => tree.id === requester.worktreeId)
    const linked = linkedWorktrees(this.db, requester.id, project.id)
      .filter((tree) => tree.id !== requester.worktreeId && !this.otherSessionLivesIn(tree.id, requester.id))
      .map((tree) => live.find((row) => row.id === tree.id))
      .filter((tree) => tree !== undefined)
    const trees = [...(own ? [own] : []), ...linked]
    if (trees.length === 0) {
      throw new Refusal(
        "Cette session n'a pas de worktree Solera à elle : Solera ne pousse que la branche d'un arbre de la session, jamais celle de la racine du projet ni celle de l'arbre d'une autre session. Crée ton arbre avec create_worktree.",
      )
    }

    const name = typeof wanted === 'string' ? wanted.trim() : ''
    let tree: (typeof trees)[number] | undefined
    if (name) {
      tree = trees.find((candidate) => candidate.name === name)
      if (!tree) throw new Refusal(`\`${name}\` n'est la branche d'aucun de tes arbres : tu ne peux pousser que ${list(trees)}.`)
    } else if (trees.length === 1) {
      tree = trees[0]!
    } else {
      throw new Refusal(`Tu as plusieurs arbres (${list(trees)}) : dis laquelle avec \`branch\`.`)
    }

    const checkedOut = await gitLine(tree.path, ['symbolic-ref', '--short', '-q', 'HEAD'])
    if (checkedOut !== tree.name) {
      throw new Refusal(
        `Ton arbre ${tree.path} est sur ${checkedOut ? `\`${checkedOut}\`` : 'une HEAD détachée'}, et Solera n'y pousse que \`${tree.name}\`, sa branche à la création : reviens-y (\`git switch ${tree.name}\`), puis rappelle l'outil.`,
      )
    }
    const head = await gitLine(tree.path, ['rev-parse', '--verify', '-q', `refs/heads/${tree.name}^{commit}`])
    if (!head) throw new Refusal(`Solera ne lit pas le dernier commit de \`${tree.name}\`.`)

    await this.refuseProtected(project, tree.name)
    return { name: tree.name, path: tree.path, head }
  }

  /** L'arbre est-il le cwd d'une autre session ? Sa branche est alors la sienne. */
  private otherSessionLivesIn(worktreeId: string, conversationId: string): boolean {
    return this.db
      .select({ id: conversations.id })
      .from(conversations)
      .where(eq(conversations.worktreeId, worktreeId))
      .all()
      .some((row) => row.id !== conversationId)
  }

  /** La branche par défaut et celles des cartes parentes : le serveur seul y fusionne. */
  private async refuseProtected(project: ProjectRow, name: string): Promise<void> {
    const main = await forgeDefaultBranch(project.workspacePath)
    if (name === main || name === 'main' || name === 'master') {
      throw new Refusal(`\`${name}\` est la branche par défaut du dépôt : Solera n'y pousse pas pour une session. Travaille dans ta branche.`)
    }
    const parent = this.db
      .select({ number: cards.number })
      .from(cards)
      .where(and(eq(cards.projectId, project.id), isNotNull(cards.branch), eq(cards.branch, name)))
      .get()
    if (parent) {
      throw new Refusal(`\`${name}\` est la branche de la carte #${parent.number}, où Solera fusionne les PR de ses étapes : il n'y pousse pas pour une session.`)
    }
  }

  /** Une PR au vert ne bouge plus : Solera la fusionne au commit relu. */
  private refuseMerging(project: ProjectRow, name: string): void {
    const review = this.db
      .select({ prNumber: cardReviews.prNumber, state: cardReviews.state })
      .from(cardReviews)
      .where(and(eq(cardReviews.projectId, project.id), eq(cardReviews.branch, name)))
      .all()
      .find((row) => row.state === 'to_merge' || row.state === 'merging')
    if (review) {
      throw new Refusal(`La PR #${review.prNumber} de \`${name}\` est au vert et Solera la fusionne au commit relu : n'y pousse plus rien.`)
    }
  }

  private refuseReviewer(requester: Requester): void {
    if (reviewOf(this.db, requester.id)) {
      throw new Refusal('Refusé : une session de revue relit sans pousser ni ouvrir de PR.')
    }
  }
}

/**
 * La branche par défaut telle que la forge la dit, pas `refs/remotes/origin/HEAD` : une
 * session confinée écrit les refs du dépôt commun. Null sans réponse de la forge.
 */
async function forgeDefaultBranch(repo: string): Promise<string | null> {
  const answer = await gitResult(repo, ['ls-remote', '--symref', 'origin', 'HEAD'], { timeout: GIT_NETWORK_TIMEOUT_MS })
  if (answer.code !== 0) return null
  return /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(answer.stdout)?.[1] ?? null
}

function list(branches: Array<{ name: string }>): string {
  return branches.map((branch) => `\`${branch.name}\``).join(', ')
}
