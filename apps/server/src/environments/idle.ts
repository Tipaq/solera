/**
 * Le délai sans usage après lequel le conteneur d'un projet s'arrête, faute de réglage :
 * du chart pour un pod (#741), de `config.toml` pour un dev container Docker (#744).
 */
export const DEFAULT_IDLE_MINUTES = 30

/**
 * Le délai d'inactivité des pods de projet, en minutes, lu de `SOLERA_ENVS_IDLE_MINUTES`
 * que le chart pose ; 0 l'éteint, une valeur illisible prend le défaut.
 */
export function idleMinutesOf(value: string | undefined): number {
  if (value === undefined || value.trim() === '') return DEFAULT_IDLE_MINUTES
  const minutes = Number(value)
  return Number.isFinite(minutes) && minutes >= 0 ? minutes : DEFAULT_IDLE_MINUTES
}

/**
 * Le compte de l'inactivité des conteneurs de projet, pods (#741) et dev containers
 * Docker (#744), par projet : depuis quand rien ne s'en sert, quand il s'arrêtera, et
 * quand il s'est arrêté faute d'usage. Ne sait rien de ce qu'est un usage : le moteur
 * (`PodEnvironments`, `Devcontainers`) le relève et le lui dit.
 *
 * Un conteneur vu pour la première fois (un serveur redémarré qui retrouve les siens)
 * part d'un délai entier : son dernier usage est inconnu.
 */
export class IdleStops {
  private readonly lastActive = new Map<string, number>()
  private readonly stopped = new Map<string, number>()

  constructor(
    /** 0 : jamais d'arrêt. */
    readonly delayMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  get enabled(): boolean {
    return this.delayMs > 0
  }

  /** Un usage du conteneur du projet, maintenant ou à `at` : son délai repart, et il n'est plus « arrêté ». */
  touch(projectId: string, at = this.now()): void {
    if ((this.lastActive.get(projectId) ?? -Infinity) < at) this.lastActive.set(projectId, at)
    this.stopped.delete(projectId)
  }

  /** Un relevé du conteneur du projet, qui tourne, occupé ou non. Rend vrai quand son délai est écoulé. */
  observe(projectId: string, busy: boolean): boolean {
    if (!this.enabled) return false
    const now = this.now()
    const last = this.lastActive.get(projectId)
    if (busy || last === undefined) {
      this.lastActive.set(projectId, now)
      return false
    }
    return now - last >= this.delayMs
  }

  /** Le délai du conteneur du projet est-il écoulé, sans rien relever ? Un usage arrivé depuis le relevé le repousse. */
  due(projectId: string): boolean {
    const last = this.lastActive.get(projectId)
    return this.enabled && last !== undefined && this.now() - last >= this.delayMs
  }

  /** Quand le conteneur s'arrêtera si rien ne s'en sert d'ici là ; null sans délai, ou avant son premier relevé. */
  stopsAt(projectId: string): number | null {
    const last = this.lastActive.get(projectId)
    return this.enabled && last !== undefined ? last + this.delayMs : null
  }

  /** Le conteneur du projet vient d'être arrêté faute d'usage. */
  markStopped(projectId: string): void {
    this.lastActive.delete(projectId)
    this.stopped.set(projectId, this.now())
  }

  /** Quand le conteneur du projet a été arrêté faute d'usage ; null s'il ne l'a pas été depuis son dernier usage. */
  stoppedAt(projectId: string): number | null {
    return this.stopped.get(projectId) ?? null
  }

  /** Les projets dont le conteneur n'est plus là : leur dernier usage ne compte plus. Les arrêts restent dits. */
  keepOnly(projectIds: ReadonlySet<string>): void {
    for (const projectId of this.lastActive.keys()) if (!projectIds.has(projectId)) this.lastActive.delete(projectId)
  }

  /** Arrêté ou supprimé à la main : rien à dire de son inactivité. */
  forget(projectId: string): void {
    this.lastActive.delete(projectId)
    this.stopped.delete(projectId)
  }
}

/** Une adresse de la boucle locale, en IPv4 ou IPv6 telle que `/proc/net/tcp*` l'écrit. */
function loopbackHex(hex: string): boolean {
  if (hex.length === 8) return hex.endsWith('7F')
  // `::1`, et `::ffff:127.x.y.z`, mot par mot en petit-boutiste.
  return hex === '00000000000000000000000001000000' || (hex.startsWith('0000000000000000FFFF0000') && hex.endsWith('7F'))
}

/**
 * Les connexions établies depuis l'extérieur du pod sur l'un de ses ports publiés : un
 * onglet ouvert sur l'aperçu tailnet (la HMR de Vite tient sa WebSocket), un client
 * branché sur une base. Celles de la boucle locale (le serveur de dev vers sa base) ne
 * sont pas un usage.
 */
export function externalConnections(procNet: string, ports: readonly number[]): number {
  if (ports.length === 0) return 0
  const published = new Set(ports)
  let count = 0
  for (const line of procNet.split('\n')) {
    const fields = line.trim().split(/\s+/)
    // ESTABLISHED
    if (fields.length < 4 || fields[3] !== '01') continue
    const port = Number.parseInt(fields[1]?.split(':')[1] ?? '', 16)
    const remote = fields[2]?.split(':')[0] ?? ''
    if (published.has(port) && remote && !loopbackHex(remote.toUpperCase())) count += 1
  }
  return count
}
