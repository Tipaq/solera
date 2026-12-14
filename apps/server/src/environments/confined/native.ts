import type { Backend, Unavailable } from './backend.js'
import { bwrapBackend, probeBwrap } from './bwrap.js'
import { probeSeatbelt, seatbeltBackend } from './seatbelt.js'

export type NativeConfinement = { backend: Backend } | { unavailable: Unavailable }

/** La plateforme a-t-elle un confinement natif, réussi ou non : Windows n'en a pas (#145). */
export function hasNativeConfinement(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'linux' || platform === 'darwin'
}

/** Combien de temps un refus tient avant qu'on réessaie (#400). */
export const REFUSAL_TTL_MS = 10_000

/**
 * Une sonde du confinement natif, qui retient sa réponse.
 *
 * Un succès est retenu pour de bon. Un refus l'est un court moment : après lui,
 * l'utilisateur installe bwrap ou pose le profil AppArmor, et un essai quelques secondes
 * plus tard doit le voir sans redémarrer Solera ; mais une rafale de demandes (une
 * page de réglages, un pilotage qui lance ses cartes) ne relance pas un essai chacune.
 * Des appels simultanés partagent le même essai. Une sonde qui rejette compte comme
 * un refus `confinement_failed`, gardé de même (#709).
 */
export function createNativeConfinement({
  platform = process.platform,
  probe = () => (platform === 'darwin' ? probeSeatbelt() : probeBwrap()),
  backend = platform === 'darwin' ? seatbeltBackend : bwrapBackend,
  now = Date.now,
  refusalTtlMs = REFUSAL_TTL_MS,
}: {
  platform?: NodeJS.Platform
  probe?: () => Promise<Unavailable | null>
  backend?: Backend
  now?: () => number
  refusalTtlMs?: number
} = {}): () => Promise<NativeConfinement> {
  let usable: Backend | null = null
  let refused: { unavailable: Unavailable; until: number } | null = null
  let pending: Promise<NativeConfinement> | null = null
  return async () => {
    if (usable) return { backend: usable }
    if (!hasNativeConfinement(platform)) return { unavailable: { code: 'confinement_platform' } }
    if (refused && now() < refused.until) return { unavailable: refused.unavailable }
    pending ??= probe()
      .catch((err: unknown): Unavailable => ({
        code: 'confinement_failed',
        detail: err instanceof Error ? err.message : String(err),
      }))
      .then((unavailable): NativeConfinement => {
        if (unavailable) {
          refused = { unavailable, until: now() + refusalTtlMs }
          return { unavailable }
        }
        refused = null
        usable = backend
        return { backend }
      })
      .finally(() => {
        pending = null
      })
    return pending
  }
}

/** Le confinement natif de cette machine, ou pourquoi il ne peut pas démarrer. */
export const nativeConfinement = createNativeConfinement()
