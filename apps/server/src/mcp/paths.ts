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
  /** Le fichier de l'hôte que la session désigne, résolu. Tel quel hors de `/mnt/<lecteur>`. */
  onHost(seen: string): string
  /** Un chemin de l'hôte tel que la session le voit : `C:\…` devient `/mnt/c/…`. */
  seen(onHost: string): string
}

export function sessionPaths(caller: McpCaller): SessionPaths {
  const mounted = caller.kind === 'session' && caller.grant.scope.mountedDrives
  return {
    onHost: (seen) => resolve(mounted ? (hostPathOf(seen, 'win32') ?? seen) : seen),
    // Seul un chemin à lettre de lecteur se traduit : `containerPathOf` résoudrait un
    // chemin relatif ou POSIX contre le lecteur courant.
    seen: (onHost) => (mounted && /^[A-Za-z]:(?:[\\/]|$)/.test(onHost) ? (containerPathOf(onHost, 'win32') ?? onHost) : onHost),
  }
}
