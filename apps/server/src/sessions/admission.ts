import { HttpError } from '../http/errors.js'

/**
 * Admettre une session de plus selon la mémoire, et non selon un nombre (#310, décision
 * de Tim du 2026-12-01) : ni plafond global, ni plafond par projet. Ce qui compte, c'est
 * ce qu'il reste là où le CLI va tourner : la machine ou le conteneur du serveur pour
 * une session sur l'hôte ou dans un dev container Docker, le conteneur du pod du projet
 * pour une session dans Kubernetes.
 *
 * Quand la place manque, les sessions au repos du même endroit s'arrêtent d'abord, de la
 * plus ancienne à la plus récente : elles repartent en reprise au message suivant. Si
 * toutes travaillent, la session est refusée, avec ce qu'il reste. Pas de file
 * d'attente : un refus dit quoi faire, une attente sans fin ne dit rien.
 */

/** Ce qu'une session coûte, à vue : 400 à 500 Mo de RSS pour Claude (#302), arrondi au-dessus. */
export const SESSION_BYTES = 512 * 1024 ** 2

/** Ce qu'il reste là où la session tournerait. */
export interface Room {
  available: number
  /** La limite du pod d'un projet ; null pour la machine ou le conteneur du serveur. */
  podLimit: number | null
  /** Le pod partagé des sessions hors projet (#731) : ni projet, ni réglage de limite à lui. */
  sharedPod?: boolean
}

export function hasRoom(room: Room): boolean {
  return room.available >= SESSION_BYTES
}

const MB = 1024 ** 2

/** Le refus d'une session faute de mémoire, avec ce qu'il reste, en Mo. */
export function memoryRefusal(room: Room): HttpError {
  const params = { available: Math.floor(room.available / MB), needed: SESSION_BYTES / MB }
  if (room.podLimit === null) {
    return new HttpError(
      503,
      'session_memory_full',
      'Not enough memory for one more session: {available} MB free, and it needs about {needed} MB. Stop a session or a service, or wait for a conversation to finish.',
      params,
    )
  }
  if (room.sharedPod) {
    return new HttpError(
      503,
      'session_memory_full_shared_pod',
      'The pod of sessions outside a project is out of memory for one more session: {available} MB free out of {limit} MB, and it needs about {needed} MB. Stop one of these sessions, or wait for one to finish.',
      { ...params, limit: Math.floor(room.podLimit / MB) },
    )
  }
  return new HttpError(
    503,
    'session_memory_full_pod',
    "The project's pod is out of memory for one more session: {available} MB free out of {limit} MB, and it needs about {needed} MB. Stop a session or a service of the project, or raise its limit in its settings.",
    { ...params, limit: Math.floor(room.podLimit / MB) },
  )
}

/** Le temps laissé aux processus arrêtés pour rendre leur mémoire, avant de remesurer et de refuser. */
const SETTLE_MS = 1_500

/**
 * Fait la place d'une session : mesure, puis arrête les sessions au repos de l'endroit,
 * la plus ancienne d'abord, jusqu'à ce qu'il y ait de quoi la loger.
 *
 * Arrêter un runner ne fait que lui demander de sortir : sa mémoire revient un peu plus
 * tard. On ne remesure donc pas après chaque arrêt, ce qui ferait arrêter toutes les
 * sessions au repos pour une seule de plus ; chacune compte pour ce qu'elle coûte à vue,
 * et on ne remesure, après un délai, qu'avant de refuser.
 *
 * Deux démarrages simultanés peuvent voir la même place et passer tous deux : la marge
 * est d'une session, pas une réservation. Une mesure impossible (null) laisse passer.
 */
export async function admit(place: {
  measure: () => Promise<Room | null>
  /** Les sessions au repos de l'endroit, la plus ancienne d'abord. */
  idle: () => string[]
  stop: (id: string) => Promise<void>
  settleMs?: number
}): Promise<void> {
  const room = await place.measure()
  if (room === null || hasRoom(room)) return
  let freed = 0
  for (const id of place.idle()) {
    await place.stop(id)
    freed += SESSION_BYTES
    if (hasRoom({ ...room, available: room.available + freed })) return
  }
  if (freed === 0) throw memoryRefusal(room)
  await new Promise((resolve) => setTimeout(resolve, place.settleMs ?? SETTLE_MS))
  const settled = await place.measure()
  if (settled === null || hasRoom(settled)) return
  throw memoryRefusal(settled)
}
