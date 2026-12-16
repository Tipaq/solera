import { and, eq } from 'drizzle-orm'
import { apiTaskOptions, conversations, actions, type Db } from '@solera/db'
import {
  DEFAULT_REPLY_TIMEOUT_MINUTES,
  effectiveReplyTimeoutMinutes,
  type JournalEntry,
  type SoleraEvent,
  type TaskReplyBody,
} from '@solera/protocol'
import type { EventLog } from '../events/event-log.js'
import type { SessionManager } from './session-manager.js'

/** Le code de l'erreur écrite au fil quand le délai passe, que les webhooks relaient. */
export const REPLY_TIMEOUT_CODE = 'reply_timeout'

const REQUESTED_TYPES = new Set([
  'permission.requested',
  'question.requested',
  'plan.review_requested',
  'elicitation.requested',
])

const RESOLVED_TYPES = new Set([
  'permission.resolved',
  'question.resolved',
  'plan.review_resolved',
  'elicitation.resolved',
])

/** Une demande qui suspend le CLI jusqu'à sa réponse : toutes, sauf une question posée en aparté. */
export function isBlockingRequest(event: SoleraEvent): boolean {
  if (!REQUESTED_TYPES.has(event.type)) return false
  return !(event.type === 'question.requested' && event.blocking === false)
}

/** Le refus de chaque genre de sollicitation, quand le délai est passé. */
const REFUSALS: TaskReplyBody[] = [
  { kind: 'permission', decision: 'denied', scope: 'once' },
  { kind: 'question', status: 'cancelled', answers: {} },
  { kind: 'elicitation', action: 'cancel', content: {} },
  { kind: 'plan', decision: 'rejected', followUpMode: null },
]

/**
 * Le délai de refus d'une session, en millisecondes ; 0 quand elle attend aussi longtemps
 * qu'il le faut.
 *
 * Une tâche de l'API garde l'échéance de son appelant, 0 compris : il répond par l'API et
 * l'a choisie (10 min s'il n'a rien dit, `DEFAULT_REPLY_DEADLINE_SEC` ; 0, elle attend
 * sans fin en gardant sa place de session). Un tir planifié prend celle de sa tâche, plafonnée par sa durée maximale.
 * Toute autre session autonome (pilotage, `start_session`, revue, sous-carte) prend le
 * défaut. Une session ouverte par une personne attend : elle reviendra devant son écran.
 */
export function replyTimeoutMs(db: Db, conversationId: string): number {
  const api = db
    .select({ seconds: apiTaskOptions.replyDeadlineSec })
    .from(apiTaskOptions)
    .where(eq(apiTaskOptions.conversationId, conversationId))
    .get()
  if (api) return api.seconds * 1000

  const row = db
    .select({ autonomous: conversations.autonomous, scheduleId: conversations.scheduleId })
    .from(conversations)
    .where(eq(conversations.id, conversationId))
    .get()
  if (!row?.autonomous) return 0
  const task = row.scheduleId
    ? db
        .select({ replyTimeoutMinutes: actions.replyTimeoutMinutes, maxDurationMinutes: actions.scheduleMaxMinutes })
        .from(actions)
        .where(and(eq(actions.id, row.scheduleId), eq(actions.type, 'agent')))
        .get()
    : undefined
  return (task ? effectiveReplyTimeoutMinutes(task) : DEFAULT_REPLY_TIMEOUT_MINUTES) * 60_000
}

function describe(ms: number): string {
  return ms % 60_000 === 0 ? `${ms / 60_000} min` : `${Math.round(ms / 1000)} s`
}

/**
 * Refuse les demandes restées sans réponse dans une session autonome, et arrête le run
 * (D15, #687).
 *
 * Personne n'est au clavier d'une session seule : une demande de permission, une
 * question ou un plan y attendrait sans fin, en gardant sa place de session. C'est aussi
 * le filet de Grok, dont un auto mode non accordé ne se détecte pas d'avance
 * (docs/GROK.md), et des tâches Codex qui demandent hors confinement.
 *
 * Le service écoute le journal entier : chaque demande bloquante arme un minuteur, sa
 * résolution le désarme. Les minuteurs sont en mémoire, comme les demandes : un
 * redémarrage clôt les unes et perd les autres.
 */
export class ReplyTimeouts {
  private unsubscribe: (() => void) | null = null
  /** Minuteurs armés, par requestId. */
  private readonly timers = new Map<string, NodeJS.Timeout>()

  constructor(
    private readonly db: Db,
    private readonly log: EventLog,
    private readonly sessions: Pick<SessionManager, 'reply' | 'terminate'>,
  ) {}

  start(): void {
    this.unsubscribe = this.log.subscribeAll((entry) => this.onEvent(entry))
  }

  stop(): void {
    this.unsubscribe?.()
    this.unsubscribe = null
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }

  private onEvent(entry: JournalEntry): void {
    const { event } = entry
    if (isBlockingRequest(event)) {
      this.arm(entry.conversationId, (event as { requestId: string }).requestId)
    } else if (RESOLVED_TYPES.has(event.type)) {
      this.disarm((event as { requestId: string }).requestId)
    }
  }

  private arm(conversationId: string, requestId: string): void {
    const ms = replyTimeoutMs(this.db, conversationId)
    if (ms <= 0) return
    this.disarm(requestId)
    const timer = setTimeout(() => {
      this.timers.delete(requestId)
      void this.expire(conversationId, requestId, ms)
    }, ms)
    timer.unref()
    this.timers.set(requestId, timer)
  }

  private disarm(requestId: string): void {
    const timer = this.timers.get(requestId)
    if (!timer) return
    clearTimeout(timer)
    this.timers.delete(requestId)
  }

  /**
   * Personne n'a répondu à temps : on refuse, on le dit au fil, et on arrête le run, travaux
   * de fond compris. Le refus seul laisserait l'agent chercher un autre chemin, et la
   * demande suivante attendrait à son tour ; s'arrêter dit clairement qu'il fallait
   * quelqu'un.
   */
  private async expire(conversationId: string, requestId: string, ms: number): Promise<void> {
    let refused = false
    for (const refusal of REFUSALS) {
      // L'une après l'autre : la demande n'est que d'un genre, et seul le runner sait
      // lequel. `decidedBy` null : personne n'a décidé.
      if (await this.sessions.reply(conversationId, requestId, refusal, null)) {
        refused = true
        break
      }
    }
    // Plus personne n'attendait : la session s'est arrêtée, ou la réponse vient d'arriver.
    if (!refused) return

    this.log.append(conversationId, {
      type: 'error',
      code: REPLY_TIMEOUT_CODE,
      message: `Aucune réponse en ${describe(ms)} : la demande a été refusée et le run arrêté.`,
      recoverable: true,
    })
    await this.sessions.terminate(conversationId)
  }
}
