import { eq } from 'drizzle-orm'
import { z } from 'zod4'
import { cardReviews } from '@solera/db'
import type { AppContext } from '../http/context.js'
import { performRequest } from '../mcp/requests.js'
import { defineTool, listedAs, projectSession, toolText, type McpCaller } from '../mcp/tools.js'

/**
 * Les deux bouts de la revue d'une PR (#68), servis par le serveur (ADR 0004) :
 * `request_review` pour la session qui a écrit le code, `submit_review` pour celle que
 * Solera lance pour la relire. Une session est l'une ou l'autre, jamais les deux, et
 * c'est la ligne de la revue qui le dit : elle est écrite avant le premier message de la
 * relectrice.
 *
 * Avant eux, `push_branch` et `open_pr` (#417) : l'auteure pousse et ouvre sa PR par le
 * serveur, qui garde les identifiants (`branch-broker.ts`).
 */

function isReviewer(caller: McpCaller, app: AppContext): boolean {
  if (caller.kind !== 'session') return false
  return Boolean(
    app.db
      .select({ id: cardReviews.id })
      .from(cardReviews)
      .where(eq(cardReviews.reviewerConversationId, caller.grant.conversationId))
      .get(),
  )
}

export const requestReviewTool = defineTool({
  name: 'request_review',
  description:
    "Signale la PR que tu viens d'ouvrir pour ta carte, et lance sa revue : Solera lit la PR sur GitHub, vérifie qu'elle propose ta branche et qu'elle est poussée jusqu'à ton dernier commit, puis lance une session de revue dans ton arbre. Son verdict t'arrive en message ; s'il demande des corrections, corrige, commite, pousse et rappelle cet outil avec la même PR. Un commit déjà relu ne relance rien, et au-delà de trois tours l'utilisateur tranche. Ne fusionne jamais la PR toi-même.",
  family: 'soleraMcp',
  offered: (caller, app) => projectSession(caller) && !isReviewer(caller, app),
  schema: z.object({
    // Un numéro nu passe aussi, comme avec l'ancien serveur MCP : le schéma annonce une chaîne.
    pr: listedAs(z.union([z.string(), z.number()]).describe('Le numéro de la PR, ou son URL, tels que `gh pr create` les rend.'), {
      type: 'string',
    }),
  }),
  handler: (args, ctx) => {
    const pr = String(args.pr).trim()
    if (!pr) return toolText('Le paramètre `pr` est requis : le numéro ou l’URL de ta PR.', true)
    return performRequest(ctx, 'request_review', { pr })
  },
})

export const submitReviewTool = defineTool({
  name: 'submit_review',
  description:
    "Rend le verdict de ta revue sur la PR que Solera t'a confiée. `approve` s'il ne reste rien de bloquant : la carte passe « à vérifier » et l'auteure est prévenue. `changes` sinon : ton résumé lui est remis, elle corrige et son nouveau commit te revient en message. Ne sert qu'à une session de revue.",
  family: 'soleraMcp',
  offered: (caller, app) => projectSession(caller) && isReviewer(caller, app),
  schema: z.object({
    verdict: z.enum(['approve', 'changes']).describe('Le verdict.'),
    summary: z
      .string()
      .describe(
        "Ce que tu as relu et vérifié, et pour `changes`, ce que l'auteure doit corriger : quoi, où, pourquoi, sans qu'elle ait à relire ta session. 4000 caractères au plus ; le détail va dans tes commentaires sur la PR.",
      ),
  }),
  handler: (args, ctx) => performRequest(ctx, 'submit_review', { verdict: args.verdict, summary: args.summary }),
})

export const pushBranchTool = defineTool({
  name: 'push_branch',
  description:
    "Pousse ta branche sur la forge, par Solera et avec ses identifiants : tu n'en as pas besoin. Seulement la branche extraite dans ton worktree (jamais la branche par défaut ni celle d'une carte parente), jamais en force : si la forge a des commits que ton arbre n'a pas, le push est refusé et leur version est ramenée en `origin/<branche>`, à intégrer avant de rappeler l'outil. Commite d'abord : c'est ton dernier commit qui part, pas ce qui n'est pas commité. Un commit qui modifie la CI (`.github/workflows/`, `.github/actions/`) attend l'accord de l'utilisateur : rien ne part, sa réponse t'arrive en message, et tu rappelles l'outil.",
  family: 'soleraMcp',
  offered: (caller, app) => projectSession(caller) && !isReviewer(caller, app),
  schema: z.object({
    branch: z
      .string()
      .describe('La branche à pousser, quand tu as plusieurs arbres. Omettre sinon : c’est celle de ton arbre.')
      .optional(),
  }),
  handler: (args, ctx) => performRequest(ctx, 'push_branch', args),
})

export const openPullRequestTool = defineTool({
  name: 'open_pr',
  description:
    "Ouvre la PR de ta branche, par Solera et avec ses identifiants. La branche doit être poussée jusqu'à ton dernier commit (push_branch). Une carte enfant vise d'office la branche de sa carte parente. Rend le numéro de la PR, à passer ensuite à request_review.",
  family: 'soleraMcp',
  offered: (caller, app) => projectSession(caller) && !isReviewer(caller, app),
  schema: z.object({
    title: z.string().describe('Le titre de la PR.'),
    body: z.string().describe('Sa description, en markdown.').optional(),
    base: z
      .string()
      .describe('La branche visée. Omettre pour celle de ta carte parente, sinon la branche par défaut du dépôt.')
      .optional(),
    branch: z
      .string()
      .describe('La branche proposée, quand tu as plusieurs arbres. Omettre sinon.')
      .optional(),
  }),
  handler: (args, ctx) => performRequest(ctx, 'open_pr', args),
})

export const REVIEW_TOOLS = [requestReviewTool, submitReviewTool, pushBranchTool, openPullRequestTool]
