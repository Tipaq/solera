import { connect, createServer, type AddressInfo, type Socket } from 'node:net'
import type { Endpoint } from './policy.js'

/**
 * Un relais TCP qui ne laisse entrer qu'une adresse (#740) : devant le proxy et l'écoute
 * des hôtes de runner d'un conteneur `sealed` sous Docker.
 *
 * Ces écoutes sont des adresses de l'hôte, et Linux accepte un paquet pour une adresse
 * locale quelle que soit l'interface d'arrivée : un conteneur qui se donnerait une route
 * (NET_ADMIN), ou forgerait ses paquets (NET_RAW), joindrait le proxy d'une autre session.
 * Le relais refuse toute connexion qui ne vient pas de l'adresse du conteneur sur son
 * réseau interne ; une adresse usurpée ne reçoit pas les réponses, routées vers son vrai
 * propriétaire. Le pendant des NetworkPolicy des pods scellés.
 */

export interface FilteredRelay extends Endpoint {
  close(): Promise<void>
}

/** L'adresse telle que le noyau la donne, sans le préfixe IPv4 dans IPv6. */
function bare(address: string | undefined): string {
  return (address ?? '').replace(/^::ffff:/u, '')
}

export async function startFilteredRelay(options: { listen: { host: string; port?: number }; target: Endpoint; allowed: string }): Promise<FilteredRelay> {
  const sockets = new Set<Socket>()
  const server = createServer((socket) => {
    if (bare(socket.remoteAddress) !== options.allowed) {
      socket.destroy()
      return
    }
    const upstream = connect(options.target.port, options.target.host)
    for (const end of [socket, upstream]) {
      sockets.add(end)
      end.on('close', () => sockets.delete(end))
      end.on('error', () => {
        socket.destroy()
        upstream.destroy()
      })
    }
    socket.pipe(upstream).pipe(socket)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen({ host: options.listen.host, port: options.listen.port ?? 0 }, () => {
      server.off('error', reject)
      server.on('error', () => undefined)
      resolve()
    })
  })
  const address = server.address() as AddressInfo
  return {
    host: address.address,
    port: address.port,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy()
        server.close(() => resolve())
      }),
  }
}
