import { existsSync, readFileSync } from 'node:fs'
import { Agent, fetch } from 'undici'

/** Ce que Kubernetes monte dans un pod qui a un jeton de compte de service. */
const SERVICE_ACCOUNT = '/var/run/secrets/kubernetes.io/serviceaccount'

/** Le délai d'une requête REST : la création d'un pod répond tout de suite, son démarrage se suit à part. */
const REQUEST_TIMEOUT_MS = 30_000

/** Une réponse d'erreur de l'API, avec son code HTTP et la raison qu'elle donne (`NotFound`, `Forbidden`…). */
export class KubeError extends Error {
  constructor(
    readonly status: number,
    readonly reason: string,
    message: string,
  ) {
    super(message)
    this.name = 'KubeError'
  }
}

/**
 * Le peu de l'API Kubernetes dont le fournisseur « pod » a besoin, sur undici que le
 * serveur a déjà : quelques requêtes REST. Plus d'`exec` : tout ce qui tourne dans
 * un pod passe par son hôte de runner (#652, #654). Pas de client
 * officiel : il apporterait une dizaine de dépendances à un serveur qui tourne aussi
 * hors du cluster, et la publication du PC demande alors une installation complète.
 *
 * Le jeton est relu à chaque requête : celui que Kubernetes projette dans le pod
 * tourne toutes les heures.
 */
export class KubeApi {
  private readonly dispatcher: Agent

  constructor(
    private readonly server: string,
    private readonly token: () => string,
    ca: string | null,
  ) {
    this.dispatcher = new Agent({ connect: ca ? { ca } : {} })
  }

  /** L'API du cluster où tourne ce serveur, par son compte de service ; null hors d'un pod. */
  static inCluster(env: NodeJS.ProcessEnv = process.env): KubeApi | null {
    const host = env.KUBERNETES_SERVICE_HOST
    const port = env.KUBERNETES_SERVICE_PORT ?? '443'
    const tokenFile = `${SERVICE_ACCOUNT}/token`
    if (!host || !existsSync(tokenFile)) return null
    const caFile = `${SERVICE_ACCOUNT}/ca.crt`
    return new KubeApi(
      `https://${host.includes(':') ? `[${host}]` : host}:${port}`,
      () => readFileSync(tokenFile, 'utf8').trim(),
      existsSync(caFile) ? readFileSync(caFile, 'utf8') : null,
    )
  }

  /** Le namespace de ce pod, tel que Kubernetes l'écrit à côté du jeton. */
  static ownNamespace(): string | null {
    try {
      return readFileSync(`${SERVICE_ACCOUNT}/namespace`, 'utf8').trim() || null
    } catch {
      return null
    }
  }

  /**
   * Une requête REST ; rend le JSON de la réponse, ou null pour un 404 quand `missingOk`.
   * `contentType` : celui d'un PATCH (`application/merge-patch+json`).
   */
  async request<T>(method: string, path: string, body?: unknown, options: { missingOk?: boolean; contentType?: string } = {}): Promise<T | null> {
    const response = await fetch(`${this.server}${path}`, {
      method,
      dispatcher: this.dispatcher,
      headers: {
        authorization: `Bearer ${this.token()}`,
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': options.contentType ?? 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (response.status === 404 && options.missingOk) return null
    const text = await response.text()
    if (!response.ok) {
      let status: { reason?: string; message?: string } = {}
      try {
        status = JSON.parse(text) as typeof status
      } catch {
        // Une réponse qui n'est pas un Status (un proxy, une passerelle) : le texte suffit.
      }
      throw new KubeError(response.status, status.reason ?? '', status.message ?? (text.trim() || `HTTP ${response.status}`))
    }
    return (text ? JSON.parse(text) : null) as T
  }

  /** Le texte brut d'une ressource : le journal d'un conteneur. */
  async text(path: string): Promise<string> {
    const response = await fetch(`${this.server}${path}`, {
      dispatcher: this.dispatcher,
      headers: { authorization: `Bearer ${this.token()}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    const text = await response.text()
    if (!response.ok) throw new KubeError(response.status, '', text.trim() || `HTTP ${response.status}`)
    return text
  }
}
