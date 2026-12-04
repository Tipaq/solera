import type { SoleraEvent } from '@solera/protocol'
import { PendingInteractions } from './interactions.js'
import type { RunnerContext } from './types.js'

/**
 * Pourquoi un tour s'est arrêté, dans les mêmes mots pour tous les CLI.
 *
 * Chacun a son vocabulaire : Claude Code son `subtype` (`success`, `error_max_turns`…),
 * Codex le `status` du tour, l'Agent Client Protocol son `stopReason` (`end_turn`,
 * `cancelled`…). Le journal et ceux qui le lisent (la reprise par un autre CLI, les
 * webhooks) n'ont pas à connaître les quatre. Le schéma du journal reste une chaîne :
 * les tours écrits avant cette union gardent leur mot natif.
 */
export type StopReason = 'completed' | 'interrupted' | 'failed' | 'limit' | 'refused' | 'permission_denied'

const STOP_REASONS: Record<string, StopReason> = {
  // Claude Code
  success: 'completed',
  error_during_execution: 'failed',
  error_max_turns: 'limit',
  error_max_budget_usd: 'limit',
  error_max_structured_output_retries: 'limit',
  // Codex
  completed: 'completed',
  interrupted: 'interrupted',
  failed: 'failed',
  // Agent Client Protocol (Grok)
  end_turn: 'completed',
  cancelled: 'interrupted',
  max_tokens: 'limit',
  max_turn_requests: 'limit',
  refusal: 'refused',
  permission_denied: 'permission_denied',
}

/** Le mot commun d'un arrêt natif. Un mot inconnu vaut échec : il n'a rien dit de bon. */
export function toStopReason(native: string): StopReason {
  return STOP_REASONS[native] ?? 'failed'
}

/** Délai laissé au CLI pour clore lui-même un tour avant que le garde-fou ne le fasse. */
export const TURN_CLOSE_GRACE_MS = 15_000

/** Ce que le tour a consommé, tel que `turn.completed` le porte. */
export interface TurnTotals {
  costUsd: number
  inputTokens: number
  outputTokens: number
  cacheCreationTokens: number
  cacheReadTokens: number
}

export const NO_USAGE: TurnTotals = {
  costUsd: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheCreationTokens: 0,
  cacheReadTokens: 0,
}

export interface TurnCompletion {
  stopReason: StopReason
  totals?: TurnTotals
  raw?: unknown
  /**
   * Les demandes en attente meurent avec le tour, sauf quand le runner sait qu'elles
   * appartiennent à autre chose : les sous-agents de Codex ont leurs propres tours, et
   * le runner a déjà expiré celles du tour clos.
   */
  keepPending?: boolean
  /** Voir `closeOpenTools`. */
  background?: Iterable<string>
}

/**
 * Le cycle d'un tour, commun aux runners : les outils restés ouverts, la clôture, et le
 * garde-fou qui la force quand le CLI ne la donne pas.
 *
 * Le garde-fou était recopié dans chaque runner, avec quatre comportements : Codex
 * passait en `idle` sans `turn.completed` (le fil web, qui ne retombe que sur lui,
 * restait « en cours »), Claude n'expirait aucune demande, Codex seulement ses
 * questions asynchrones, et seuls OpenCode et Grok fermaient les outils restés
 * ouverts. Une seule règle désormais : une interruption expire toutes les demandes en
 * attente (le tour interrompu ne les attendra plus), et toute clôture, forcée ou non,
 * ferme les outils ouverts puis émet `turn.completed`.
 *
 * Les outils ouverts sont relevés sur les événements eux-mêmes : `context` est le
 * contexte du runner, dont `emit` note au passage chaque `tool.started` et chaque
 * `tool.completed`. Le runner n'a rien à tenir de plus.
 */
export class TurnGuard {
  readonly context: RunnerContext
  readonly interactions: PendingInteractions
  private readonly openTools = new Map<string, { startedAt: number; parent: string | null }>()
  /**
   * Les appels que la clôture a fermés d'office. Un résultat qui arrive ensuite (un
   * hook de Codex, l'appel d'un sous-agent qui finit après le tour) n'est plus émis :
   * le fil a déjà clos l'appel, il le verrait se terminer deux fois.
   */
  private readonly aborted = new Set<string>()
  private timer: NodeJS.Timeout | null = null

  constructor(ctx: RunnerContext, private readonly graceMs = TURN_CLOSE_GRACE_MS) {
    this.context = {
      ...ctx,
      emit: (event, raw) => {
        if (event.type === 'tool.completed' && this.aborted.has(event.toolCallId)) return
        this.observe(event)
        ctx.emit(event, raw)
      },
    }
    this.interactions = new PendingInteractions(this.context)
  }

  private observe(event: SoleraEvent): void {
    if (event.type === 'tool.started') {
      this.openTools.set(event.toolCallId, { startedAt: Date.now(), parent: event.parentToolCallId })
    }
    else if (event.type === 'tool.completed') this.openTools.delete(event.toolCallId)
  }

  /**
   * Un arrêt demandé : les demandes en attente expirent tout de suite, et `close`
   * refermera le tour si le CLI ne l'a pas fait d'ici l'échéance.
   */
  interrupted(close: () => void): void {
    this.interactions.expireAll()
    this.arm(close)
  }

  /**
   * Arme l'échéance. Elle tombe d'elle-même à la clôture du tour (`complete`), ou par
   * `disarm` quand le runner sait que le CLI tient le tour.
   */
  arm(close: () => void): void {
    this.disarm()
    this.timer = setTimeout(() => {
      this.timer = null
      close()
    }, this.graceMs)
    this.timer.unref()
  }

  disarm(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  /**
   * Clôt en erreur les outils annoncés sans résultat : le tour ne leur en donnera plus.
   *
   * `background` nomme les appels qui survivent au tour, les sous-agents de Codex qui
   * travaillent encore : eux et ce qu'ils ont lancé restent ouverts.
   */
  closeOpenTools(background: Iterable<string> = []): void {
    const kept = new Set(background)
    const survives = (id: string | null): boolean => {
      for (let seen = 0; id !== null && seen < 64; seen++) {
        if (kept.has(id)) return true
        id = this.openTools.get(id)?.parent ?? null
      }
      return false
    }
    for (const [toolCallId, { startedAt }] of [...this.openTools]) {
      if (survives(toolCallId)) continue
      this.openTools.delete(toolCallId)
      this.context.emit({
        type: 'tool.completed',
        toolCallId,
        output: 'Tool execution aborted',
        isError: true,
        durationMs: Date.now() - startedAt,
      })
      this.aborted.add(toolCallId)
      if (this.aborted.size > 256) this.aborted.delete(this.aborted.values().next().value!)
    }
  }

  /**
   * Clôt le tour : outils ouverts, demandes en attente, `turn.completed`. Le statut
   * reste au runner, qui sait s'il a encore du travail en file.
   */
  complete({ stopReason, totals = NO_USAGE, raw, keepPending = false, background }: TurnCompletion): void {
    this.disarm()
    this.closeOpenTools(background)
    if (!keepPending) this.interactions.expireAll()
    this.context.emit({ type: 'turn.completed', stopReason, ...totals }, raw)
  }

  /** À l'arrêt du runner : plus rien n'attend. */
  stop(): void {
    this.disarm()
    this.openTools.clear()
    this.interactions.expireAll()
  }
}
