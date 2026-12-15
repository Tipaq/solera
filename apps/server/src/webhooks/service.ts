import { createHmac, randomUUID } from 'node:crypto'
import { and, eq, inArray, isNotNull, isNull, lte } from 'drizzle-orm'
import {
  apiTaskOptions,
  apiTokens,
  conversations,
  webhookDeliveries,
  type ConversationRow,
  type Db,
} from '@solera/db'
import type { JournalEntry, WebhookFailureReason, WebhookPayload } from '@solera/protocol'
import type { EventLog, PromptKind } from '../events/event-log.js'
import { REPLY_TIMEOUT_CODE, isBlockingRequest, replyTimeoutMs } from '../sessions/reply-timeouts.js'
import { errorMessage } from '../text.js'

/**
 * Livraison des webhooks de tâches. L'échéance de réponse est tenue par `ReplyTimeouts`,
 * commun aux sessions autonomes ; ce service ne fait que le dire à l'appelant.
 *
 * Le service écoute le journal entier et ne retient que ce qui concerne une tâche
 * d'API dont le jeton (ou la tâche) déclare une URL. Chaque livraison est écrite en
 * base avant le premier essai : un redémarrage reprend ce qui n'est pas parti, parce
 * qu'une notification perdue est précisément ce que l'appelant ne peut pas détecter.
 *
 * Un webhook part toujours, qu'un humain regarde le fil ou non : ne surtout pas
 * hériter du filtre `isWatched` des notifications push, écrit pour épargner un humain
 * déjà devant son écran, ce qu'un appelant machine n'est jamais.
 */

/**
 * Reprise exponentielle : 30 s puis ×4 à chaque échec, plafonnée à six heures
 * (30 s, 2 min, 8 min, 32 min, ~2 h, 6 h, 6 h), soit une quinzaine d'heures de
 * couverture. Après le dernier essai, la livraison est abandonnée en gardant sa trace
 * et sa dernière erreur.
 */
const RETRY_BASE_MS = 30 * 1000
const RETRY_FACTOR = 4
const RETRY_CAP_MS = 6 * 60 * 60 * 1000
const RETRY_MAX_ATTEMPTS = 8

function retryDelayMs(attempts: number): number | null {
  if (attempts >= RETRY_MAX_ATTEMPTS) return null
  return Math.min(RETRY_BASE_MS * RETRY_FACTOR ** (attempts - 1), RETRY_CAP_MS)
}
const SCAN_INTERVAL_MS = 15 * 1000
const REQUEST_TIMEOUT_MS = 10 * 1000
/** Fenêtre de rejeu côté consommateur, portée par l'horodatage de la signature. */

const REQUESTED_TYPES: Record<string, PromptKind | undefined> = {
  'permission.requested': 'permission',
  'question.requested': 'question',
  'plan.review_requested': 'plan',
  'elicitation.requested': 'elicitation',
}


interface TaskTarget {
  conversation: ConversationRow
  tokenId: string
  url: string
  secret: string
  replyDeadlineSec: number
}

export class WebhookService {
  private unsubscribe: (() => void) | null = null
  private timer: NodeJS.Timeout | null = null
  private scanning = false
  /**
   * Dernier message envoyé par l'API par conversation, pour corréler le
   * `task.completed` qui en résultera. En mémoire : après un redémarrage la
   * corrélation vaut null, ce que le contrat du payload annonce.
   */
  private readonly lastClientMessage = new Map<string, string>()
  /**
   * Tâches arrêtées par le délai de refus, en attente du `turn.completed` du tour
   * interrompu : l'appelant a reçu `task.failed`, un `task.completed` derrière le
   * contredirait. Levé par ce tour-là, ou par le prochain message de l'appelant.
   */
  private readonly timedOut = new Set<string>()

  constructor(
    private readonly db: Db,
    private readonly log: EventLog,
    /** `server.publicUrl` de la configuration ; vide, le lien du payload reste relatif. */
    private readonly publicUrl: string,
  ) {}

  start(): void {
    this.unsubscribe = this.log.subscribeAll((entry) => this.onEvent(entry))
    this.timer = setInterval(() => void this.deliverDue(), SCAN_INTERVAL_MS)
    this.timer.unref()
    void this.deliverDue()
  }

  stop(): void {
    this.unsubscribe?.()
    if (this.timer) clearInterval(this.timer)
  }

  /** Appelé par les routes v1 à chaque envoi, pour corréler le tour qui suivra. */
  trackMessage(conversationId: string, clientMessageId: string): void {
    this.timedOut.delete(conversationId)
    this.lastClientMessage.set(conversationId, clientMessageId)
  }

  /**
   * Un arrêt demandé par quelqu'un d'autre que le jeton d'origine. Sans livraison
   * pour le jeton qui a lui-même interrompu : il le sait déjà.
   */
  taskStopped(conversationId: string, by: { kind: 'user' | 'token'; id: string; label: string }): void {
    const target = this.targetFor(conversationId)
    if (!target) return
    if (by.kind === 'token' && by.id === target.conversation.createdByTokenId) return

    this.enqueue(target, {
      type: 'task.stopped',
      by: { kind: by.kind, label: by.label },
    })
  }

  /**
   * Le service a redémarré et `recoverInterrupted` a clos les tâches en vol : chaque
   * déploiement orphelinerait en silence ce que l'appelant avait lancé si rien ne
   * partait ici.
   */
  sessionEnded(conversationIds: string[]): void {
    for (const id of conversationIds) {
      const target = this.targetFor(id)
      if (!target) continue
      this.enqueue(target, {
        type: 'task.failed',
        reason: 'session_ended',
        message: 'The server restarted; the CLI process and any open request died with it.',
      })
    }
  }

  /**
   * Le pendant du précédent pour l'arrêt propre : un SIGTERM passe par `stopAll`, qui
   * expire les sollicitations avant que le prochain démarrage ait quoi que ce soit à
   * récupérer. Les livraisons sont écrites maintenant, pendant que la base répond
   * encore, et partiront à la reprise : c'est précisément ce que la persistance permet.
   * À appeler avant `stopAll`, tant que les statuts disent encore ce qui était en vol.
   */
  shutdownFlush(): void {
    const inFlight = this.db
      .select({ id: conversations.id })
      .from(conversations)
      .where(
        and(
          isNotNull(conversations.createdByTokenId),
          inArray(conversations.status, ['running', 'awaiting_input']),
        ),
      )
      .all()

    this.sessionEnded(inFlight.map((row) => row.id))
  }

  private onEvent(entry: JournalEntry): void {
    const type = entry.event.type
    const interesting = type === 'turn.completed' || type === 'error' || type in REQUESTED_TYPES
    if (!interesting) return

    const target = this.targetFor(entry.conversationId)

    if (type in REQUESTED_TYPES) {
      const requested = entry.event as { requestId: string }
      const blocking = isBlockingRequest(entry.event)
      if (target) {
        const deadline = replyTimeoutMs(this.db, entry.conversationId)
        this.enqueue(target, {
          type: 'task.awaiting_input',
          seq: entry.seq,
          pending: {
            kind: REQUESTED_TYPES[type]!,
            requestId: requested.requestId,
            event: entry.event,
          },
          ...(blocking && deadline > 0 ? { replyDeadlineAt: entry.ts + deadline } : {}),
        })
      }
      return
    }

    if (!target) return

    if (type === 'turn.completed') {
      if (this.timedOut.delete(entry.conversationId)) return
      // Un tour refermé en laissant des travaux de fond n'est pas une fin : le CLI
      // sera re-réveillé à leur aboutissement et un autre tour suivra. Livrer ici
      // ferait conclure l'appelant trop tôt (constaté au premier essai réel), et une
      // livraison dont le contenu serait « ignorez-moi » ne vaut pas ses tokens : on
      // se tait, la livraison du tour final dira la vraie fin.
      const backgroundJobs = this.backgroundJobCount(entry.conversationId)
      if (backgroundJobs > 0) return

      const completed = entry.event as { stopReason: string | null }
      const clientMessageId = this.lastClientMessage.get(entry.conversationId) ?? null
      this.lastClientMessage.delete(entry.conversationId)
      this.enqueue(target, {
        type: 'task.completed',
        seq: entry.seq,
        clientMessageId,
        stopReason: completed.stopReason ?? 'unknown',
        lastMessage: this.lastAssistantText(entry.conversationId),
        backgroundJobs,
      })
      return
    }

    // `error` : seuls les cas qui tuent la tâche valent une livraison. Une erreur
    // récupérable se lira dans le journal, comme dans l'interface.
    const error = entry.event as { code?: string; message?: string; recoverable?: boolean }
    if (error.code === REPLY_TIMEOUT_CODE) {
      this.timedOut.add(entry.conversationId)
      this.enqueue(target, {
        type: 'task.failed',
        seq: entry.seq,
        reason: 'reply_deadline_exceeded' satisfies WebhookFailureReason,
        message: 'No reply to a request before the deadline; the request was refused and the task stopped.',
      })
      return
    }
    if (error.recoverable === false || error.code === 'runner_failed') {
      this.enqueue(target, {
        type: 'task.failed',
        seq: entry.seq,
        reason: 'runner_failed',
        message: error.message,
      })
    }
  }

  // Livraison

  /** Cible d'une conversation : la tâche d'API avec une URL déclarée, sinon rien. */
  private targetFor(conversationId: string): TaskTarget | null {
    const row = this.db
      .select({ conversation: conversations, token: apiTokens, options: apiTaskOptions })
      .from(conversations)
      .innerJoin(apiTokens, eq(apiTokens.id, conversations.createdByTokenId))
      .leftJoin(apiTaskOptions, eq(apiTaskOptions.conversationId, conversations.id))
      .where(eq(conversations.id, conversationId))
      .get()

    if (!row) return null
    const url = row.options?.webhookUrl ?? row.token.webhookUrl
    if (!url || !row.token.webhookSecret) return null

    return {
      conversation: row.conversation,
      tokenId: row.token.id,
      url,
      secret: row.token.webhookSecret,
      replyDeadlineSec: row.options?.replyDeadlineSec ?? 0,
    }
  }

  /**
   * Travaux de fond encore ouverts, d'après le dernier `background.updated`.
   *
   * Le CLI publie la liste entière à chaque changement : la dernière entrée du journal
   * est donc l'état courant, sans rien à apparier.
   */
  private backgroundJobCount(conversationId: string): number {
    const [latest] = this.log.latest(conversationId, ['background.updated'], 1)
    if (!latest) return 0
    const event = latest.event as { tasks?: unknown[] }
    return event.tasks?.length ?? 0
  }

  private lastAssistantText(conversationId: string): string | null {
    return this.log.lastAssistantText(conversationId)
  }

  private enqueue(
    target: TaskTarget,
    partial: Partial<WebhookPayload> & { type: WebhookPayload['type'] },
  ): void {
    const now = Date.now()
    const payload: WebhookPayload = {
      taskId: target.conversation.id,
      projectId: target.conversation.projectId,
      seq: target.conversation.lastSeq,
      ts: now,
      clientMessageId: null,
      status: target.conversation.status,
      title: target.conversation.title,
      url: `${this.publicUrl.replace(/\/+$/, '')}/p/${target.conversation.projectId}/c/${target.conversation.id}`,
      ...partial,
    }

    this.db
      .insert(webhookDeliveries)
      .values({
        id: randomUUID(),
        tokenId: target.tokenId,
        conversationId: target.conversation.id,
        url: target.url,
        type: payload.type,
        payload: JSON.stringify(payload),
        attempts: 0,
        nextAttemptAt: now,
        deliveredAt: null,
        lastError: null,
        createdAt: now,
      })
      .run()

    void this.deliverDue()
  }

  /** Tente toutes les livraisons échues. Une seule passe à la fois. */
  private async deliverDue(): Promise<void> {
    if (this.scanning) return
    this.scanning = true
    try {
      const due = this.db
        .select()
        .from(webhookDeliveries)
        .where(
          and(
            isNull(webhookDeliveries.deliveredAt),
            isNotNull(webhookDeliveries.nextAttemptAt),
            lte(webhookDeliveries.nextAttemptAt, Date.now()),
          ),
        )
        .limit(50)
        .all()

      for (const delivery of due) {
        await this.attempt(delivery.id, delivery.tokenId, delivery.url, delivery.payload, delivery.attempts)
      }
    } finally {
      this.scanning = false
    }
  }

  private async attempt(
    id: string,
    tokenId: string,
    url: string,
    body: string,
    attempts: number,
  ): Promise<void> {
    const secret = this.db
      .select({ webhookSecret: apiTokens.webhookSecret })
      .from(apiTokens)
      .where(eq(apiTokens.id, tokenId))
      .get()?.webhookSecret

    let error: string | null = null
    if (!secret) {
      error = 'webhook secret no longer exists'
    } else {
      try {
        const ts = Date.now()
        const signature = createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')
        const response = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Solera-Signature': `t=${ts},v1=${signature}`,
            'X-Solera-Delivery': id,
          },
          body,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        })
        if (response.ok) {
          this.db
            .update(webhookDeliveries)
            .set({ deliveredAt: Date.now(), lastError: null })
            .where(eq(webhookDeliveries.id, id))
            .run()
          return
        }
        error = `HTTP ${response.status}`
      } catch (err) {
        error = errorMessage(err)
      }
    }

    // Échec : on reprend selon le barème, ou on abandonne en gardant la trace.
    const nextDelay = retryDelayMs(attempts + 1)
    this.db
      .update(webhookDeliveries)
      .set({
        attempts: attempts + 1,
        lastError: error,
        nextAttemptAt: nextDelay === null ? null : Date.now() + nextDelay,
      })
      .where(eq(webhookDeliveries.id, id))
      .run()
  }
}
