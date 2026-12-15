import { join } from 'node:path'

/**
 * Les noms que l'installeur pose et que la mise à jour intégrée retrouve. `install.sh` et
 * les modèles de `deploy/` les écrivent de leur côté, en shell et en XML :
 * `update-watchdog.test.ts` vérifie qu'ils disent la même chose.
 */

/** L'unité systemd utilisateur de `deploy/solera.service.tmpl`. */
export const SYSTEMD_UNIT = 'solera.service'

/** Le label de l'agent launchd de `deploy/solera.plist.tmpl`. */
export const LAUNCHD_LABEL = 'io.github.tipaq.solera'

/** Le dossier des versions installées, sous le dossier d'installation. */
export const RELEASES_DIR = 'releases'

/** Le dossier d'une version sous le dossier d'installation, relatif à lui : `releases/v0.30.0`. */
export function releasePath(version: string): string {
  return join(RELEASES_DIR, releaseName(version))
}

export function releaseName(version: string): string {
  return `v${version}`
}

/** Un dossier de `releases/` qui est une version installée, et non un transit (`.staging-v…`). */
export const RELEASE_NAME = /^v\d+\.\d+\.\d+$/

/** La version d'un chemin de `releasePath`, pour la comparer à ce que rend `/api/health`. */
export function versionOfRelease(path: string): string {
  return path.replace(new RegExp(`^${RELEASES_DIR}/`), '').replace(/^v/, '')
}

/**
 * Le temps laissé à une nouvelle version pour répondre sur `/api/health` après le
 * redémarrage, et à l'ancienne après un retour arrière. Au-delà, le chien de garde la
 * tient pour morte.
 */
export const WATCHDOG_TIMEOUT_MS = 120_000

/** L'écart entre deux sondes de `/api/health`. */
export const WATCHDOG_INTERVAL_MS = 2000
