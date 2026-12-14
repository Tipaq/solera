import type { AgentRequestOrigin } from '../sessions/agent-requests.js'
import type { AgentRequestRow } from '@solera/db'
import { toolText, type McpCaller, type McpToolContext, type McpToolResult } from './tools.js'

/**
 * Combien de temps un outil attend que sa demande soit traitée.
 *
 * Lancer une session démarre un CLI, et parfois un worktree avant lui ; lire une PR passe
 * par la forge. Passé ce délai, l'agent apprend que la demande court toujours plutôt que
 * de rester suspendu, et le traitement continue sans lui.
 */
const WAIT_MS: Partial<Record<AgentRequestRow['kind'], number>> = {
  start_session: 90000,
  request_review: 90000,
  // Un push et une PR parlent à la forge : une ligne lente met une minute.
  push_branch: 150000,
  open_pull_request: 150000,
  list_models: 30000,
  // Une clôture (#69) juge les worktrees de la carte et lit sa PR sur la forge avant de
  // déposer : quelques secondes de git et un appel à `gh`.
  request_card_change: 60000,
  // Mode global : remettre un message peut démarrer le CLI d'une session au repos.
  message_session: 30000,
  schedule_task: 30000,
  // `git worktree add` extrait tout l'arbre : quelques secondes sur un gros dépôt.
  create_worktree: 60000,
  // Le premier calcul d'avancement lance plusieurs git par arbre.
  list_worktrees: 30000,
  remove_action: 20000,
  // Démarrer une unité systemd, puis attendre de voir si elle tient.
  run_action: 30000,
}
const DEFAULT_WAIT_MS = 15000

/** La plus longue de ces attentes, que le délai donné aux CLI doit dépasser. */
export const LONGEST_REQUEST_WAIT_MS = Math.max(DEFAULT_WAIT_MS, ...Object.values(WAIT_MS))

/** Quand le service manque, ou tarde au-delà du délai de l'outil. */
export const NOT_ANSWERED = "Solera n'a pas répondu à temps : le service ne tourne peut-être pas. Réessaie plus tard."

const START_PENDING =
  "Solera n'a pas encore fini de lancer la session (le CLI met du temps à démarrer, ou le service ne tourne pas). Ne relance pas la demande : vérifie avec list_sessions dans un moment."

/** Qui demande. */
export function originOf(caller: McpCaller, projectId?: string | null): AgentRequestOrigin {
  return caller.kind === 'session'
    ? { conversationId: caller.grant.conversationId, projectId: caller.grant.scope.projectId, userId: null }
    : { conversationId: '', projectId: projectId ?? null, userId: caller.user.id }
}

/**
 * Traite une demande d'agent par le service, sans la table ni son balayage (ADR 0004).
 *
 * Rend la main au délai de l'outil, ou dès que le client abandonne l'appel : la demande,
 * elle, va à son terme.
 */
export async function performRequest(
  ctx: McpToolContext,
  kind: AgentRequestRow['kind'],
  payload: Record<string, unknown>,
  origin: AgentRequestOrigin = originOf(ctx.caller, ctx.project),
): Promise<McpToolResult> {
  const requests = ctx.services.agentRequests
  if (!requests) return toolText(NOT_ANSWERED, true)
  // Déjà abandonné, l'écouteur ne se déclencherait jamais : personne n'attend la demande.
  if (ctx.signal.aborted) return toolText(kind === 'start_session' ? START_PENDING : NOT_ANSWERED, true)

  const work = requests.perform(origin, kind, payload)
  let timer: NodeJS.Timeout | undefined
  let onAbort: (() => void) | undefined
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), WAIT_MS[kind] ?? DEFAULT_WAIT_MS)
    onAbort = () => resolve(null)
    ctx.signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    const outcome = await Promise.race([work, late])
    if (outcome) return toolText(outcome.text, outcome.isError)
    // Rien ne l'attend plus : un échec tardif ne doit pas devenir un rejet orphelin.
    work.catch(() => {})
    return toolText(kind === 'start_session' ? START_PENDING : NOT_ANSWERED, true)
  } finally {
    clearTimeout(timer)
    if (onAbort) ctx.signal.removeEventListener('abort', onAbort)
  }
}
