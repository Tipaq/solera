import { randomUUID } from 'node:crypto'
import { and, eq, inArray, lt } from 'drizzle-orm'
import {
  cardReviews,
  cards,
  conversations,
  projects,
  writeTransaction,
  type CardReviewRow,
  type ConversationRow,
  type Db,
  type ProjectRow,
} from '@solera/db'
import { formatSessionMessage, type AgentConfig, type AgentKind } from '@solera/protocol'
import { settleCardColumn } from '../cards/derived-column.js'
import { addCardNote } from '../cards/notes.js'
import { parentBranchFor } from '../cards/parent-branch.js'
import { createConversation } from '../conversations/create.js'
import { environmentOf } from '../environments/environments.js'
import { gitLine } from '../git/exec.js'
import { EnvironmentUnavailableError } from '../environments/provider.js'
import type { AppContext } from '../http/context.js'
import { postSessionMessage } from '../sessions/messages.js'
import { Refusal } from '../sessions/refusal.js'
import type { SessionManager } from '../sessions/session-manager.js'
import { errorMessage } from '../text.js'
import { resolveConversationCwd } from '../workspace.js'
import { linkedWorktrees } from '../worktrees/linked.js'
import { ForgeError, type Forge } from './forge.js'

/** Au-delà, une fusion marquée en cours est réputée interrompue par un redémarrage. */
const STALE_MERGE_MS = 5 * 60_000

/** Un verdict tient dans un message entre sessions, comme `MAX_SESSION_MESSAGE_CHARS`. */
const MAX_REVIEW_SUMMARY_CHARS = 4000

/** Ce que la revue demande au daemon : la configuration qu'aurait une session lancée. */
export type ReviewerConfig = (agent: AgentKind, project: ProjectRow, userId: string) => Promise<AgentConfig>

/** Les PR relues à la fois par le balayage de fusion. */
const RECONCILE_CONCURRENCY = 4

/**
 * La revue d'une PR de carte, en boucle avec la session qui l'a écrite (#68).
 *
 * 1. L'auteur pousse, ouvre sa PR et la signale (`request_review`). Solera lit la PR sur
 *    la forge, vérifie que c'est bien la branche de l'auteur et qu'elle est poussée
 *    jusqu'à son dernier commit, puis lance une session de revue dans le même arbre.
 * 2. La revue relit, lance les vérifications et rend son verdict (`submit_review`).
 *    `changes` repart à l'auteur en message ; `approve` range la carte « à vérifier ».
 * 3. L'auteur corrige, pousse et resignale : la même session de revue est réveillée,
 *    pour garder ce qu'elle a déjà lu. Un commit déjà relu ne relance rien.
 *
 * Le serveur ne garde que l'état que lit le pilotage (`reviewing`, `to_merge`, `merged`,
 * bloqué), la fusion et le lancement de la relectrice. Le reste est une consigne : faut-il
 * une revue, combien de tours avant de demander à l'utilisateur, qui fusionne une PR qui
 * ne vise pas la branche d'une carte mère, où poser le verdict.
 *
 * **Aucune session ne fusionne.** Le mode auto refuse `gh pr merge` aux sessions, et la
 * fusion d'une sous-carte dans la branche de sa carte mère est faite par le serveur.
 *
 * Les textes rendus sont rédigés pour le modèle, comme le reste des outils.
 */
export class Reviews {
  constructor(
    private readonly ctx: AppContext,
    private readonly sessions: SessionManager,
    private readonly forge: Forge,
    private readonly reviewerConfig: ReviewerConfig,
    /** Un jeton GitHub enregistré pour ce compte, passé à la forge s'il existe. */
    private readonly token?: (userId: string) => string | undefined,
  ) {}

  // --- request_review, par l'auteur ------------------------------------------------

  async request(requester: ConversationRow, project: ProjectRow, payload: Record<string, unknown>): Promise<string> {
    const ref = typeof payload.pr === 'number' ? String(payload.pr) : typeof payload.pr === 'string' ? payload.pr.trim() : ''
    if (!ref) throw new Refusal('Le paramètre `pr` est requis : le numéro ou l’URL de la PR que tu viens d’ouvrir.')

    if (reviewOf(this.ctx.db, requester.id)) {
      throw new Refusal('Refusé : cette session est la revue d’une PR, pas son auteure. Rends ton verdict avec submit_review.')
    }
    const card = requester.cardId
      ? this.ctx.db.select().from(cards).where(and(eq(cards.id, requester.cardId), eq(cards.projectId, project.id))).get()
      : undefined
    if (!card) {
      throw new Refusal(
        "Cette session n'est rattachée à aucune carte : la revue relit une PR au regard de la carte qu'elle traite. Rattache-la avec link_card, ou demande une relecture à l'utilisateur.",
      )
    }

    const cwd = resolveConversationCwd(this.ctx.db, requester)
    if (!cwd) throw new Refusal('Cette session n’a pas de répertoire de travail : il n’y a pas de branche à relire.')

    let pr
    try {
      pr = await this.forge.readPullRequest(cwd, ref, this.token?.(requester.userId))
    } catch (err) {
      if (err instanceof ForgeError) throw new Refusal(err.message)
      throw err
    }
    if (pr.state !== 'OPEN') {
      throw new Refusal(`La PR #${pr.number} est ${pr.state === 'MERGED' ? 'déjà fusionnée' : 'fermée'} : il n'y a rien à relire.`)
    }
    const tree = await this.authorTree(requester, project, cwd, pr.head, pr.number)
    if (pr.headSha !== tree.head) {
      throw new Refusal(
        `Ta branche n'est pas poussée jusqu'à ton dernier commit (la PR s'arrête à ${pr.headSha.slice(0, 8)}, ton arbre est à ${tree.head.slice(0, 8)}). Pousse, puis rappelle request_review.`,
      )
    }
    // Une carte enfant se fusionne dans la branche de sa parente, jamais directement dans
    // la branche par défaut : c'est la parente qui y part, d'un geste de l'utilisateur.
    let expected: string | null
    try {
      expected = await parentBranchFor(this.ctx.db, project, card.id)
    } catch (err) {
      throw new Refusal(errorMessage(err))
    }
    if (expected && pr.base !== expected) {
      throw new Refusal(
        `La carte #${card.number} appartient à une carte parente : sa PR doit viser la branche \`${expected}\`, et la #${pr.number} vise \`${pr.base}\`. Change sa base (\`gh pr edit ${pr.number} --base ${expected}\`), rebase ta branche dessus si besoin, pousse, puis rappelle request_review.`,
      )
    }
    const dirty = await gitLine(tree.path, ['status', '--porcelain', '--untracked-files=no'])
    if (dirty) {
      throw new Refusal(
        'Ton arbre a des modifications non commitées : la revue y lance les vérifications, et elle relirait autre chose que la PR. Commite et pousse, ou mets-les de côté, puis rappelle request_review.',
      )
    }

    const now = Date.now()
    const existing = this.ctx.db
      .select()
      .from(cardReviews)
      .where(and(eq(cardReviews.projectId, project.id), eq(cardReviews.prNumber, pr.number)))
      .get()

    if (!existing) {
      const id = randomUUID()
      this.ctx.db
        .insert(cardReviews)
        .values({
          id,
          projectId: project.id,
          cardId: card.id,
          authorConversationId: requester.id,
          prNumber: pr.number,
          prUrl: pr.url,
          branch: pr.head,
          base: pr.base,
          headSha: pr.headSha,
          round: 1,
          state: 'reviewing',
          createdAt: now,
          updatedAt: now,
        })
        .run()
      let reviewer: ConversationRow
      try {
        reviewer = await this.launchReviewer(id, requester, project, card, tree.worktreeId)
      } catch (err) {
        // Pas de ligne orpheline : un nouvel appel doit pouvoir relancer la revue.
        this.ctx.db.delete(cardReviews).where(eq(cardReviews.id, id)).run()
        throw err
      }
      this.settle(card.id, requester.id)
      this.note(card.id, requester.id, `PR #${pr.number} ouverte (${pr.url}), \`${pr.head}\` → \`${pr.base}\` : revue lancée (tour 1).`)
      return [
        `Revue lancée sur la PR #${pr.number} (\`${pr.head}\` → \`${pr.base}\`), tour 1 : session « ${reviewer.title} », id ${reviewer.id}.`,
        "Elle travaille dans ton arbre : n'y modifie rien tant qu'elle relit. Termine ton tour ; son verdict t'arrivera en message.",
        'Ne fusionne pas la PR toi-même.',
      ].join('\n')
    }

    if (existing.authorConversationId !== requester.id) {
      throw new Refusal(`La PR #${pr.number} a été signalée par une autre session : c'est elle qui en suit la revue.`)
    }
    if (existing.state === 'closed') {
      throw new Refusal(`La revue de la PR #${pr.number} est close : il n'y a plus rien à relire.`)
    }
    if (existing.state === 'to_merge' || existing.state === 'merging' || existing.state === 'merged') {
      throw new Refusal(
        `La PR #${pr.number} est au vert et Solera la fusionne dans \`${existing.base}\` dès que ta session est au repos : n'y pousse plus rien. Termine ton tour.`,
      )
    }
    if (existing.state === 'reviewing') {
      throw new Refusal(
        `La revue de la PR #${pr.number} est déjà en cours (tour ${existing.round}). Termine ton tour : son verdict t'arrivera en message, et tes commits poussés depuis seront relus au tour suivant.`,
      )
    }
    if (pr.headSha === existing.reviewedSha) {
      throw new Refusal(
        `Le commit ${pr.headSha.slice(0, 8)} a déjà été relu : rien n'a bougé depuis le dernier verdict. Corrige, commite, pousse, puis rappelle request_review.`,
      )
    }

    const round = existing.round + 1
    this.ctx.db
      .update(cardReviews)
      .set({ headSha: pr.headSha, round, state: 'reviewing', updatedAt: now })
      .where(eq(cardReviews.id, existing.id))
      .run()
    if (existing.reviewerConversationId) {
      this.send(project.id, requester, existing.reviewerConversationId, [
        `Nouveau tour de revue sur la PR #${pr.number} : tour ${round}.`,
        `La branche \`${pr.head}\` est maintenant à \`${pr.headSha}\` (relu au tour précédent : \`${existing.reviewedSha?.slice(0, 8) ?? '?'}\`).`,
        `Relis ce qui a changé depuis (\`git diff ${existing.reviewedSha ?? `origin/${pr.base}`}..HEAD\`), vérifie que tes demandes sont traitées, relance les vérifications, puis rends ton verdict avec submit_review.`,
      ].join('\n'))
    }
    this.settle(card.id, requester.id)
    this.note(card.id, requester.id, `PR #${pr.number} : nouveau tour de revue (tour ${round}), à \`${pr.headSha.slice(0, 8)}\`.`)
    return [
      `Revue relancée sur la PR #${pr.number}, tour ${round}.`,
      "Termine ton tour ; le verdict t'arrivera en message. N'écris rien dans l'arbre tant qu'elle relit.",
    ].join('\n')
  }

  /**
   * L'arbre de l'auteure où la branche de la PR est extraite : son répertoire de travail
   * d'abord, puis les worktrees Solera qui lui sont rattachés (#323). Une session lancée à
   * la racine qui crée son arbre par `create_worktree` y travaille sans y avoir son cwd,
   * et c'est là que la revue doit relire.
   */
  private async authorTree(
    requester: ConversationRow,
    project: ProjectRow,
    cwd: string,
    head: string,
    prNumber: number,
  ): Promise<{ path: string; head: string; worktreeId: string | null }> {
    const candidates = [
      { path: cwd, worktreeId: requester.worktreeId },
      ...linkedWorktrees(this.ctx.db, requester.id, project.id)
        .filter((tree) => tree.path !== cwd)
        .map((tree) => ({ path: tree.path, worktreeId: tree.id })),
    ]
    const seen: string[] = []
    for (const candidate of candidates) {
      const branch = await gitLine(candidate.path, ['symbolic-ref', '--short', '-q', 'HEAD'])
      if (branch === head) {
        const local = await gitLine(candidate.path, ['rev-parse', 'HEAD'])
        if (local) return { ...candidate, head: local }
      }
      seen.push(branch ? `« ${branch} »` : 'aucune branche (HEAD détachée, ou pas un dépôt)')
    }
    const where = candidates.length === 1 ? `ton arbre est sur ${seen[0]}` : `tes arbres sont sur ${seen.join(', ')}`
    throw new Refusal(
      `La PR #${prNumber} propose la branche « ${head} », et ${where} : la revue relirait autre chose que ton travail. Signale la PR de ta branche, ou crée ton arbre par create_worktree.`,
    )
  }

  // --- submit_review, par la revue -------------------------------------------------

  submit(requester: ConversationRow, project: ProjectRow, payload: Record<string, unknown>): string {
    const review = reviewOf(this.ctx.db, requester.id)
    if (!review) {
      throw new Refusal("Cette session n'est la revue d'aucune PR : submit_review sert à la session que Solera lance pour relire.")
    }
    const verdict = payload.verdict
    if (verdict !== 'approve' && verdict !== 'changes') {
      throw new Refusal('Le paramètre `verdict` vaut `approve` ou `changes`.')
    }
    const summary = typeof payload.summary === 'string' ? payload.summary.trim() : ''
    if (!summary) throw new Refusal('Le paramètre `summary` est requis : ce que tu as relu, et pour `changes`, ce que l’auteur doit corriger.')
    if (summary.length > MAX_REVIEW_SUMMARY_CHARS) {
      throw new Refusal(
        `Résumé trop long (${summary.length} caractères, ${MAX_REVIEW_SUMMARY_CHARS} au plus) : le détail va dans tes commentaires sur la PR.`,
      )
    }

    if (review.state !== 'reviewing') {
      throw new Refusal(
        `Aucun tour de revue n'est en cours sur la PR #${review.prNumber} (${review.state === 'changes' ? "l'auteur corrige" : review.state === 'approved' ? 'déjà au vert' : 'revue close'}). Termine ton tour : un nouveau commit te reviendra en message.`,
      )
    }

    const author = this.ctx.db.select().from(conversations).where(eq(conversations.id, review.authorConversationId)).get()
    const now = Date.now()
    const tag = `PR #${review.prNumber}`

    if (verdict === 'approve' && this.mergesIntoParent(review)) {
      this.ctx.db
        .update(cardReviews)
        .set({ state: 'to_merge', reviewedSha: review.headSha, updatedAt: now })
        .where(eq(cardReviews.id, review.id))
        .run()
      this.settle(review.cardId, requester.id)
      this.note(review.cardId, requester.id, `Revue au vert, ${tag} au tour ${review.round} : Solera la fusionne dans \`${review.base}\`.\n\n${summary}`)
      if (author) {
        this.send(project.id, requester, author.id, [
          `Revue au vert : ${tag} acceptée au tour ${review.round}.`,
          summary,
          `Solera la fusionne en squash dans \`${review.base}\`, la branche de la carte parente, dès que ta session est au repos, puis passe la carte en terminé. N'y pousse plus rien et ne la fusionne pas toi-même. Laisse une note sur la carte, puis termine ton tour.`,
        ].join('\n\n'))
      }
      return `Verdict enregistré : ${tag} au vert. Solera la fusionne dans \`${review.base}\` dès que la session auteure est au repos. Termine ton tour.`
    }

    if (verdict === 'approve') {
      this.ctx.db
        .update(cardReviews)
        .set({ state: 'approved', reviewedSha: review.headSha, updatedAt: now })
        .where(eq(cardReviews.id, review.id))
        .run()
      this.settle(review.cardId, requester.id)
      this.note(review.cardId, requester.id, `Revue au vert, ${tag} au tour ${review.round}.\n\n${summary}`)
      if (author) {
        this.send(project.id, requester, author.id, [
          `Revue au vert : ${tag} acceptée au tour ${review.round}.`,
          summary,
          "Ne fusionne pas la PR toi-même : la fusion n'est pas le geste d'une session. Laisse une note sur la carte, puis termine ton tour : Solera l'a rangée « à vérifier ».",
        ].join('\n\n'))
      }
      return `Verdict enregistré : ${tag} au vert. La session auteure est prévenue. Termine ton tour.`
    }

    this.ctx.db
      .update(cardReviews)
      .set({ state: 'changes', reviewedSha: review.headSha, updatedAt: now })
      .where(eq(cardReviews.id, review.id))
      .run()
    this.settle(review.cardId, requester.id)
    this.note(review.cardId, requester.id, `Revue : corrections demandées sur ${tag} (tour ${review.round}).\n\n${summary}`)
    if (author) {
      this.send(project.id, requester, author.id, [
        `Revue : corrections demandées sur ${tag} (tour ${review.round}).`,
        summary,
        `Corrige, commite et pousse, puis rappelle request_review avec la même PR : la revue repartira sur ton nouveau commit. Si tu n'es pas d'accord avec une demande, dis-le à la revue avec send_session_message (to="${requester.id}") plutôt que de l'ignorer.`,
      ].join('\n\n'))
    }
    return `Verdict enregistré : corrections demandées sur ${tag}, tour ${review.round}. La session auteure les reçoit en message ; son prochain commit te reviendra. Termine ton tour.`
  }

  // --- la fusion dans la branche de la parente --------------------------------------

  /**
   * Fusionne les PR au vert qui visent la branche de leur carte parente, une fois leur
   * session auteure au repos : fusionner sous une session qui travaille encore, c'est
   * livrer ce qu'elle n'a pas fini de dire. Appelé par le balayage des demandes.
   *
   * En squash, au commit relu (`--match-head-commit`) : un commit poussé après le verdict
   * fait échouer la fusion plutôt que de passer sans revue. Et sans supprimer la branche,
   * dont le worktree porte encore la session.
   */
  async mergeReady(): Promise<void> {
    await this.reconcileMerged()
    // Un `merging` resté en plan par un redémarrage repasse en file : relire la PR dira
    // s'il avait abouti.
    this.ctx.db
      .update(cardReviews)
      .set({ state: 'to_merge' })
      .where(and(eq(cardReviews.state, 'merging'), lt(cardReviews.updatedAt, Date.now() - STALE_MERGE_MS)))
      .run()

    const ready = this.ctx.db
      .select({ review: cardReviews, status: conversations.status })
      .from(cardReviews)
      .innerJoin(conversations, eq(conversations.id, cardReviews.authorConversationId))
      .where(eq(cardReviews.state, 'to_merge'))
      .all()
    for (const { review, status } of ready) {
      if (status === 'running' || status === 'awaiting_input') continue
      const claimed = this.ctx.db
        .update(cardReviews)
        .set({ state: 'merging', updatedAt: Date.now() })
        .where(and(eq(cardReviews.id, review.id), eq(cardReviews.state, 'to_merge')))
        .run()
      if (claimed.changes === 0) continue
      await this.merge(review)
    }
  }

  private async merge(review: CardReviewRow): Promise<void> {
    const project = this.ctx.db.select().from(projects).where(eq(projects.id, review.projectId)).get()
    const author = this.ctx.db.select().from(conversations).where(eq(conversations.id, review.authorConversationId)).get()
    if (!project || !author) {
      this.ctx.db.update(cardReviews).set({ state: 'closed', updatedAt: Date.now() }).where(eq(cardReviews.id, review.id)).run()
      return
    }
    // Les messages viennent de la revue, l'interlocutrice de l'auteure dans cette boucle.
    const sender =
      (review.reviewerConversationId
        ? this.ctx.db.select().from(conversations).where(eq(conversations.id, review.reviewerConversationId)).get()
        : undefined) ?? author
    const token = this.token?.(author.userId)
    const tag = `PR #${review.prNumber}`
    try {
      const pr = await this.forge.readPullRequest(project.workspacePath, String(review.prNumber), token)
      if (pr.state === 'CLOSED') throw new ForgeError(`${tag} a été fermée sans être fusionnée.`)
      if (pr.state === 'OPEN') {
        if (pr.base !== review.base) throw new ForgeError(`${tag} vise désormais \`${pr.base}\`, et non \`${review.base}\`.`)
        await this.forge.mergePullRequest(project.workspacePath, review.prNumber, review.reviewedSha ?? review.headSha, token)
      }
    } catch (err) {
      const reason = errorMessage(err)
      this.ctx.db.update(cardReviews).set({ state: 'merge_failed', updatedAt: Date.now() }).where(eq(cardReviews.id, review.id)).run()
      this.settle(review.cardId, sender.id)
      this.note(review.cardId, sender.id, `Fusion de ${tag} dans \`${review.base}\` impossible : ${reason}`)
      this.send(project.id, sender, author.id, [
        `Solera n'a pas pu fusionner ${tag} dans \`${review.base}\` : ${reason}`,
        "S'il faut rebaser ou corriger, fais-le, pousse, puis rappelle request_review : un nouveau commit repasse par la revue. Sinon, dis-le à l'utilisateur.",
      ].join('\n\n'))
      return
    }

    this.markMerged(review)
    this.note(review.cardId, sender.id, `${tag} fusionnée en squash dans \`${review.base}\`, la branche de la carte parente : carte terminée. La branche \`${review.branch}\` et son worktree restent en place.`)
    this.send(project.id, sender, author.id, [
      `${tag} est fusionnée dans \`${review.base}\`, et la carte est terminée.`,
      "Ta branche et ton worktree restent en place jusqu'à la clôture de la carte : n'y pousse plus rien pour elle. Si le résultat est vérifié, propose de la clore avec `update_cards` et `close: true` ; sinon vérifie-le d'abord. Puis termine ton tour.",
    ].join('\n\n'))
  }

  /** La revue passe à `merged`, et la colonne de la carte se déduit de ce fait. */
  private markMerged(review: CardReviewRow): void {
    const now = Date.now()
    writeTransaction(this.ctx.db, (tx) => {
      tx.update(cardReviews).set({ state: 'merged', updatedAt: now }).where(eq(cardReviews.id, review.id)).run()
      settleCardColumn(tx, review.cardId, { userId: null, at: now })
    })
  }

  /**
   * Une PR fusionnée à la main (sur GitHub, par l'utilisateur) pendant que sa
   * revue est `reviewing`, `changes` ou `approved` : aucun webhook ne le dit, on relit la PR
   * à chaque balayage. Sans cela la revue resterait ouverte et le pilotage attendrait.
   */
  private async reconcileMerged(): Promise<void> {
    const open = this.ctx.db
      .select({ review: cardReviews, userId: conversations.userId })
      .from(cardReviews)
      .innerJoin(conversations, eq(conversations.id, cardReviews.authorConversationId))
      .where(inArray(cardReviews.state, ['reviewing', 'changes', 'approved']))
      .all()
    // Les lectures de la forge se font par lots bornés : une par revue ouverte, en file,
    // retardait la fusion qui suit. Le marquage, lui, reste séquentiel (transactions).
    const merged: CardReviewRow[] = []
    for (let i = 0; i < open.length; i += RECONCILE_CONCURRENCY) {
      const batch = open.slice(i, i + RECONCILE_CONCURRENCY)
      const states = await Promise.all(
        batch.map(async ({ review, userId }) => {
          const project = this.ctx.db.select().from(projects).where(eq(projects.id, review.projectId)).get()
          if (!project) return false
          try {
            const pr = await this.forge.readPullRequest(project.workspacePath, String(review.prNumber), this.token?.(userId))
            return pr.state === 'MERGED'
          } catch {
            // La forge ne répond pas : au prochain balayage.
            return false
          }
        }),
      )
      batch.forEach(({ review }, index) => {
        if (states[index]) merged.push(review)
      })
    }
    for (const review of merged) {
      this.markMerged(review)
      this.note(review.cardId, review.authorConversationId, `PR #${review.prNumber} fusionnée dans \`${review.base}\` hors de Solera : revue close, carte terminée.`)
    }
  }

  /** La PR vise-t-elle la branche de la parente de sa carte ? Alors le vert fusionne. */
  private mergesIntoParent(review: CardReviewRow): boolean {
    const card = this.ctx.db.select({ parentId: cards.parentId }).from(cards).where(eq(cards.id, review.cardId)).get()
    if (!card?.parentId) return false
    const parent = this.ctx.db.select({ branch: cards.branch }).from(cards).where(eq(cards.id, card.parentId)).get()
    return parent?.branch === review.base
  }

  // --- le reste -------------------------------------------------------------------

  /**
   * Lance la session de revue, dans l'arbre de l'auteur et sur la même carte.
   *
   * Créée sans premier message, rattachée à la revue, puis lancée : son serveur MCP et
   * son briefing ne naissent qu'avec le premier message, et c'est en lisant la ligne
   * qu'ils lui ouvrent `submit_review` et la savent relectrice.
   */
  private async launchReviewer(
    reviewId: string,
    author: ConversationRow,
    project: ProjectRow,
    card: { id: string; number: number; title: string },
    worktreeId: string | null,
  ): Promise<ConversationRow> {
    const review = this.ctx.db.select().from(cardReviews).where(eq(cardReviews.id, reviewId)).get()!
    const config = await this.reviewerConfig(author.agent, project, author.userId)
    let row: ConversationRow
    try {
      row = await createConversation(this.ctx.db, this.sessions, {
        projectId: project.id,
        userId: author.userId,
        agent: author.agent,
        config,
        worktreeId,
        cardId: card.id,
        title: `Revue de la PR #${review.prNumber} (#${card.number})`,
        origin: null,
        // Elle lit l'arbre de l'auteur comme il le voit, dans son environnement, en auto
        // mode (D15).
        environment: environmentOf(author),
        autonomous: { confined: null, launch: 'delegated' },
      })
    } catch (err) {
      if (err instanceof EnvironmentUnavailableError) {
        this.note(card.id, author.id, `Relecture de la PR #${review.prNumber} non lancée : ${err.message}`)
      }
      throw err
    }
    this.ctx.db.update(cardReviews).set({ reviewerConversationId: row.id }).where(eq(cardReviews.id, reviewId)).run()
    try {
      await this.sessions.sendMessage(
        row.id,
        randomUUID(),
        formatSessionMessage({
          kind: 'launch',
          from: author.id,
          title: author.title,
          agent: author.agent,
          messageId: reviewId,
          body: reviewerMission(review, card),
        }),
        [],
        [],
        [],
      )
    } catch (err) {
      this.ctx.db.delete(conversations).where(eq(conversations.id, row.id)).run()
      throw err
    }
    return row
  }

  private send(projectId: string, from: ConversationRow, to: string, body: string): void {
    postSessionMessage(this.ctx.db, { projectId, from: from.id, to, body })
  }

  /** Recale la colonne de la carte sur ses faits : voir `settleCardColumn`. */
  private settle(cardId: string, conversationId?: string): void {
    settleCardColumn(this.ctx.db, cardId, { userId: null, conversationId })
  }

  private note(cardId: string, conversationId: string, body: string): void {
    addCardNote(this.ctx.db, { cardId, conversationId, body })
  }
}

/** La revue que cette conversation mène, si elle en mène une. */
export function reviewOf(db: Db, conversationId: string): CardReviewRow | undefined {
  if (!conversationId) return undefined
  return db.select().from(cardReviews).where(eq(cardReviews.reviewerConversationId, conversationId)).get()
}

/** La mission de la session de revue, au premier tour. */
function reviewerMission(review: CardReviewRow, card: { number: number; title: string }): string {
  return [
    `Relis la PR #${review.prNumber} (${review.prUrl}) de la carte #${card.number} « ${card.title} » : la branche \`${review.branch}\`, vers \`${review.base}\`. Tu es la revue, pas l'auteure, et tu travailles dans son arbre : **n'y modifie, n'y commite et n'y pousse rien.**`,
    '',
    `1. Lis la carte avec \`read_card\` (${card.number}) : c'est elle qui dit ce que la PR doit faire.`,
    `2. \`git fetch origin\`, puis lis \`git diff origin/${review.base}...HEAD\` et \`git log origin/${review.base}..HEAD\`.`,
    `3. Lance les vérifications que les consignes du dépôt prévoient (AGENTS.md, CLAUDE.md : typecheck, lint, tests). Aucune CI ne les joue à ta place.`,
    `4. Invoque la skill \`solera:code-review\` sur \`origin/${review.base}...HEAD\`, sur ses deux axes : les standards du dépôt et la spec de la carte. Vérifie aussi les cas limites.`,
    `5. Si tu le peux, pose tes remarques sur la PR (\`gh pr review ${review.prNumber} --comment\`). N'approuve pas et ne fusionne pas sur GitHub.`,
    `6. Rends ton verdict avec \`submit_review\` : \`approve\` s'il ne reste rien de bloquant, \`changes\` sinon, avec un résumé que l'auteure peut suivre sans te relire (quoi corriger, où, pourquoi). Un détail de style ne justifie pas un tour de plus.`,
    '',
    `Puis termine ton tour. Si l'auteure corrige, son nouveau commit te reviendra en message pour le tour suivant. Le nombre de tours avant de demander à l'utilisateur est dans les consignes du projet.`,
  ].join('\n')
}

