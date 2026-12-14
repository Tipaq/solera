import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { credentialRelay, injected, type CredentialRelay } from './gateway.js'
import type { MaskedCredential } from './masking.js'

/** Le chemin des passerelles sur le port des agents : `<préfixe>/<id>/v1/messages`. */
export const CREDENTIAL_GATEWAY_PATH = '/api/v1/credential-gateway'

/**
 * Les passerelles de jetons des pods de session (D12 dans le cluster, #737).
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

  /** `baseUrl` : le serveur vu des pods, l'adresse du port des agents par son Service. */
  constructor(private readonly baseUrl: string) {}

  /** Le port des agents sert désormais ces chemins : sans lui, un pod ne joindrait aucune passerelle. */
  markServed(): void {
    this.served = true
  }

  /**
   * Ouvre une passerelle vers `upstream` pour `credential`. Lève quand le port des agents
   * ne la sert pas : la session est alors refusée, pas lancée avec son jeton.
   */
  open(options: { upstream: string; credential: string; sentinelPrefix: string }): { url: string; sentinel: string; close(): void } {
    if (!this.served) {
      throw new Error("Solera's agent port is off (server.agent_port): a pod cannot reach the credential gateway.")
    }
    const relay = credentialRelay(options)
    const id = randomBytes(24).toString('base64url')
    this.relays.set(id, relay)
    return {
      url: `${this.baseUrl}${CREDENTIAL_GATEWAY_PATH}/${id}`,
      sentinel: relay.sentinel,
      close: () => {
        if (this.relays.get(id) !== relay) return
        this.relays.delete(id)
        relay.close()
      },
    }
  }

  /** Sert `incoming` s'il vise une passerelle ; false s'il n'est pas sous son chemin. */
  handle(incoming: IncomingMessage, outgoing: ServerResponse): boolean {
    const url = incoming.url ?? '/'
    if (!url.startsWith(`${CREDENTIAL_GATEWAY_PATH}/`)) return false
    const rest = url.slice(CREDENTIAL_GATEWAY_PATH.length + 1)
    const slash = rest.indexOf('/')
    const id = slash < 0 ? rest : rest.slice(0, slash)
    const relay = this.relays.get(id)
    if (!relay || slash < 0) {
      outgoing.writeHead(404).end()
      return true
    }
    if (!carriesSentinel(incoming, relay.sentinel)) {
      outgoing.writeHead(401).end()
      return true
    }
    relay.relay(incoming, outgoing, rest.slice(slash))
    return true
  }
}

function carriesSentinel(incoming: IncomingMessage, sentinel: string): boolean {
  return [incoming.headers.authorization, incoming.headers['x-api-key']].some(
    (value) => typeof value === 'string' && injected(value, sentinel, '') !== null,
  )
}

/**
 * Les jetons masqués d'un pod de session, sur le modèle de `MaskedCredentials` : une
 * passerelle par jeton, ouverte au premier lancement qui le porte, la même sentinelle
 * pour tous les lancements de la session, fermées avec le pod. Synchrone : un pod lance
 * ses processus sans attendre.
 */
export class RoutedCredentials {
  private readonly gateways = new Map<string, { credential: string; gateway: ReturnType<CredentialRoutes['open']> }>()
  private closed = false

  constructor(
    private readonly masked: readonly MaskedCredential[],
    private readonly routes: CredentialRoutes | null,
  ) {}

  /** Remplace dans `env` chaque jeton masqué par sa sentinelle, et pose l'URL de sa passerelle. Lève sinon. */
  apply(env: NodeJS.ProcessEnv): void {
    for (const entry of this.masked) {
      const credential = env[entry.variable]
      if (!credential) continue
      const gateway = this.gatewayFor(entry, credential)
      env[entry.variable] = gateway.sentinel
      env[entry.baseUrlVariable] = gateway.url
    }
  }

  close(): void {
    this.closed = true
    for (const { gateway } of this.gateways.values()) gateway.close()
    this.gateways.clear()
  }

  private gatewayFor(entry: MaskedCredential, credential: string): ReturnType<CredentialRoutes['open']> {
    if (this.closed) throw new Error('This confined pod is closed.')
    if (!this.routes) throw new Error('This server has no credential gateway for pods.')
    const known = this.gateways.get(entry.variable)
    if (known && known.credential === credential) return known.gateway
    // Un autre jeton (un compte changé) a sa passerelle ; l'ancienne ne sert plus.
    if (known) {
      known.gateway.close()
      this.gateways.delete(entry.variable)
    }
    const gateway = this.routes.open({ upstream: entry.upstream, credential, sentinelPrefix: entry.sentinelPrefix })
    this.gateways.set(entry.variable, { credential, gateway })
    return gateway
  }
}
