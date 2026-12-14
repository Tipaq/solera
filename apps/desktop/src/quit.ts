import { dialog } from 'electron'
import type { DesktopActivity, DesktopStopResult } from '@solera/protocol'
import { quitChoices, type QuitChoice } from './quit-prompt'
import { text } from './texts'

/** Ce qu'il faut pour parler au serveur avec la session de l'app. */
export interface ServerAccess {
  origin: string
  /** L'en-tête `Cookie` de la session remise à la poignée de main. */
  cookie: string
}

/**
 * La réponse : *Arrêter* tout (`stop`), ou quitter en laissant ce qui survit au serveur
 * (`leave`, qui vaut aussi quand rien ne travaille). Null : l'app reste ouverte.
 */
export type QuitDecision = 'stop' | 'leave'

/** Assez pour un serveur occupé, pas assez pour qu'un serveur figé retienne l'app. */
const ACTIVITY_TIMEOUT_MS = 5_000
/** Les runners ont 10 s, en parallèle, puis les hôtes 6 s (`stopEverything`, côté serveur). */
const STOP_TIMEOUT_MS = 60_000

/**
 * Demande, avant de quitter, ce qu'il faut faire des agents qui travaillent encore :
 * *Arrêter*, *Laisser finir* ou *Annuler* (D14). Avec *Arrêter*, les runners et les
 * hôtes de runner sont déjà arrêtés au retour ; reste à l'app de vider le groupe du
 * serveur une fois celui-ci arrêté (`RunningServer.purge`).
 *
 * Sans agent au travail, rien n'est demandé. Un serveur qui ne répond pas ne dit pas qui
 * travaille : l'app quitte comme avant, et l'arrêt du serveur range ce qu'il porte.
 */
export async function confirmQuit(access: ServerAccess, logFile: string): Promise<QuitDecision | null> {
  const activity = await call<DesktopActivity>(access, 'GET', '/api/desktop/activity', ACTIVITY_TIMEOUT_MS).catch(() => null)
  const choices = activity && quitChoices(activity)
  if (!activity || !choices) return 'leave'

  const { response } = await dialog.showMessageBox({
    type: 'question',
    message: activity.working === 1 ? text('quitWorkingOne') : text('quitWorkingMany', { count: String(activity.working) }),
    detail: quitDetail(activity, choices),
    buttons: choices.map(buttonLabel),
    // Entrée ne tue jamais rien : elle laisse finir, ou annule.
    defaultId: choices.includes('letFinish') ? choices.indexOf('letFinish') : choices.indexOf('cancel'),
    cancelId: choices.indexOf('cancel'),
    noLink: true,
  })
  const choice = choices[response] ?? 'cancel'
  if (choice === 'cancel') return null
  if (choice === 'letFinish') return 'leave'
  return (await stopAgents(access, logFile)) ? 'stop' : null
}

function quitDetail(activity: DesktopActivity, choices: QuitChoice[]): string {
  const lines = [text('quitDetailStop')]
  if (!choices.includes('letFinish')) {
    lines.push(text('quitDetailInServer'))
    return lines.join('\n\n')
  }
  lines.push(text('quitDetailLetFinish'))
  const inServer = activity.working - activity.survivors
  if (inServer > 0) lines.push(text('quitDetailSomeInServer', { count: String(inServer) }))
  return lines.join('\n\n')
}

function buttonLabel(choice: QuitChoice): string {
  if (choice === 'stop') return text('stopAgents')
  if (choice === 'letFinish') return text('letFinish')
  return text('cancel')
}

/**
 * *Arrêter* : le serveur arrête chaque runner et chaque hôte de runner, puis dit ce qui
 * vit encore. Un échec, ou un reste, se dit ; l'utilisateur choisit alors de quitter
 * quand même ou de rester.
 */
async function stopAgents(access: ServerAccess, logFile: string): Promise<boolean> {
  let result: DesktopStopResult
  try {
    result = await call<DesktopStopResult>(access, 'POST', '/api/desktop/stop-agents', STOP_TIMEOUT_MS)
  } catch (err) {
    return quitAnyway(text('stopFailed'), text('stopFailedDetail', { message: err instanceof Error ? err.message : String(err), log: logFile }))
  }
  if (result.remaining.length === 0) return true
  return quitAnyway(text('stopLeftovers'), text('stopLeftoversDetail', { pids: result.remaining.join(', '), log: logFile }))
}

async function quitAnyway(message: string, detail: string): Promise<boolean> {
  const { response } = await dialog.showMessageBox({
    type: 'warning',
    message,
    detail,
    buttons: [text('quitAnyway'), text('cancel')],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  })
  return response === 0
}

async function call<T>(access: ServerAccess, method: 'GET' | 'POST', path: string, timeoutMs: number): Promise<T> {
  const response = await fetch(`${access.origin}${path}`, {
    method,
    headers: { cookie: access.cookie },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) throw new Error(`${method} ${path} : HTTP ${response.status}`)
  return (await response.json()) as T
}
