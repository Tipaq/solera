import { startCredentialGateway, type CredentialGateway } from './gateway.js'

/**
 * Un jeton de compte que le bac à sable ne voit pas (D12, #423) : la variable qui le
 * porte reçoit une sentinelle, et celle de l'URL d'API l'adresse d'une passerelle qui
 * pose le vrai jeton vers `upstream`.
 */
export interface MaskedCredential {
  variable: string
  baseUrlVariable: string
  upstream: string
  sentinelPrefix: string
  /** Une sentinelle imposée, que le CLI lit dans un fichier de son compte (Codex, #678). */
  sentinel?: string
}

const ANTHROPIC_API = 'https://api.anthropic.com'

/**
 * Le jeton de Claude à masquer, d'après ce que `accountEnv` a posé : le jeton OAuth de
 * longue durée d'un compte de Solera, ou sa clé d'API. Les sentinelles gardent le préfixe
 * du vrai genre de jeton, pour que l'API route la requête comme la sienne (spike #405).
 * Rien pour un autre compte : la connexion du CLI, qui se rafraîchit, ne se masque pas,
 * et une session confinée la refuse déjà.
 */
export function claudeMaskedCredential(accountEnv: Record<string, string>): MaskedCredential | null {
  if (accountEnv.CLAUDE_CODE_OAUTH_TOKEN) {
    return { variable: 'CLAUDE_CODE_OAUTH_TOKEN', baseUrlVariable: 'ANTHROPIC_BASE_URL', upstream: ANTHROPIC_API, sentinelPrefix: 'sk-ant-oat01-' }
  }
  if (accountEnv.ANTHROPIC_API_KEY) {
    return { variable: 'ANTHROPIC_API_KEY', baseUrlVariable: 'ANTHROPIC_BASE_URL', upstream: ANTHROPIC_API, sentinelPrefix: 'sk-ant-api03-' }
  }
  return null
}

/**
 * Les passerelles d'un bac à sable, une par jeton masqué, ouvertes au premier lancement
 * qui le porte et fermées avec lui. Tous les lancements d'une session reçoivent la même
 * sentinelle.
 */
export class MaskedCredentials {
  private readonly gateways = new Map<string, { credential: string; gateway: Promise<CredentialGateway> }>()
  private closed = false

  constructor(
    private readonly masked: readonly MaskedCredential[],
    private readonly start: typeof startCredentialGateway = startCredentialGateway,
  ) {}

  /**
   * Remplace dans `env` chaque jeton masqué par sa sentinelle, et pose l'URL de sa
   * passerelle. Une passerelle qui ne démarre pas fait lever : le lancement est refusé,
   * jamais fait avec le jeton en clair.
   */
  async apply(env: Record<string, string>): Promise<void> {
    for (const entry of this.masked) {
      const credential = env[entry.variable]
      if (!credential) continue
      const gateway = await this.gatewayFor(entry, credential)
      env[entry.variable] = gateway.sentinel
      env[entry.baseUrlVariable] = gateway.url
    }
  }

  async close(): Promise<void> {
    this.closed = true
    const open = [...this.gateways.values()]
    this.gateways.clear()
    await Promise.all(open.map(async ({ gateway }) => (await gateway.catch(() => null))?.close()))
  }

  private async gatewayFor(entry: MaskedCredential, credential: string): Promise<CredentialGateway> {
    if (this.closed) throw new Error('This confined environment is closed.')
    const known = this.gateways.get(entry.variable)
    // Le même jeton d'un lancement à l'autre ; un autre (un compte changé) a sa passerelle.
    if (known && known.credential === credential) return known.gateway
    if (known) void known.gateway.then((gateway) => gateway.close(), () => undefined)
    const gateway = this.start({ upstream: entry.upstream, credential, sentinelPrefix: entry.sentinelPrefix, sentinel: entry.sentinel })
    this.gateways.set(entry.variable, { credential, gateway })
    try {
      return await gateway
    } catch (err) {
      this.gateways.delete(entry.variable)
      throw new Error(`The credential gateway for ${entry.variable} did not start: ${(err as Error).message}`, { cause: err })
    }
  }
}
