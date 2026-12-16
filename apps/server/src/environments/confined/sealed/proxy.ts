import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { rootCertificates } from 'node:tls'
import { generateCa, validateCaPair } from '@anthropic-ai/sandbox-runtime'
import { startProxyOnly } from '@anthropic-ai/sandbox-runtime/dist/sandbox/proxy-only.js'
import { GITHUB_CRED } from './github.js'
import type { Endpoint, ProxyRequest, SealedPolicy } from './policy.js'

/**
 * Le proxy d'une session `sealed` (#412, D10) : celui de srt en mode « proxy seul »
 * (`startProxyOnly`), dans le process du serveur, une instance par session, et Solera
 * pour décideur.
 *
 * srt n'est pas lancé en process à part : il est embarqué dans le bundle du serveur, où
 * son `cli.js` n'existe pas. Le décideur lui parle par deux flux en mémoire, avec le
 * protocole de `decider-client` (trames JSON préfixées par leur longueur). Fermé par
 * défaut : un hôte hors de la liste du `hello` est refusé avant qu'on soit consulté, une
 * requête sans verdict à temps aussi, et un CONNECT qui ne peut pas être terminé
 * (tunnel opaque) aussi. Le TLS est terminé avec la CA de l'instance : le client doit lui
 * faire confiance (`clientEnv`).
 *
 * L'agent ne doit pas pouvoir lire ce process : c'est le cas sous bwrap (espace de PID
 * à part) comme dans un pod de session.
 */

/** Le délai de verdict de srt quand l'appelant n'en donne pas, et le nombre de corps attendus à la fois. */
const DEFAULT_DECIDER_TIMEOUT_MS = 30_000
const MAX_PENDING = 256

export interface SealedProxyOptions {
  policy: SealedPolicy
  /** Où écouter : la boucle locale sur un hôte, l'IP du pod du serveur dans le cluster. */
  listen: { host: string; port?: number }
  ca: SealedCa
  /** Combien de temps srt attend un verdict avant de refuser lui-même. */
  deciderTimeoutMs?: number
}

export interface SealedProxy extends Endpoint {
  /** Se résout quand le proxy s'est arrêté, de lui-même ou par `close`, avec la raison. */
  closed: Promise<string>
  close(): Promise<void>
}

/** La CA de terminaison TLS d'une instance, en PEM : une clé RSA (srt refuse une clé EC). */
export interface SealedCa {
  certPem: string
  keyPem: string
}

/**
 * La CA de l'instance, créée au premier besoin puis gardée dans le dossier de données :
 * sa génération (RSA 2048, en JavaScript) bloque le serveur une ou deux secondes, une
 * seule fois. Jamais lisible d'un agent : seul son certificat sort, par `clientEnv`.
 */
const CA_RENEW_BEFORE_MS = 30 * 24 * 3600 * 1000

export function sealedCa(dataDir: string): SealedCa {
  const dir = join(dataDir, 'sealed-ca')
  const certPath = join(dir, 'ca.crt')
  const keyPath = join(dir, 'ca.key')
  if (existsSync(certPath) && existsSync(keyPath)) {
    const ca = { certPem: readFileSync(certPath, 'utf8'), keyPem: readFileSync(keyPath, 'utf8') }
    const valid = validateCaPair(ca.certPem, ca.keyPem)
    // Renouvelée un mois avant sa fin : une session ne démarre pas avec une CA mourante.
    if (valid.ok && valid.notAfter.getTime() - Date.now() > CA_RENEW_BEFORE_MS) return ca
  }
  const generated = generateCa({ cn: 'Solera sealed sessions' })
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  writeFileSync(keyPath, generated.keyPem, { mode: 0o600 })
  writeFileSync(certPath, generated.certPem, { mode: 0o644 })
  return { certPem: generated.certPem, keyPem: generated.keyPem }
}

/** Une trame du protocole du décideur : la longueur sur 4 octets, puis le JSON. */
function frame(message: object): Buffer {
  const body = Buffer.from(JSON.stringify(message))
  const head = Buffer.alloc(4)
  head.writeUInt32BE(body.length)
  return Buffer.concat([head, body])
}

/** Les trames qui arrivent, une par message complet. */
function readFrames(onMessage: (message: Record<string, unknown>) => void, onBroken: () => void): (chunk: Buffer) => void {
  let buffer = Buffer.alloc(0)
  return (chunk) => {
    buffer = Buffer.concat([buffer, chunk])
    while (buffer.length >= 4) {
      const length = buffer.readUInt32BE(0)
      if (buffer.length < 4 + length) return
      let message: Record<string, unknown>
      try {
        message = JSON.parse(buffer.subarray(4, 4 + length).toString('utf8')) as Record<string, unknown>
      } catch {
        // Une trame illisible : on coupe le lien, et srt refuse tout ce qui suit.
        onBroken()
        return
      }
      buffer = buffer.subarray(4 + length)
      onMessage(message)
    }
  }
}

export async function startSealedProxy({ policy, listen, ca, deciderTimeoutMs }: SealedProxyOptions): Promise<SealedProxy> {
  // `toProxy` : ce que le décideur dit au proxy ; `fromProxy` : ce que le proxy lui demande.
  const toProxy = new PassThrough()
  const fromProxy = new PassThrough()
  // Les requêtes dont le corps est attendu, par identifiant.
  // Bornée : srt ne dit pas quand il abandonne une requête, et une Map ne se vide pas seule.
  // Une entrée plus vieille que le délai du décideur ne recevrait plus de verdict utile.
  const pending = new Map<number, { request: ProxyRequest; at: number }>()
  const pendingTtlMs = (deciderTimeoutMs ?? DEFAULT_DECIDER_TIMEOUT_MS) * 2
  const trimPending = (): void => {
    const limit = Date.now() - pendingTtlMs
    // Une Map garde l'ordre d'insertion : les plus anciennes sont en tête.
    for (const [id, entry] of pending) {
      if (entry.at >= limit && pending.size <= MAX_PENDING) break
      pending.delete(id)
    }
  }
  fromProxy.on(
    'data',
    readFrames((message) => {
      if (message.t === 'hello') {
        toProxy.write(frame({ t: 'hello', proto: 1, allowedDomains: policy.allowedDomains, deniedDomains: [] }))
        return
      }
      if (message.t === 'body') {
        const entry = pending.get(message.id as number)
        if (!entry) return
        const { request } = entry
        pending.delete(message.id as number)
        const data = Buffer.from(String(message.data ?? ''), 'base64')
        toProxy.write(frame({ t: 'verdict', id: message.id, ...policy.decideBody(request, data, message.cut === true) }))
        return
      }
      if (message.t !== 'req') return
      const request = message as unknown as ProxyRequest
      const verdict = policy.decide(request)
      // Le corps arrive dans une trame à part ; le verdict suit.
      if (verdict.action === 'need_body') {
        trimPending()
        pending.set(message.id as number, { request, at: Date.now() })
      }
      // Une raison sans caractère de contrôle : srt couperait le lien pour moins.
      toProxy.write(frame({ t: 'verdict', id: message.id, ...verdict }))
    }, () => toProxy.end()),
  )
  let resolveClosed!: (why: string) => void
  const closed = new Promise<string>((resolve) => {
    resolveClosed = resolve
  })
  const proxy = startProxyOnly({
    listen: { host: listen.host, port: listen.port ?? 0 },
    decider: { input: toProxy, output: fromProxy },
    caPem: `${ca.keyPem}\n${ca.certPem}`,
    // Le MCP est en HTTP clair : rien ne s'y injecte (la passerelle de jetons de D12 le
    // fait, à sa place). Seul le jeton GitHub (#774) se pose, sur du HTTPS terminé ici.
    plaintextHeaderSet: false,
    // Le jeton GitHub (#774) : Basic pour git sur github.com, Bearer pour l'API.
    credentialPlacements: [
      { class: GITHUB_CRED, host: 'github.com', scheme: 'basic', user: 'x-access-token' },
      { class: GITHUB_CRED, scheme: 'bearer' },
    ],
    ...(deciderTimeoutMs ? { deciderTimeoutMs } : {}),
    onClosed: (why) => resolveClosed(why),
  })
  try {
    await proxy.ready
  } catch (err) {
    await proxy.close('start failed')
    throw err
  }
  const address = proxy.listener.address()
  if (!address || typeof address === 'string') {
    await proxy.close('no address')
    throw new Error('The sealed proxy did not report its address.')
  }
  return {
    host: address.address,
    port: address.port,
    closed,
    close: async () => {
      pending.clear()
      await proxy.close('closed')
      toProxy.end()
      fromProxy.end()
    },
  }
}

/**
 * Le proxy d'une session sur le premier port libre d'une plage : dans le cluster, la
 * NetworkPolicy des pods scellés n'ouvre que cette plage du pod de Solera.
 */
export async function startSealedProxyInRange(
  options: Omit<SealedProxyOptions, 'listen'> & { host: string; ports: { from: number; to: number } },
): Promise<SealedProxy> {
  for (let port = options.ports.from; port <= options.ports.to; port++) {
    try {
      return await startSealedProxy({ ...options, listen: { host: options.host, port } })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw err
    }
  }
  throw new Error(`No free port for a sealed proxy between ${String(options.ports.from)} and ${String(options.ports.to)}.`)
}

/** Les fichiers de confiance d'une session `sealed`, à écrire où son bac à sable les lit. */
export interface TrustFiles {
  /** Le seul certificat de la CA : `NODE_EXTRA_CA_CERTS` l'ajoute aux autorités de Node et de Bun. */
  ca: string
  /** Les autorités du système et la CA : Codex, Grok, curl et git ne lisent qu'un fichier. */
  bundle: string
}

/** Écrit les fichiers de confiance dans `dir` (lisible du bac à sable, pas inscriptible). */
export function writeTrustFiles(dir: string, ca: SealedCa): TrustFiles {
  mkdirSync(dir, { recursive: true })
  const files = { ca: join(dir, 'sealed-ca.crt'), bundle: join(dir, 'sealed-ca-bundle.crt') }
  writeFileSync(files.ca, ca.certPem, { mode: 0o644 })
  writeFileSync(files.bundle, [...rootCertificates, ca.certPem].join('\n'), { mode: 0o644 })
  return files
}

/**
 * Les variables qui font passer un client par le proxy et lui font accepter sa CA,
 * pour tout ce que la session lance : le CLI (Claude, OpenCode : Node ou Bun ; Codex,
 * Grok : un seul fichier d'autorités), et les outils de l'agent (curl, git, pip).
 * `NO_PROXY` vide : le MCP de Solera, sur la boucle locale, passe aussi par le proxy,
 * qui ne laisse que son chemin.
 */
export function clientEnv(proxyUrl: string, trust: TrustFiles): Record<string, string> {
  return {
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    https_proxy: proxyUrl,
    NO_PROXY: '',
    no_proxy: '',
    // Le SOCKS d'un proxy d'entreprise, gardé de l'hôte : injoignable, et à ne pas suivre.
    ALL_PROXY: '',
    all_proxy: '',
    NODE_EXTRA_CA_CERTS: trust.ca,
    SSL_CERT_FILE: trust.bundle,
    CURL_CA_BUNDLE: trust.bundle,
    REQUESTS_CA_BUNDLE: trust.bundle,
    GIT_SSL_CAINFO: trust.bundle,
    // `gh` refuse de partir sans jeton : celui-ci n'est qu'un mot, le proxy pose le vrai (#774).
    GH_TOKEN: 'solera-sealed-proxy',
    GH_PROMPT_DISABLED: '1',
  }
}
