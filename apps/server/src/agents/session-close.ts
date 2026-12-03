import type { SoleraEvent } from '@solera/protocol'
import { serverLog } from '../logger.js'
import type { RunnerContext } from './types.js'

type ErrorEvent = Extract<SoleraEvent, { type: 'error' }>

/**
 * Raconte au journal la mort d'un runner : la panne s'il y en a une, puis la fin de
 * session qui referme le tour.
 *
 * La fin de session est ce qui éteint l'indicateur d'activité côté web. Un `error`
 * seul laisse le tour ouvert dans le fil replié, donc la conversation affichée « en
 * cours » à chaque rechargement, indéfiniment : c'est arrivé sur une écriture de
 * journal refusée en pleine session.
 *
 * Le statut est posé par l'appelant, avant l'appel : ce qui vient de tuer le runner
 * peut être l'écriture du journal elle-même, et le statut est le seul des deux qui
 * déverrouille l'interface. L'échec d'écriture s'arrête donc sur la sortie d'erreur,
 * plutôt que de remonter dans un `void consume()` ou un gestionnaire de sortie de
 * process, où il abattrait le daemon pour une base momentanément occupée.
 */
export function journalDeath(ctx: Pick<RunnerContext, 'emit'>, error: ErrorEvent | null): void {
  try {
    if (error) ctx.emit(error)
    ctx.emit({ type: 'session.ended', reason: 'interrupted' })
  } catch (err) {
    serverLog().error({ err }, 'fin de session non journalisée')
  }
}

/**
 * Le process du CLI est mort sans qu'on le lui demande : clore ce qui attend une
 * réponse, passer en erreur pour que le gestionnaire libère la session, et le dire au
 * journal avec la fin de stderr, qui dit pourquoi.
 *
 * La panne est marquée sans retour : la session est morte avec son process, et ses
 * travaux de fond avec elle. C'est ce qui fait refermer au fil son tour, ses outils et
 * ses tâches de fond même si la fin de session manque au journal. Le prochain message
 * repartira en reprise, dans un nouveau process.
 *
 * Chaque runner en avait sa copie, et elles avaient dérivé : la fin de stderr n'était
 * jointe que par Grok, et seul Claude marquait la panne sans retour.
 */
export function reportUnexpectedExit(
  ctx: Pick<RunnerContext, 'emit' | 'setStatus'>,
  turn: { stop(): void },
  message: string,
): void {
  turn.stop()
  // Le statut avant le journal : une écriture refusée ne doit pas laisser la
  // conversation en `running` alors que le process est déjà mort.
  ctx.setStatus('error')
  journalDeath(ctx, {
    type: 'error',
    code: 'runner_failed',
    message,
    recoverable: false,
  })
}

/** Ce que dit la mort d'un process : son code, et les dernières lignes de stderr. */
export function unexpectedExitMessage(what: string, code: number | null, stderrTail: string): string {
  const tail = stderrTail.trim().split('\n').slice(-3).join('\n')
  return `${what} stopped unexpectedly (code ${code ?? 'unknown'})${tail ? `: ${tail}` : '.'}`
}
