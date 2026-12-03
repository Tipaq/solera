import { resolve } from 'node:path'
import { containerPathOf, hostPathOf } from '../environments/devcontainer/paths.js'
import type { McpCaller } from './tools.js'

/**
 * Les chemins qu'un outil échange avec la session (#153).
 *
 * Le serveur lit sur l'hôte. Une session dans un conteneur sous Windows natif voit les
 * lecteurs sous `/mnt/<lecteur>` (`McpSessionScope.mountedDrives`) : un chemin qu'elle
 * donne se lit à l'hôte, et un chemin qu'on lui rend se dit comme elle le voit. Sans le
 * drapeau, rien ne se traduit.
 */
export interface SessionPaths {
  /**
   * Le fichier de l'hôte que la session désigne : `/mnt/c/…` devient `C:\…`, déjà absolu
   * sur l'hôte Windows ; tout autre chemin est résolu.
   */
  onHost(seen: string): string
  /** Un chemin de l'hôte tel que la session le voit : `C:\…` devient `/mnt/c/…`. */
  seen(onHost: string): string
}

export function sessionPaths(caller: McpCaller): SessionPaths {
  const mounted = caller.kind === 'session' && caller.grant.scope.mountedDrives
  return {
    // Résoudre `C:\…` hors de Windows le collerait au dossier courant : le journal, qui
    // garde les chemins de l'hôte, ne le reconnaîtrait plus.
    onHost: (seen) => (mounted ? hostPathOf(seen, 'win32') : null) ?? resolve(seen),
    // Seul un chemin à lettre de lecteur se traduit : `containerPathOf` résoudrait un
    // chemin relatif ou POSIX contre le lecteur courant.
    seen: (onHost) => (mounted && /^[A-Za-z]:(?:[\\/]|$)/.test(onHost) ? (containerPathOf(onHost, 'win32') ?? onHost) : onHost),
  }
}
