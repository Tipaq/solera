import { randomBytes } from 'node:crypto'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import type { ExecutionEnvironment } from '@solera/protocol'
import { EnvironmentUnavailableError } from '../../provider.js'
import { credentialRelay, injected, isRootPath, refuseUpgradeSocket, type CredentialRelay } from './gateway.js'
import { baseUrlArguments, baseUrlValue, type MaskedCredential } from './masking.js'

/** Le chemin des passerelles sur le port des agents : `<préfixe>/<id>/v1/messages`. */
export const CREDENTIAL_GATEWAY_PATH = '/api/v1/credential-gateway'

/**
 * Les passerelles de jetons des pods de session (D12 dans le cluster, #737) et des
 * conteneurs éphémères de Docker (#739).
 *
 * Sous srt, chaque passerelle écoute sur la boucle locale de l'hôte (`gateway.ts`). Un
 * pod, lui, ne joint du serveur que le port des agents, le seul que la NetworkPolicy
 * de `solera-envs` lui ouvre : les passerelles y sont servies sous un chemin, une par
 * jeton masqué, à l'adresse du Service de Solera. Le vrai jeton reste dans le processus
 * du serveur, dans un autre pod que l'agent.
 *
 * Ce port est commun à tous les pods : l'identifiant du chemin est aléatoire, et une
 * requête qui ne porte pas exactement la sentinelle de sa passerelle est refusée sans
 * rien relayer. Un pod qui viserait la passerelle d'une autre session n'y gagne rien.
 */
export class CredentialRoutes {
  private readonly relays = new Map<string, CredentialRelay>()
  private served = false

  /**
   * `baseUrl` : le serveur vu des pods, l'adresse du port des agents par son Service ;
   * pour Docker, l'adresse du serveur que les agents joignent, vue de l'hôte, lue à la
   * première passerelle. `unserved` : pourquoi aucune passerelle ne se joint tant que
   * rien ne sert ces chemins.
   */
  constructor(
    private readonly baseUrl: string | (() => string),
    private readonly unserved: string,
  ) {}

  /** Un serveur sert désormais ces chemins : sans lui, aucune passerelle ne se joint. */
  markServed(): void {
    this.served = true
  }

  /**
   * Sert ces chemins sur `server` avant son propre routeur, et le marque servi : le
   * serveur principal, que les conteneurs de Docker joignent (#739). Hors du routeur,
   * comme sur le port des agents : la requête est relayée telle quelle.
   */
  serveOn(server: Server): void {
    const routers = server.listeners('request') as Array<(incoming: IncomingMessage, outgoing: ServerResponse) => void>
    server.removeAllListeners('request')
    server.on('request', (incoming: IncomingMessage, outgoing: ServerResponse) => {
      if (this.handle(incoming, outgoing)) return
      for (const router of routers) router.call(server, incoming, outgoing)
    })
    // Les WebSockets du serveur ont leurs écouteurs, qui fermeraient celui d'une
    // passerelle : il reçoit le refus de la passerelle (426), les autres passent. Seuls
    // les écouteurs déjà posés passent derrière ce filtre : un écouteur ajouté ensuite
    // (le relais des design systems, à `onReady`) doit reprendre celui-ci derrière son
    // propre aiguillage, comme il le fait, sans quoi une passerelle n'y aurait plus son 426.
    const upgrades = server.listeners('upgrade') as Array<(incoming: IncomingMessage, socket: Duplex, head: Buffer) => void>
    if (upgrades.length > 0) {
      server.removeAllListeners('upgrade')
      server.on('upgrade', (incoming: IncomingMessage, socket: Duplex, head: Buffer) => {
        if (this.refuseUpgrade(incoming, socket)) return
        for (const upgrade of upgrades) upgrade.call(server, incoming, socket, head)
      })
    }
    this.markServed()
  }

  /**
   * Ouvre une passerelle vers `upstream` pour `credential`. Lève quand rien ne la sert :
   * la session est alors refusée, pas lancée avec son jeton.
   */
  open(options: { upstream: string; credential: string; sentinelPrefix: string; sentinel?: string }): { url: string; sentinel: string; close(): void } {
    if (!this.served) throw new Error(this.unserved)
    const relay = credentialRelay(options)
    const id = randomBytes(24).toString('base64url')
    this.relays.set(id, relay)
    return {
      url: `${typeof this.baseUrl === 'string' ? this.baseUrl : this.baseUrl()}${CREDENTIAL_GATEWAY_PATH}/${id}`,
      sentinel: relay.sentinel,
      close: () => {
        if (this.relays.get(id) !== relay) return
        this.relays.delete(id)
        relay.close()
      },
    }
  }

  /**
   * Refuse par 426 un WebSocket qui vise une passerelle, sans rien relayer : Codex
   * repasse alors en HTTPS du premier coup. false s'il n'est pas sous son chemin.
   */
  refuseUpgrade(incoming: IncomingMessage, socket: Duplex): boolean {
    if (!isGatewayPath(incoming.url)) return false
    refuseUpgradeSocket(socket)
    return true
  }

  /** Sert `incoming` s'il vise une passerelle ; false s'il n'est pas sous son chemin. */
  handle(incoming: IncomingMessage, outgoing: ServerResponse): boolean {
    const url = incoming.url ?? '/'
    if (!isGatewayPath(url)) return false
    const rest = url.slice(CREDENTIAL_GATEWAY_PATH.length + 1)
    const slash = rest.indexOf('/')
    const id = slash < 0 ? rest : rest.slice(0, slash)
    const relay = this.relays.get(id)
    if (!relay || slash < 0) {
      outgoing.writeHead(404).end()
      return true
    }
    // La racine n'est jamais relayée : le relais y répond 404, sentinelle ou non.
    if (!isRootPath(rest.slice(slash)) && !carriesSentinel(incoming, relay.sentinel)) {
      outgoing.writeHead(401).end()
      return true
    }
    relay.relay(incoming, outgoing, rest.slice(slash))
    return true
  }
}

function isGatewayPath(url: string | undefined): boolean {
  return (url ?? '/').startsWith(`${CREDENTIAL_GATEWAY_PATH}/`)
}

function carriesSentinel(incoming: IncomingMessage, sentinel: string): boolean {
  return [incoming.headers.authorization, incoming.headers['x-api-key']].some(
    (value) => typeof value === 'string' && injected(value, sentinel, '') !== null,
  )
}

/**
 * Les jetons masqués d'un pod ou d'un conteneur de session, sur le modèle de
 * `MaskedCredentials` : une passerelle par jeton, ouverte au premier lancement qui le
 * porte, la même sentinelle pour tous les lancements de la session, fermées avec lui.
 * Synchrone : un pod lance ses processus sans attendre.
 */
export class RoutedCredentials {
  private readonly gateways = new Map<string, { credential: string; gateway: ReturnType<CredentialRoutes['open']> }>()
  private closed = false

  constructor(
    private readonly masked: readonly MaskedCredential[],
    private readonly routes: CredentialRoutes | null,
    /** L'URL d'une passerelle, vue de là où l'agent tourne. */
    private readonly reach: (url: string) => string = (url) => url,
  ) {}

  /**
   * La requête, ses jetons masqués remplacés par leur sentinelle. Une passerelle qu'on
   * ne peut pas ouvrir refuse le lancement, jamais fait avec le jeton en clair.
   */
  request<T extends { env?: NodeJS.ProcessEnv; args: string[] }>(request: T, environment: ExecutionEnvironment): T {
    if (!request.env) return request
    const env = { ...request.env }
    let args: string[]
    try {
      args = this.apply(env)
    } catch (err) {
      const detail = (err as Error).message
      throw new EnvironmentUnavailableError(environment, detail, { code: 'credential_masking_failed', params: { detail } })
    }
    return { ...request, env, args: [...request.args, ...args] }
  }

  /**
   * Remplace dans `env` chaque jeton masqué par sa sentinelle, et pose l'URL de sa
   * passerelle. Rend les arguments à ajouter au lancement (`baseUrlArgs`). Lève sinon.
   */
  apply(env: NodeJS.ProcessEnv): string[] {
    const args: string[] = []
    for (const entry of this.masked) {
      const credential = env[entry.variable]
      if (!credential) continue
      const gateway = this.gatewayFor(entry, credential)
      const url = this.reach(gateway.url)
      env[entry.variable] = gateway.sentinel
      env[entry.baseUrlVariable] = baseUrlValue(entry, url)
      args.push(...baseUrlArguments(entry, url))
    }
    return args
  }

  close(): void {
    this.closed = true
    for (const { gateway } of this.gateways.values()) gateway.close()
    this.gateways.clear()
  }

  private gatewayFor(entry: MaskedCredential, credential: string): ReturnType<CredentialRoutes['open']> {
    if (this.closed) throw new Error('This confined environment is closed.')
    if (!this.routes) throw new Error('This server has no credential gateway for this environment.')
    const known = this.gateways.get(entry.variable)
    if (known && known.credential === credential) return known.gateway
    // Un autre jeton (un compte changé) a sa passerelle ; l'ancienne ne sert plus.
    if (known) {
      known.gateway.close()
      this.gateways.delete(entry.variable)
    }
    const gateway = this.routes.open({ upstream: entry.upstream, credential, sentinelPrefix: entry.sentinelPrefix, sentinel: entry.sentinel })
    this.gateways.set(entry.variable, { credential, gateway })
    return gateway
  }
}
