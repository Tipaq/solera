import {
  RUNNER_LOG_BATCH_MAX,
  RUNNER_LOG_CONVERSATION_MAX,
  RUNNER_LOG_DROPPED_MAX,
  RUNNER_LOG_SOURCE_MAX,
  type RunnerLogLine,
} from '@solera/protocol'
import { TokenBucket } from '../token-bucket.js'

export type LogLevel = RunnerLogLine['level']

export interface LogRelayOptions {
  /** Envoie un lot ; appelé seulement quand le relais est ouvert. Faux : il n'est pas parti. */
  send(lines: RunnerLogLine[], dropped: number): boolean
  /** Lignes gardées en attendant le serveur ; au-delà, les plus anciennes sont jetées. */
  capacity?: number
  /** Débit accepté, en lignes par seconde, et la rafale tolérée. */
  rate?: { perSecond: number; burst: number }
  /** Longueur d'une ligne au-delà de laquelle elle est tronquée. */
  lineMax?: number
  /** Le délai pendant lequel les lignes s'accumulent avant de partir ensemble. */
  flushMs?: number
  now?: () => number
}

/**
 * Ce que l'hôte de runner écrit dans son fichier de log, relayé au serveur pour qu'il le
 * réécrive dans son journal (#668) : sans lui, un hôte distant serait invisible.
 *
 * Tout est borné, le fichier local restant la trace complète : un tampon de taille fixe
 * tant que le serveur est injoignable, un débit plafonné, des lignes tronquées. Ce qui
 * est jeté est compté et part avec le lot suivant. Le relais n'écrit jamais lui-même
 * dans le log : pas de boucle.
 */
export class LogRelay {
  private queue: RunnerLogLine[] = []
  private dropped = 0
  private open = false
  private timer: NodeJS.Timeout | null = null
  private readonly bucket: TokenBucket
  private readonly capacity: number
  private readonly lineMax: number

  constructor(private readonly options: LogRelayOptions) {
    const rate = options.rate ?? { perSecond: 50, burst: 200 }
    this.bucket = new TokenBucket(rate.perSecond, rate.burst, options.now)
    this.capacity = options.capacity ?? 1000
    this.lineMax = options.lineMax ?? 2000
  }

  push(level: LogLevel, source: string, text: string, conversationId?: string): void {
    if (!this.bucket.take()) {
      this.dropped++
      return
    }
    if (this.queue.length >= this.capacity) {
      this.queue.shift()
      this.dropped++
    }
    const line: RunnerLogLine = {
      at: this.options.now?.() ?? Date.now(),
      level,
      source: source.slice(0, RUNNER_LOG_SOURCE_MAX),
      text: text.length > this.lineMax ? `${text.slice(0, this.lineMax)}… (${text.length} caractères)` : text,
    }
    if (conversationId) line.conversationId = conversationId.slice(0, RUNNER_LOG_CONVERSATION_MAX)
    this.queue.push(line)
    this.schedule()
  }

  /** Ouvert : connecté à un serveur qui reçoit les logs. Fermé, les lignes attendent. */
  setOpen(open: boolean): void {
    this.open = open
    if (open) this.flush()
  }

  /** Les lignes jetées et pas encore signalées au serveur. */
  get pendingDropped(): number {
    return this.dropped
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (!this.open) return
    while (this.queue.length > 0 || this.dropped > 0) {
      const lines = this.queue.splice(0, RUNNER_LOG_BATCH_MAX)
      const dropped = Math.min(this.dropped, RUNNER_LOG_DROPPED_MAX)
      this.dropped -= dropped
      if (!this.options.send(lines, dropped)) {
        // La connexion se ferme sous nos pieds : le lot est perdu, et compté.
        this.dropped += dropped + lines.length
        this.open = false
        return
      }
    }
  }

  close(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.open = false
  }

  private schedule(): void {
    if (!this.open || this.timer) return
    this.timer = setTimeout(() => this.flush(), this.options.flushMs ?? 250)
    this.timer.unref()
  }
}

/**
 * Une écriture sur stderr, en lignes : les runners la préfixent de leur label, le plus
 * souvent avec la conversation (`[claude <conversation>] …`), parfois sans (`[codex] …`
 * dans `json-rpc-stdio.ts`, `[opencode] …` dans `opencode/server.ts`). Le préfixe vaut
 * pour toute l'écriture ; sans lui, la source est `stderr`.
 */
export function parseStderr(text: string): { source: string; conversationId?: string; lines: string[] } {
  const match = /^\[([^\]\s]+)(?: ([^\]\s]+))?\] /.exec(text)
  const body = match ? text.slice(match[0].length) : text
  const lines = body.split('\n').map((line) => line.replace(/\r$/, '')).filter((line) => line.trim() !== '')
  if (!match) return { source: 'stderr', lines }
  return { source: match[1] as string, ...(match[2] ? { conversationId: match[2] } : {}), lines }
}
