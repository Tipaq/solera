import { readFileSync } from 'node:fs'

/**
 * Ce process tourne-t-il sous une unité systemd utilisateur ? Alors un `systemctl
 * restart` tue tout son groupe de contrôle, et un enfant qui doit lui survivre passe par
 * `systemd-run --user --scope` (ADR 0006). Hors d'une unité (conteneur, WSL sans systemd,
 * terminal), `systemd-run --user` échouerait : un process détaché y suffit.
 */
export function underUserUnit(cgroup = readCgroup(), invocationId = process.env.INVOCATION_ID): boolean {
  return invocationId !== undefined && /\/user@\d+\.service\/.+\.service/.test(cgroup)
}

export function readCgroup(): string {
  try {
    return readFileSync('/proc/self/cgroup', 'utf8')
  } catch {
    return ''
  }
}
