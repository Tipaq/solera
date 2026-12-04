import { execFile } from 'node:child_process'

/**
 * Le seul endroit du serveur qui lance `gh`, le CLI de GitHub.
 *
 * Jamais d'invite (un `gh` sans terminal qui demande une confirmation attendrait le
 * délai), le jeton de l'utilisateur quand il y en a un, et un échec qui dit pourquoi :
 * `gh` absent de la machine, ou la première ligne de ce que `gh` a répondu.
 */

const GH_TIMEOUT_MS = 20_000

export interface GhOptions {
  cwd?: string
  /** Le jeton de l'utilisateur ; sans lui, `gh` prend celui de sa propre connexion. */
  token?: string
  maxBuffer?: number
}

export class GhError extends Error {
  /** `gh` n'est pas installé sur la machine du serveur. */
  readonly missing: boolean

  constructor(message: string, missing = false) {
    super(message)
    this.name = 'GhError'
    this.missing = missing
  }
}

/** La sortie standard de `gh` ; lève `GhError` si la commande échoue. */
export function gh(args: string[], options: GhOptions = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'gh',
      args,
      {
        cwd: options.cwd,
        timeout: GH_TIMEOUT_MS,
        maxBuffer: options.maxBuffer ?? 32 * 1024 * 1024,
        env: { ...process.env, GH_PROMPT_DISABLED: '1', ...(options.token ? { GH_TOKEN: options.token } : {}) },
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (!err) return resolve(stdout)
        if ((err as { code?: unknown }).code === 'ENOENT') return reject(new GhError("`gh` n'est pas installé sur la machine du serveur.", true))
        reject(new GhError(stderr.trim().split('\n')[0] || err.message))
      },
    )
  })
}
