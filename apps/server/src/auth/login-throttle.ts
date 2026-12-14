import { HttpError } from '../http/errors.js'

export const LOGIN_WINDOW_MS = 60_000
const LOGIN_MAX_ATTEMPTS = 5
/**
 * De quoi tenir une rafale venue de milliers d'adresses sans que la table grossisse sans
 * fin : une entrée pèse une centaine d'octets, la table pleine environ 1 Mo.
 */
const LOGIN_MAX_ENTRIES = 10_000

/**
 * Limitation de débit du login, en mémoire : le daemon est un process unique.
 *
 * La clé est l'adresse du client telle que Fastify la déduit des proxys de confiance
 * (`server.trusted_proxies`) : un `X-Forwarded-For` écrit par le client lui-même n'y entre
 * pas. La table est bornée : pleine, elle balaie les fenêtres échues, puis évince les plus
 * anciennes entrées encore sous la limite. Un client bloqué ne part qu'en dernier : une
 * rafale d'adresses neuves ne doit pas lui rendre ses essais.
 */
export class LoginThrottle {
  private readonly attempts = new Map<string, { count: number; resetAt: number }>()
  private readonly maxEntries: number
  private readonly now: () => number

  constructor(options: { maxEntries?: number; now?: () => number } = {}) {
    this.maxEntries = options.maxEntries ?? LOGIN_MAX_ENTRIES
    this.now = options.now ?? Date.now
  }

  get size(): number {
    return this.attempts.size
  }

  has(ip: string): boolean {
    return this.attempts.has(ip)
  }

  check(ip: string): void {
    const now = this.now()
    const entry = this.attempts.get(ip)

    if (!entry || entry.resetAt <= now) {
      this.attempts.delete(ip)
      this.makeRoom(now)
      this.attempts.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS })
      return
    }

    entry.count += 1
    if (entry.count > LOGIN_MAX_ATTEMPTS) {
      const retryIn = Math.ceil((entry.resetAt - now) / 1000)
      throw new HttpError(
        429,
        'too_many_attempts',
        'Too many attempts. Try again in {seconds} seconds.',
        { seconds: retryIn },
      )
    }
  }

  clear(ip: string): void {
    this.attempts.delete(ip)
  }

  /** L'ordre d'insertion de la `Map` est celui des fenêtres : les premières échoient d'abord. */
  private makeRoom(now: number): void {
    if (this.attempts.size < this.maxEntries) return
    for (const [ip, entry] of this.attempts) {
      if (entry.resetAt > now) break
      this.attempts.delete(ip)
    }
    for (const [ip, entry] of this.attempts) {
      if (this.attempts.size < this.maxEntries) return
      if (entry.count <= LOGIN_MAX_ATTEMPTS) this.attempts.delete(ip)
    }
    while (this.attempts.size >= this.maxEntries) {
      const oldest = this.attempts.keys().next().value
      if (oldest === undefined) break
      this.attempts.delete(oldest)
    }
  }
}
