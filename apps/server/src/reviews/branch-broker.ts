import { and, eq, isNotNull, isNull } from 'drizzle-orm'
import {
  agentRequests,
  cardReviews,
  cards,
  conversations,
  pushApprovals,
  worktrees,
  type ConversationRow,
  type Db,
  type ProjectRow,
} from '@solera/db'
import { MAX_DECISION_CONTEXT_CHARS } from '@solera/protocol'
import { parentBranchFor } from '../cards/parent-branch.js'
import type { Decisions } from '../decisions/decisions.js'
import { GIT_NETWORK_TIMEOUT_MS, gitLine, gitMessage, gitOk, gitResult } from '../git/exec.js'
import { Refusal } from '../sessions/refusal.js'
import { clip, errorMessage } from '../text.js'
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
 *
 * Un push qui touche la CI du dépôt (`CI_PATHS`) attend l'accord d'une personne (#658) :
 * un workflow réécrit tournerait sur la forge avec les secrets du dépôt. L'accord est une
 * décision déposée au nom de la session, liée au commit exact (`push_approvals`) ; un
 * nouveau commit en redemande une. Les autres pushs partent directement.
 */

type Requester = Pick<ConversationRow, 'id' | 'userId' | 'worktreeId' | 'cardId'>

/** Ce qui définit la CI d'un dépôt GitHub : ses workflows et ses actions locales. */
export const CI_PATHS = ['.github/workflows/', '.github/actions/']

/** Les deux réponses de la décision ; seule la première fait partir le push. */
export const CI_PUSH_OPTIONS = { push: 'Pousser', refuse: 'Ne pas pousser' } as const

/** Ce que la décision liste de fichiers de CI, avant « et N autres ». */
const CI_LISTED_FILES = 30

/** Ce que le message rendu à l'agent nomme de fichiers de CI, avant « et N autres ». */
const CI_NAMED_FILES = 5

/**
 * Les bornes des morceaux variables de la décision, pour que le pire cas (30 fichiers,
 * tous les noms au plus long) tienne sous `MAX_DECISION_CONTEXT_CHARS` sans diff.
 */
const CLIP = { title: 120, branch: 200, file: 120, path: 500, answer: 500, note: 300 } as const

/** Les clôtures du bloc de diff et la mention de troncature, retenues sur la place du diff. */
const DIFF_FRAME_CHARS = 64

/** Ce que l'on passe à git pour que rien du dépôt ne s'exécute : hooks et fsmonitor. */
const INERT = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false']

const MAX_TITLE_CHARS = 256
const MAX_BODY_CHARS = 60_000

/** Ce qu'un push changerait de la CI sur la forge : ses fichiers, et leur diff s'il se lit. */
interface CiChanges {
  files: string[]
  diff: string
  /** Le commit de la forge contre lequel le diff est lu ; null sans base lisible. */
  base: string | null
  /** Pourquoi la base n'est pas celle qu'on attendait, à dire à la personne qui décide. */
  note: string | null
}

/** La réponse d'une personne à la décision, telle que `agent_requests.answer` la garde. */
interface CiAnswer {
  option?: string
  text?: string
  by?: string
}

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
    /** Les décisions, où l'accord d'un push de CI se demande ; sans elles, il est refusé. */
    private readonly decisions: () => Decisions | undefined = () => undefined,
  ) {}

  // --- push_branch -----------------------------------------------------------------

  async push(requester: ConversationRow, project: ProjectRow, payload: Record<string, unknown>): Promise<string> {
    this.refuseReviewer(requester)
    const branch = await this.sessionBranch(requester, project, payload.branch)
    const repo = project.workspacePath
    this.refuseMerging(project, branch.name)
    if (!(await gitOk(repo, ['remote', 'get-url', 'origin']))) {
      throw new Refusal("Ce dépôt n'a pas de remote `origin` : il n'y a nulle part où pousser.")
    }

    const ci = await this.ciChanges(requester, project, branch)
    if (ci) {
      const waiting = this.ciApproval(requester, project, branch, ci)
      if (waiting) return waiting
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

  // --- l'accord d'un push de CI (#658) ---------------------------------------------

  /**
   * Les fichiers de CI que ce push changerait sur la forge, avec leur diff ; null s'il
   * n'en change aucun. La base est lue sur la forge, jamais dans une ref que l'agent
   * écrit : la branche distante si elle existe, sinon celle que sa PR visera.
   */
  private async ciChanges(requester: Requester, project: ProjectRow, branch: SessionBranch): Promise<CiChanges | null> {
    const repo = project.workspacePath
    let target: string | null = branch.name
    let note: string | null = null
    let base = await forgeHead(repo, branch.name)
    if (!base) {
      // La branche de la parente injoignable, la branche par défaut sert de base : la
      // comparaison montre alors plus de CI, jamais moins. La personne qui décide le sait.
      try {
        target = await parentBranchFor(this.db, project, requester.cardId)
      } catch (err) {
        target = null
        note = `La branche de la carte parente n'a pas pu être lue (${errorMessage(err)}) : la comparaison se fait contre la branche par défaut.`
      }
      target ??= await forgeDefaultBranch(repo)
      base = target ? await forgeHead(repo, target) : null
    }
    if (base && target && !(await gitOk(repo, ['cat-file', '-e', `${base}^{commit}`]))) {
      // Un commit que le dépôt n'a pas encore : ramené par le serveur. Un sha ne se forge pas.
      await gitOk(repo, ['fetch', '--quiet', 'origin', `refs/heads/${target}`], { timeout: GIT_NETWORK_TIMEOUT_MS })
      if (!(await gitOk(repo, ['cat-file', '-e', `${base}^{commit}`]))) base = null
    }

    // Sans base lisible, toute la CI de l'arbre compte comme nouvelle : mieux vaut
    // demander pour rien que laisser passer un workflow.
    const listed = base
      ? await gitResult(repo, ['diff', '--no-renames', '--name-only', '-z', `${base}...${branch.head}`, '--', ...CI_PATHS])
      : await gitResult(repo, ['ls-tree', '-r', '-z', '--name-only', branch.head, '--', ...CI_PATHS])
    if (listed.code !== 0) throw new Refusal(`Solera n'a pas pu lire ce que ce push change : ${gitMessage(listed)}`)
    const files = listed.stdout.split('\0').filter(Boolean)
    if (files.length === 0) return null
    const shown = base
      ? await gitResult(repo, ['diff', '--no-renames', '--no-color', `${base}...${branch.head}`, '--', ...CI_PATHS])
      : { stdout: '' }
    return { files, diff: shown.stdout, base, note }
  }

  /**
   * L'accord pour ce commit : null s'il est donné et que le push peut partir, sinon le
   * texte rendu à l'agent. La première fois, la décision est déposée.
   *
   * Seul « Ne pas pousser » refuse pour de bon ce commit. Une réponse en texte libre, une
   * décision retirée ou expirée n'ont rien tranché : le push suivant redemande.
   */
  private ciApproval(requester: ConversationRow, project: ProjectRow, branch: SessionBranch, ci: CiChanges): string | null {
    const asked = this.db
      .select({ answer: agentRequests.answer, resolvedAt: agentRequests.resolvedAt })
      .from(pushApprovals)
      .innerJoin(agentRequests, eq(agentRequests.id, pushApprovals.decisionId))
      .where(
        and(
          eq(pushApprovals.conversationId, requester.id),
          eq(pushApprovals.branch, branch.name),
          eq(pushApprovals.headSha, branch.head),
        ),
      )
      .orderBy(pushApprovals.createdAt)
      .all()
    const files = fileList(ci.files)
    const answers: CiAnswer[] = []
    for (const row of asked) {
      if (row.resolvedAt === null) {
        return `Rien n'est poussé : ce commit modifie la CI (${files}) et attend toujours l'accord de l'utilisateur. Termine ton tour ; sa réponse t'arrivera en message, et tu rappelleras push_branch.`
      }
      const answer: CiAnswer = row.answer ? JSON.parse(row.answer) : {}
      if (answer.option === CI_PUSH_OPTIONS.push && answer.by === 'user') return null
      answers.push(answer)
    }
    const refused = answers.find((answer) => answer.option === CI_PUSH_OPTIONS.refuse)
    if (refused) {
      throw new Refusal(
        [
          `L'utilisateur a refusé ce push, qui modifie la CI (${files}) : Solera ne poussera pas ${branch.head.slice(0, 8)}.`,
          refused.text?.trim() ? `Il a ajouté : « ${clip(refused.text.trim(), CLIP.answer)} ».` : '',
          'Retire ces changements de ta branche, ou demande-lui ce qu’il veut ; un nouveau commit qui touche la CI redemandera son accord.',
        ]
          .filter(Boolean)
          .join(' '),
      )
    }
    const unsettled = answers.at(-1)?.text?.trim()

    const decisions = this.decisions()
    if (!decisions) {
      throw new Refusal(
        `Ce push modifie la CI (${files}) et demande l'accord d'une personne, que cette instance ne sait pas recueillir : demande à l'utilisateur de pousser lui-même.`,
      )
    }
    let id: string
    try {
      id = decisions.file(requester, project, {
        question: `Pousser \`${clip(branch.name, CLIP.branch)}\` à ${branch.head.slice(0, 8)} ? Ce push modifie la CI du dépôt.`,
        context: ciContext(requester, branch, ci),
        options: [CI_PUSH_OPTIONS.push, CI_PUSH_OPTIONS.refuse],
      })
    } catch (err) {
      if (!(err instanceof Refusal)) throw err
      throw new Refusal(
        `Rien n'est poussé : ce commit modifie la CI (${files}) et attend l'accord de l'utilisateur, que Solera n'a pas pu lui demander. ${err.message} Une fois l'autre décision tranchée, rappelle push_branch : Solera demandera alors l'accord pour ce push.`,
      )
    }
    this.db
      .insert(pushApprovals)
      .values({ decisionId: id, projectId: project.id, conversationId: requester.id, branch: branch.name, headSha: branch.head, createdAt: Date.now() })
      .run()
    return [
      unsettled ? `L'utilisateur a répondu sans choisir « ${CI_PUSH_OPTIONS.push} » ni « ${CI_PUSH_OPTIONS.refuse} » (« ${clip(unsettled, CLIP.answer)} ») : Solera lui redemande son accord.` : '',
      `Rien n'est poussé : ce commit modifie la CI (${files}), et Solera demande l'accord de l'utilisateur avant de le pousser. Termine ton tour ; sa réponse t'arrivera en message, et tu rappelleras push_branch.`,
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

/** Le commit d'une branche sur la forge ; null si elle n'y est pas, ou sans réponse. */
async function forgeHead(repo: string, branch: string): Promise<string | null> {
  const answer = await gitResult(repo, ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`], { timeout: GIT_NETWORK_TIMEOUT_MS })
  if (answer.code !== 0) return null
  return answer.stdout.trim().split(/\s/)[0] || null
}

function list(branches: Array<{ name: string }>): string {
  return branches.map((branch) => `\`${branch.name}\``).join(', ')
}

/** Les fichiers de CI, pour l'agent : les premiers, puis leur nombre. */
function fileList(files: string[]): string {
  const named = files.slice(0, CI_NAMED_FILES).map((file) => `\`${clip(file, CLIP.file)}\``)
  return files.length > CI_NAMED_FILES ? `${named.join(', ')} et ${files.length - CI_NAMED_FILES} autres` : named.join(', ')
}

/**
 * Le contexte de la décision, sous `MAX_DECISION_CONTEXT_CHARS` quoi qu'il arrive : les
 * noms sont rognés, la liste des fichiers bornée, et le diff prend la place qui reste.
 * Tronqué ou absent, il renvoie au commit dans l'arbre, qui n'est pas encore sur la forge.
 */
function ciContext(requester: Pick<ConversationRow, 'title'>, branch: SessionBranch, ci: CiChanges): string {
  const listed = ci.files.slice(0, CI_LISTED_FILES).map((file) => `- \`${clip(file, CLIP.file)}\``)
  if (ci.files.length > CI_LISTED_FILES) listed.push(`- … et ${ci.files.length - CI_LISTED_FILES} autres`)
  const head = [
    `La session « ${clip(requester.title, CLIP.title)} » demande à Solera de pousser \`${clip(branch.name, CLIP.branch)}\` (commit \`${branch.head}\`). Il change ${ci.files.length} fichier${ci.files.length > 1 ? 's' : ''} de CI : sur la forge, ces workflows tourneront avec les secrets du dépôt.`,
    ...(ci.note ? ['', clip(ci.note, CLIP.note)] : []),
    '',
    ...listed,
    '',
  ].join('\n')
  // Toute la CI que le push change, pas seulement son dernier commit : elle a pu changer plus tôt.
  const tree = clip(branch.path, CLIP.path)
  const whole = ci.base
    ? `Ce push n'est pas encore sur la forge : il se relit en entier dans l'arbre de la session, \`git -C ${tree} diff ${ci.base}...${branch.head} -- ${CI_PATHS.join(' ')}\`.`
    : `La forge n'a pas de base lisible pour ce push : toute la CI de la branche compte comme nouvelle. Elle se relit dans l'arbre de la session, \`git -C ${tree} show ${branch.head}:.github/\` puis chaque fichier listé.`
  const rule = `Seul « ${CI_PUSH_OPTIONS.push} » le fait partir ; une réponse en texte libre ne tranche rien, et le prochain push redemandera.`
  const diff = ci.diff.trimEnd()
  // Ce qui reste au diff, clôtures et mention de troncature comprises.
  const room = MAX_DECISION_CONTEXT_CHARS - head.length - whole.length - rule.length - DIFF_FRAME_CHARS
  const parts = [head]
  if (!diff) {
    parts.push(whole)
  } else if (diff.length <= room) {
    parts.push(['```diff', diff, '```'].join('\n'))
  } else {
    parts.push(['```diff', diff.slice(0, Math.max(room, 0)), '… (tronqué)', '```'].join('\n'), whole)
  }
  parts.push('', rule)
  return parts.join('\n')
}
