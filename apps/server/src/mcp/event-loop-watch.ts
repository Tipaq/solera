import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks'
import type { FastifyBaseLogger } from 'fastify'

/**
 * Le garde-fou de l'ADR 0004 : un outil servi dans le serveur peut bloquer le serveur
 * entier, là où il ne bloquait que son process. Tout blocage de la boucle au-delà de
 * `THRESHOLD_MS` est journalisé avec les outils qui tournaient à ce moment, pour
 * désigner le coupable. Un worker thread ne viendra que si ces journaux le justifient.
 */

const THRESHOLD_MS = 100
const CHECK_EVERY_MS = 1000

export class EventLoopWatch {
  private histogram: IntervalHistogram | null = null
  private timer: NodeJS.Timeout | null = null
  private readonly running = new Map<number, string>()
  /** Les outils vus depuis la dernière mesure, finis ou non : un blocage court peut avoir fini avec eux. */
  private seen = new Set<string>()
  private nextCall = 1

  constructor(private readonly log: FastifyBaseLogger) {}

  start(): void {
    this.histogram = monitorEventLoopDelay({ resolution: 20 })
    this.histogram.enable()
    this.timer = setInterval(() => this.check(), CHECK_EVERY_MS)
    this.timer.unref()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.histogram?.disable()
    this.histogram = null
  }

  /** Exécute l'appel d'un outil en le désignant aux mesures. */
  async track<T>(tool: string, run: () => Promise<T>): Promise<T> {
    const call = this.nextCall++
    this.running.set(call, tool)
    this.seen.add(tool)
    try {
      return await run()
    } finally {
      this.running.delete(call)
    }
  }

  private check(): void {
    const histogram = this.histogram
    if (!histogram) return
    const delayMs = Math.round(histogram.max / 1e6)
    if (delayMs > THRESHOLD_MS) {
      this.log.warn({ delayMs, mcpTools: [...this.seen] }, 'boucle d evenements bloquee')
    }
    histogram.reset()
    this.seen = new Set(this.running.values())
  }
}
