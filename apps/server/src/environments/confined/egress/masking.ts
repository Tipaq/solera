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
  /**
   * Pour un CLI qui prend son URL d'API dans sa configuration et non dans une variable :
   * les arguments à ajouter à son lancement, `{url}` remplacé par l'URL de la passerelle.
   */
  baseUrlArgs?: string[]
  /** Le chemin que le CLI attend au bout de l'URL de sa variable (`/v1` pour Grok). */
  baseUrlPath?: string
}

/** L'URL d'API que reçoit la variable du CLI : celle de la passerelle, et son chemin. */
export function baseUrlValue(entry: MaskedCredential, url: string): string {
  return `${url}${entry.baseUrlPath ?? ''}`
}

/** Les arguments qui donnent au CLI l'URL de sa passerelle ; aucun s'il la lit dans sa variable. */
export function baseUrlArguments(entry: MaskedCredential, url: string): string[] {
  return (entry.baseUrlArgs ?? []).map((arg) => arg.replaceAll('{url}', url))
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
 * La clé d'API d'un compte Codex à masquer (#678). Codex la lit dans l'`auth.json` de son
 * home : le home masqué du compte n'y porte que `sentinel`, et la vraie clé passe par
 * une variable de Solera, que le masquage remplace par la sentinelle et que Codex
 * ignore. L'URL de la passerelle lui arrive par `-c openai_base_url`, la seule qu'il
 * suive (sondé sur 0.163.0 : `OPENAI_BASE_URL` n'y fait plus rien).
 */
export function codexMaskedCredential(sentinel: string): MaskedCredential {
  return {
    variable: CODEX_API_KEY_VARIABLE,
    baseUrlVariable: 'SOLERA_CODEX_BASE_URL',
    upstream: 'https://api.openai.com',
    sentinelPrefix: CODEX_SENTINEL_PREFIX,
    sentinel,
    baseUrlArgs: ['-c', 'openai_base_url="{url}/v1"'],
  }
}

/** Le préfixe de la sentinelle de Codex : celui d'une clé de projet, que l'API route comme elle. */
export const CODEX_SENTINEL_PREFIX = 'sk-proj-'

/** La variable où Solera passe la clé d'API d'un compte Codex à masquer. */
export const CODEX_API_KEY_VARIABLE = 'SOLERA_CODEX_API_KEY'

/**
 * La clé d'API d'un compte Grok à masquer (#679). Grok la lit dans l'`auth.json` de son
 * home : le home masqué du compte n'y porte que `sentinel`, et la vraie clé passe par une
 * variable de Solera, que le masquage remplace par la sentinelle et que Grok ignore.
 * L'URL de la passerelle lui arrive par `GROK_XAI_API_BASE_URL`, qui mène toutes ses
 * requêtes, catalogue compris, vers elle (sondé sur 1.0.62).
 */
export function grokMaskedCredential(sentinel: string): MaskedCredential {
  return {
    variable: GROK_API_KEY_VARIABLE,
    baseUrlVariable: 'GROK_XAI_API_BASE_URL',
    baseUrlPath: '/v1',
    upstream: 'https://api.x.ai',
    sentinelPrefix: GROK_SENTINEL_PREFIX,
    sentinel,
  }
}

/** Le préfixe de la sentinelle de Grok : celui d'une clé d'API de xAI. */
export const GROK_SENTINEL_PREFIX = 'xai-'

/** La variable où Solera passe la clé d'API d'un compte Grok à masquer. */
export const GROK_API_KEY_VARIABLE = 'SOLERA_GROK_API_KEY'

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
   * passerelle. Rend les arguments à ajouter au lancement (`baseUrlArgs`). Une passerelle
   * qui ne démarre pas fait lever : le lancement est refusé, jamais fait avec le jeton en
   * clair.
   */
  async apply(env: Record<string, string>): Promise<string[]> {
    const args: string[] = []
    for (const entry of this.masked) {
      const credential = env[entry.variable]
      if (!credential) continue
      const gateway = await this.gatewayFor(entry, credential)
      env[entry.variable] = gateway.sentinel
      env[entry.baseUrlVariable] = baseUrlValue(entry, gateway.url)
      args.push(...baseUrlArguments(entry, gateway.url))
    }
    return args
  }

  /**
   * Le premier jeton masqué de `env` qui diffère de celui dont la passerelle est ouverte,
   * sans rien démarrer ni fermer : une session `sealed` ne peut pas en changer (#746).
   */
  changed(env: Record<string, string>): MaskedCredential | null {
    return this.masked.find((entry) => {
      const known = this.gateways.get(entry.variable)
      return env[entry.variable] && known && known.credential !== env[entry.variable]
    }) ?? null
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
