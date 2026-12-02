import { connect } from 'node:net'

/**
 * Vrai quand un Solera répond sur cette adresse. Les commandes qui réécrivent la base
 * (repointage, import) refusent de tourner à côté d'un serveur qui la tient ouverte et
 * réécrirait derrière elles.
 */
export function soleraAnswers(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port })
    socket.setTimeout(1000)
    socket.once('connect', () => (socket.destroy(), resolve(true)))
    socket.once('timeout', () => (socket.destroy(), resolve(false)))
    socket.once('error', () => resolve(false))
  })
}
