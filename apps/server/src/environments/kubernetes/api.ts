import { existsSync, readFileSync } from 'node:fs'
import { Agent, fetch, WebSocket } from 'undici'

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

/** Les flux d'un `exec` : 0 l'entrée, 1 la sortie, 2 les erreurs, 3 le statut de fin, 4 la taille du terminal. */
const STDIN = 0
const STDOUT = 1
const STDERR = 2
const STATUS = 3
const RESIZE = 4
/** v5 seulement : fermer un flux, l'entrée pour qu'un `cat` voie sa fin. */
const CLOSE = 255

export interface ExecOptions {
  namespace: string
  pod: string
  container: string
  command: string[]
  tty: boolean
}

/**
 * Un processus lancé par l'API `exec` dans un conteneur, au fil de son WebSocket. Ses
 * sorties arrivent par `onStdout` et `onStderr`, sa fin par `onExit` : le code rendu
 * par le statut, ou null quand la connexion tombe sans lui (l'erreur dit alors pourquoi).
 */
export interface ExecStream {
  onStdout(listener: (data: Buffer) => void): void
  onStderr(listener: (data: Buffer) => void): void
  onExit(listener: (code: number | null, error: Error | null) => void): void
  write(data: Buffer | string): void
  /** Ferme l'entrée du processus ; sans effet sur une API d'avant v5. */
  end(): void
  resize(cols: number, rows: number): void
  /** Coupe la connexion. Le processus ne meurt pas pour autant : c'est le travail de l'appelant. */
  close(): void
}

/**
 * Le peu de l'API Kubernetes dont le fournisseur « pod » a besoin, sur undici que le
 * serveur a déjà : quelques requêtes REST et le WebSocket d'`exec`. Pas de client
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

  /**
   * Lance une commande dans un conteneur. Les sous-protocoles v5 puis v4 : v5 sait
   * fermer l'entrée, ce dont un `cat >fichier` a besoin pour finir.
   */
  exec(options: ExecOptions): ExecStream {
    const query = new URLSearchParams({ container: options.container, stdin: 'true', stdout: 'true' })
    query.set('stderr', String(!options.tty))
    query.set('tty', String(options.tty))
    for (const word of options.command) query.append('command', word)
    const url = `${this.server.replace(/^http/, 'ws')}/api/v1/namespaces/${options.namespace}/pods/${options.pod}/exec?${query}`
    const socket = new WebSocket(url, {
      protocols: ['v5.channel.k8s.io', 'v4.channel.k8s.io'],
      headers: { authorization: `Bearer ${this.token()}` },
      dispatcher: this.dispatcher,
    })
    socket.binaryType = 'arraybuffer'
    return new SocketExec(socket)
  }
}

/** Un `exec` sur son WebSocket : ce qui part avant l'ouverture attend qu'elle ait lieu. */
class SocketExec implements ExecStream {
  private readonly stdout: ((data: Buffer) => void)[] = []
  private readonly stderr: ((data: Buffer) => void)[] = []
  private readonly exits: ((code: number | null, error: Error | null) => void)[] = []
  private readonly queue: Buffer[] = []
  private status: { code: number | null; error: Error | null } | null = null
  private finished: { code: number | null; error: Error | null } | null = null

  constructor(private readonly socket: WebSocket) {
    socket.addEventListener('open', () => {
      for (const frame of this.queue.splice(0)) socket.send(frame)
    })
    socket.addEventListener('message', (event) => {
      const frame = Buffer.from(event.data as ArrayBuffer)
      if (frame.length === 0) return
      const data = frame.subarray(1)
      if (frame[0] === STDOUT && data.length > 0) for (const listener of this.stdout) listener(data)
      else if (frame[0] === STDERR && data.length > 0) for (const listener of this.stderr) listener(data)
      else if (frame[0] === STATUS && data.length > 0) this.status = execStatus(data.toString('utf8'))
    })
    socket.addEventListener('error', (event) => {
      const error = (event as { error?: unknown }).error
      this.finish(null, error instanceof Error ? error : new Error('The Kubernetes exec connection failed.'))
    })
    socket.addEventListener('close', (event) => {
      if (this.status) return this.finish(this.status.code, this.status.error)
      this.finish(null, new Error(`The Kubernetes exec connection closed without an exit status (${event.code}${event.reason ? `: ${event.reason}` : ''}).`))
    })
  }

  onStdout(listener: (data: Buffer) => void): void {
    this.stdout.push(listener)
  }

  onStderr(listener: (data: Buffer) => void): void {
    this.stderr.push(listener)
  }

  onExit(listener: (code: number | null, error: Error | null) => void): void {
    if (this.finished) listener(this.finished.code, this.finished.error)
    else this.exits.push(listener)
  }

  write(data: Buffer | string): void {
    const payload = typeof data === 'string' ? Buffer.from(data, 'utf8') : data
    this.send(Buffer.concat([Buffer.from([STDIN]), payload]))
  }

  end(): void {
    if (this.socket.protocol === 'v4.channel.k8s.io') return
    this.send(Buffer.from([CLOSE, STDIN]))
  }

  resize(cols: number, rows: number): void {
    this.send(Buffer.concat([Buffer.from([RESIZE]), Buffer.from(JSON.stringify({ Width: cols, Height: rows }))]))
  }

  close(): void {
    if (this.socket.readyState === WebSocket.CONNECTING || this.socket.readyState === WebSocket.OPEN) this.socket.close()
  }

  private send(frame: Buffer): void {
    if (this.finished) return
    if (this.socket.readyState === WebSocket.OPEN) this.socket.send(frame)
    else if (this.socket.readyState === WebSocket.CONNECTING) this.queue.push(frame)
  }

  private finish(code: number | null, error: Error | null): void {
    if (this.finished) return
    this.finished = { code, error }
    for (const listener of this.exits.splice(0)) listener(code, error)
  }
}

/**
 * Le statut de fin d'un `exec` (flux 3) : `Success`, ou `Failure` avec le code de
 * sortie dans ses causes. Un échec sans code n'est pas une sortie de la commande : elle
 * n'a pas pu tourner (exécutable introuvable, conteneur arrêté).
 */
export function execStatus(json: string): { code: number | null; error: Error | null } {
  let status: { status?: string; reason?: string; message?: string; details?: { causes?: { reason?: string; message?: string }[] } }
  try {
    status = JSON.parse(json) as typeof status
  } catch {
    return { code: null, error: new Error(json.trim()) }
  }
  if (status.status === 'Success') return { code: 0, error: null }
  const exit = status.details?.causes?.find((cause) => cause.reason === 'ExitCode')?.message
  if (status.reason === 'NonZeroExitCode' && exit !== undefined && Number.isInteger(Number(exit))) {
    return { code: Number(exit), error: null }
  }
  return { code: null, error: new Error(status.message ?? 'The command could not run in the pod.') }
}
