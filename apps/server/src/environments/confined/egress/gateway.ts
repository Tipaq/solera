import { randomBytes } from 'node:crypto'
import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http'
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https'
import type { AddressInfo, Socket } from 'node:net'
import type { Duplex } from 'node:stream'

/**
 * La passerelle de jetons d'une session confinée (D12, #423) : un reverse proxy HTTP que
 * le CLI vise comme son URL d'API (`ANTHROPIC_BASE_URL` pour Claude), et qui relaie vers
 * le seul hôte d'API du CLI en y posant le vrai jeton.
 *
 * Le bac à sable ne tient qu'une sentinelle, aléatoire et propre à la session. La
 * passerelle tourne dans le serveur, hors de portée de l'agent : srt lui cache les
 * processus et les fichiers de l'hôte. Elle ne fait que remplacer la sentinelle par le
 * jeton, à l'identique ou après `Bearer `. Tout autre identifiant que le client envoie
 * est retiré : la passerelle ne relaie jamais un jeton qu'elle n'a pas posé, et n'en pose
 * jamais un qu'on ne lui a pas demandé par la sentinelle.
 *
 * Pourquoi pas `HTTPS_PROXY` vers le proxy de srt : les commandes de l'agent hériteraient
 * de la variable du CLI, et en `workspace` tout hôte absent de la liste de srt (qui
 * refuse `*`) serait coupé. Le point d'entrée d'API ne détourne que le trafic d'API du
 * CLI, sans CA ni terminaison TLS. En `sealed` (#412), le proxy de srt n'a qu'à autoriser
 * l'adresse de la passerelle.
 */

export interface GatewayOptions {
  /** L'origine de l'API, en HTTPS vérifié : `https://api.anthropic.com`. */
  upstream: string
  /** Le vrai jeton, que seule la passerelle tient. */
  credential: string
  /** Le préfixe de la sentinelle, celui d'un vrai jeton du même genre (`sk-ant-oat01-`) : l'API la route comme lui. */
  sentinelPrefix: string
  /**
   * La sentinelle, quand le CLI la lit dans un fichier commun aux sessions de son compte
   * (l'`auth.json` du home masqué de Codex, #678) ; tirée au hasard sinon.
   */
  sentinel?: string
  /** Où écouter : `127.0.0.1` sur un port libre par défaut. */
  listen?: { host: string; port?: number }
}

export interface CredentialGateway {
  host: string
  port: number
  /** L'URL d'API à donner au CLI. */
  url: string
  /** Ce que le bac à sable reçoit à la place du jeton. */
  sentinel: string
  /** Résolue quand la passerelle s'est arrêtée, d'elle-même ou par `close`. */
  closed: Promise<void>
  /** Arrête la passerelle et coupe les connexions ouvertes. Idempotent. */
  close(): Promise<void>
}

/** Les en-têtes qui portent un identifiant : jamais relayés tels quels. */
const CREDENTIAL_HEADERS = new Set(['authorization', 'x-api-key', 'proxy-authorization', 'cookie'])

/** Ceux où la sentinelle est remplacée par le jeton. */
const INJECTED_HEADERS = new Set(['authorization', 'x-api-key'])

/** Propres à un saut, retirés dans les deux sens (RFC 9110 §7.6.1). */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'te',
  'trailer',
  'upgrade',
  'host',
])

export function newSentinel(prefix: string): string {
  return `${prefix}solera-sentinel-${randomBytes(32).toString('base64url')}`
}

/** Vrai pour une sentinelle que `newSentinel(prefix)` a pu tirer. */
export function isSentinel(value: string, prefix: string): boolean {
  if (!value.startsWith(`${prefix}solera-sentinel-`)) return false
  return /^[\w-]{43}$/u.test(value.slice(`${prefix}solera-sentinel-`.length))
}

/**
 * Le jeton à la place de la sentinelle, quand l'en-tête la porte exactement ; null sinon,
 * et l'en-tête est alors retiré.
 */
export function injected(value: string, sentinel: string, credential: string): string | null {
  if (value === sentinel) return credential
  if (value === `Bearer ${sentinel}`) return `Bearer ${credential}`
  return null
}

/** Les en-têtes relayés vers l'API : sans saut ni identifiant, la sentinelle remplacée. */
export function upstreamHeaders(headers: IncomingHttpHeaders, sentinel: string, credential: string): Record<string, string | string[]> {
  const listed = new Set(
    String(headers.connection ?? '')
      .split(',')
      .map((name) => name.trim().toLowerCase())
      .filter(Boolean),
  )
  const out: Record<string, string | string[]> = {}
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP.has(name) || listed.has(name)) continue
    if (CREDENTIAL_HEADERS.has(name)) {
      if (!INJECTED_HEADERS.has(name) || typeof value !== 'string') continue
      const replaced = injected(value, sentinel, credential)
      if (replaced !== null) out[name] = replaced
      continue
    }
    out[name] = value
  }
  return out
}

function responseHeaders(headers: IncomingHttpHeaders): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {}
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined && !HOP_BY_HOP.has(name)) out[name] = value
  }
  return out
}

/** Le relais d'une passerelle : ce qui pose le jeton, détaché de l'écoute qui le sert. */
export interface CredentialRelay {
  sentinel: string
  /** Relaie `incoming` vers l'API, au chemin `path` (qui commence par `/`). */
  relay(incoming: IncomingMessage, outgoing: ServerResponse, path: string): void
  /** Coupe les connexions gardées vers l'API. */
  close(): void
}

/**
 * Le relais d'un jeton vers `upstream`, sans écoute à lui : `startCredentialGateway` le
 * sert sur la boucle locale, `CredentialRoutes` sous un chemin du port des agents (#737).
 */
export function credentialRelay(options: Pick<GatewayOptions, 'upstream' | 'credential' | 'sentinelPrefix' | 'sentinel'>): CredentialRelay {
  const upstream = new URL(options.upstream)
  if (upstream.pathname !== '/' || upstream.search || upstream.username || upstream.password) {
    throw new Error(`The upstream of a credential gateway must be a bare origin, not ${upstream.href}.`)
  }
  const secure = upstream.protocol === 'https:'
  const send = secure ? httpsRequest : httpRequest
  const agent = secure ? new HttpsAgent({ keepAlive: true }) : undefined
  const sentinel = options.sentinel ?? newSentinel(options.sentinelPrefix)

  const relay = (incoming: IncomingMessage, outgoing: ServerResponse, path: string) => {
    if (incoming.headers.upgrade) {
      refuseUpgrade(outgoing)
      return
    }
    // Une URL absolue ferait de la passerelle un proxy vers n'importe quel hôte.
    if (!path.startsWith('/')) {
      outgoing.writeHead(400).end()
      return
    }
    if (isRootPath(path)) {
      outgoing.writeHead(404, { 'content-length': '0' }).end()
      return
    }
    const forward = send(
      {
        protocol: upstream.protocol,
        hostname: upstream.hostname,
        port: upstream.port || undefined,
        method: incoming.method,
        path,
        headers: { ...upstreamHeaders(incoming.headers, sentinel, options.credential), host: upstream.host },
        agent,
      },
      (answer) => {
        outgoing.writeHead(answer.statusCode ?? 502, answer.statusMessage, responseHeaders(answer.headers))
        answer.pipe(outgoing)
        answer.once('error', () => outgoing.destroy())
      },
    )
    forward.once('error', () => {
      if (!outgoing.headersSent) outgoing.writeHead(502).end()
      else outgoing.destroy()
    })
    // Le client parti, la requête vers l'API s'arrête aussi : un flux SSE n'a plus de lecteur.
    outgoing.once('close', () => {
      if (!outgoing.writableFinished) forward.destroy()
    })
    incoming.pipe(forward)
  }

  return { sentinel, relay, close: () => agent?.destroy() }
}

/**
 * Vrai pour la racine d'une passerelle, qu'elle ne relaie jamais : aucune API de CLI n'y
 * vit. Grok envoie un `GET /` sans identifiant à l'origine de son URL d'API (sondé sur
 * 1.0.62) : la passerelle de la boucle locale y répond 404, comme le port des agents
 * dans un pod, et Grok poursuit.
 */
export function isRootPath(path: string): boolean {
  return path === '/' || path.startsWith('/?')
}

/**
 * Le refus d'un WebSocket : rien ne passe qu'une requête relue. 426 plutôt qu'une
 * connexion coupée : Codex repasse alors aussitôt en HTTPS, quand une coupure lui fait
 * réessayer six secondes durant (sondé sur 0.163.0).
 */
function refuseUpgrade(outgoing: ServerResponse): void {
  outgoing.writeHead(426, { connection: 'close', 'content-length': '0' }).end()
}

/** Le même refus, sur le socket d'un `upgrade` qu'aucun `ServerResponse` ne porte. */
export function refuseUpgradeSocket(socket: Duplex): void {
  socket.end('HTTP/1.1 426 Upgrade Required\r\nconnection: close\r\ncontent-length: 0\r\n\r\n')
}

export async function startCredentialGateway(options: GatewayOptions): Promise<CredentialGateway> {
  const { sentinel, relay, close: closeRelay } = credentialRelay(options)
  const sockets = new Set<Socket>()

  const server = createServer((incoming, outgoing) => relay(incoming, outgoing, incoming.url ?? '/'))
  // Pas de WebSocket ni de CONNECT : rien ne doit passer qu'une requête relue.
  server.on('upgrade', (_request, socket: Socket) => refuseUpgradeSocket(socket))
  server.on('connect', (_request, socket: Socket) => socket.destroy())
  server.on('connection', (socket: Socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })

  const listen = options.listen ?? { host: '127.0.0.1' }
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(listen.port ?? 0, listen.host, () => {
      server.off('error', reject)
      resolve()
    })
  })
  const closed = new Promise<void>((resolve) => server.once('close', () => resolve()))
  const { address, port } = server.address() as AddressInfo
  const urlHost = address.includes(':') ? `[${address}]` : address

  let closing: Promise<void> | null = null
  return {
    host: address,
    port,
    url: `http://${urlHost}:${String(port)}`,
    sentinel,
    closed,
    close() {
      closing ??= new Promise<void>((resolve) => {
        server.close(() => resolve())
        for (const socket of sockets) socket.destroy()
        closeRelay()
      })
      return closing
    },
  }
}
