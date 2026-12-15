import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import type { Config } from '../config.js'

/**
 * L'adresse de Solera que le CLI d'une session joint, pour son serveur MCP.
 *
 * Elle dépend de l'environnement où le CLI tourne (ADR 0001) : sur l'hôte et en bac à
 * sable natif, il partage le réseau du serveur et la boucle locale suffit ; depuis un
 * conteneur, il faudra l'adresse de l'hôte vue du conteneur. Seul l'hôte existe pour
 * l'instant : le dev container ajoutera sa branche ici, et nulle part ailleurs.
 *
 * Distincte de `publicUrl`, qui sert les liens montrés à une personne, peut-être sur un
 * autre appareil : le CLI, lui, est sur la machine, et passer par le nom public le
 * ferait dépendre du réseau pour parler à son voisin.
 */
export function soleraUrlForAgents(server: Pick<Config['server'], 'host' | 'port' | 'agentUrl'>): string {
  if (server.agentUrl) return server.agentUrl.replace(/\/+$/, '')
  return soleraUrlOnMachine(server)
}

/**
 * L'adresse où le serveur s'écoute lui-même sur la machine, sans `agentUrl` : celle d'un
 * processus qui tourne à côté de lui. C'est celle du MCP d'une session `sealed` sur
 * l'hôte (#746) : son proxy refuse tout nom de domaine sur le port d'un point d'entrée
 * du serveur, et un `agentUrl` en `https://nom`, sur 443, y fermerait l'API de son CLI.
 */
export function soleraUrlOnMachine(server: Pick<Config['server'], 'host' | 'port'>): string {
  return `http://${reachableHost(server.host)}:${server.port}`
}

/**
 * Une adresse d'écoute « partout » ne se joint pas telle quelle : on la remplace par la
 * boucle locale, que le serveur écoute alors aussi. Une adresse précise (celle de
 * Tailscale seule, par exemple) est la seule où il réponde : on la garde.
 */
function reachableHost(host: string): string {
  if (host === '' || host === '0.0.0.0' || host === '::' || host === '[::]' || isLocalhost(host)) return '127.0.0.1'
  return bracketed(host)
}

function bracketed(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
}

/** `localhost` et ses sous-domaines (RFC 6761), que le serveur écoute sur toutes leurs adresses. */
function isLocalhost(host: string): boolean {
  const name = host.toLowerCase().replace(/\.$/u, '')
  return name === 'localhost' || name.endsWith('.localhost')
}

/**
 * L'adresse IP où le serveur s'écoute sur la machine, `server.host` résolu comme le fait
 * `listen` : le proxy d'une session `sealed` n'ouvre la boucle locale que par son IP
 * (#753), et un nom comme `solera-box` y serait refusé. Une IP ou une adresse « partout »
 * se gardent telles que `soleraUrlOnMachine` les écrit. Un nom qui ne se résout pas lève,
 * en le disant : le serveur ne pourrait pas s'écouter non plus.
 */
export async function machineAddressOf(host: string): Promise<string> {
  const bare = host.replace(/^\[(.*)\]$/u, '$1')
  if (bare === '' || isIP(bare) !== 0 || isLocalhost(bare)) return reachableHost(host).replace(/^\[(.*)\]$/u, '$1')
  try {
    return (await lookup(bare)).address
  } catch (err) {
    throw new Error(`server.host "${host}" does not resolve to an address (${(err as Error).message}): set it to an IP address.`)
  }
}

/** L'URL du serveur à une adresse de la machine (`machineAddressOf`), au port de l'interface. */
export function soleraUrlAt(address: string, server: Pick<Config['server'], 'port'>): string {
  return `http://${bracketed(address)}:${server.port}`
}
