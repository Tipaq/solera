import type { DesktopActivity } from '@solera/protocol'

/** Ce que l'utilisateur peut répondre quand il quitte pendant que des agents travaillent. */
export type QuitChoice = 'stop' | 'letFinish' | 'cancel'

/**
 * Les réponses à proposer, dans l'ordre des boutons, ou null quand rien ne travaille et
 * que l'app peut quitter sans rien demander.
 *
 * *Laisser finir* n'a de sens que pour les sessions qu'un hôte de runner porte : elles
 * survivent au serveur (ADR 0006). Celles qui tournent dans le serveur s'arrêtent avec
 * lui quoi qu'on réponde ; quand aucune ne survivrait, le choix n'est pas offert.
 */
export function quitChoices(activity: DesktopActivity): QuitChoice[] | null {
  if (activity.working === 0) return null
  return activity.survivors > 0 ? ['stop', 'letFinish', 'cancel'] : ['stop', 'cancel']
}
