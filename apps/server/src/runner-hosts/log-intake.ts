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

export interface LogIntakeOptions {
  sink?: RelayedLogSink
  /** Débit accepté d'un hôte, en lignes par seconde ; chaque message coûte aussi un jeton. */
  rate?: { perSecond: number; burst: number }
  /** Au plus un avertissement de pertes par intervalle, qui cumule les pertes de l'intervalle. */
  warnEveryMs?: number
  now?: () => number
}

/**
 * Ce qu'un hôte de runner relaie de son fichier de log, réécrit dans le journal du
 * serveur avec de quoi le filtrer (#668) : l'hôte, sa version, la source (`host` ou le
 * label du CLI) et la conversation quand elle est connue.
 *
 * L'hôte n'est pas de confiance : le message est borné par son schéma, le débit l'est
 * ici, messages vides compris, l'avertissement des pertes est regroupé, et une
 * conversation qu'il ne porte pas n'est pas reprise. Rien ne repart vers l'hôte. Une
 * par hôte, gardée d'une connexion à l'autre : se reconnecter ne remet pas la rafale à neuf.
 */
export class LogIntake {
  /** Celle du dernier `hello`. */
  version = ''
  private readonly bucket: TokenBucket
  private readonly sink: RelayedLogSink
  private readonly now: () => number
  private pending = { byHost: 0, byServer: 0 }
  private warnedAt = -Infinity

  constructor(
    private readonly hostKey: string,
    private readonly options: LogIntakeOptions = {},
  ) {
    const rate = options.rate ?? { perSecond: 200, burst: 1000 }
    this.now = options.now ?? Date.now
    this.bucket = new TokenBucket(rate.perSecond, rate.burst, this.now)
    this.sink = options.sink ?? toServerLog
  }

  receive(message: Extract<RunnerHostMessage, { t: 'log' }>, holds: (conversationId: string) => boolean): void {
    const base = { runnerHost: this.hostKey, runnerHostVersion: this.version }
    if (!this.bucket.take()) {
      // Pas même de quoi lire le message : ses pertes annoncées ne sont pas crues.
      this.lose(0, message.lines.length)
      return
    }
    let dropped = 0
    for (const line of message.lines) {
      if (!this.bucket.take()) {
        dropped++
        continue
      }
      const conversationId = line.conversationId && holds(line.conversationId) ? line.conversationId : undefined
      this.sink(line.level, { ...base, source: line.source, ...(conversationId ? { conversationId } : {}), hostTime: line.at }, line.text)
    }
    this.lose(message.dropped, dropped)
  }

  private lose(byHost: number, byServer: number): void {
    this.pending.byHost += byHost
    this.pending.byServer += byServer
    droppedTotal += byHost + byServer
    const lost = this.pending.byHost + this.pending.byServer
    if (lost === 0 || this.now() - this.warnedAt < (this.options.warnEveryMs ?? 10_000)) return
    this.warnedAt = this.now()
    this.sink(
      'warn',
      {
        runnerHost: this.hostKey,
        runnerHostVersion: this.version,
        source: 'runner-hosts',
        droppedByHost: this.pending.byHost,
        droppedByServer: this.pending.byServer,
      },
      `hôte de runner ${this.hostKey} : ${lost} ligne(s) de log perdue(s)`,
    )
    this.pending = { byHost: 0, byServer: 0 }
  }
}
