import type { RunnerHostMessage, RunnerLogLine } from '@solera/protocol'
import { serverLog } from '../logger.js'
import { TokenBucket } from '../token-bucket.js'

/** Où une ligne relayée est écrite : le journal du serveur par défaut. */
export type RelayedLogSink = (level: RunnerLogLine['level'], fields: Record<string, unknown>, text: string) => void

const toServerLog: RelayedLogSink = (level, fields, text) => serverLog()[level](fields, text)

let droppedTotal = 0

/**
 * Les lignes de log d'hôtes de runner perdues depuis le démarrage du serveur : jetées par
 * l'hôte (tampon plein, débit) ou par le serveur (débit). De quoi en faire une métrique.
 */
export function runnerHostLogLinesDropped(): number {
  return droppedTotal
}

/**
 * Ce qu'un hôte de runner relaie de son fichier de log, réécrit dans le journal du
 * serveur avec de quoi le filtrer (#668) : l'hôte, sa version, la source (`host` ou le
 * label du CLI) et la conversation quand elle est connue.
 *
 * L'hôte n'est pas de confiance : le message est borné par son schéma, le débit l'est
 * ici, et une conversation qu'il ne porte pas n'est pas reprise. Rien ne repart vers
 * l'hôte.
 */
export class LogIntake {
  private readonly bucket: TokenBucket

  constructor(
    private readonly host: { key: string; version: string },
    private readonly sink: RelayedLogSink = toServerLog,
    rate: { perSecond: number; burst: number } = { perSecond: 200, burst: 1000 },
    now?: () => number,
  ) {
    this.bucket = new TokenBucket(rate.perSecond, rate.burst, now)
  }

  receive(message: Extract<RunnerHostMessage, { t: 'log' }>, holds: (conversationId: string) => boolean): void {
    let dropped = 0
    const base = { runnerHost: this.host.key, runnerHostVersion: this.host.version }
    for (const line of message.lines) {
      if (!this.bucket.take()) {
        dropped++
        continue
      }
      const conversationId = line.conversationId && holds(line.conversationId) ? line.conversationId : undefined
      this.sink(line.level, { ...base, source: line.source, ...(conversationId ? { conversationId } : {}), hostTime: line.at }, line.text)
    }
    const lost = message.dropped + dropped
    if (lost === 0) return
    droppedTotal += lost
    this.sink(
      'warn',
      { ...base, source: 'runner-hosts', droppedByHost: message.dropped, droppedByServer: dropped },
      `hôte de runner ${this.host.key} : ${lost} ligne(s) de log perdue(s)`,
    )
  }
}
