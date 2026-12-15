import { readFileSync } from 'node:fs'

/**
 * Ce process tourne-t-il sous une unité systemd utilisateur ? Alors un `systemctl
 * restart` tue tout son groupe de contrôle, et un enfant qui doit lui survivre passe par
 * `systemd-run --user --scope` (ADR 0006). Hors d'une unité (conteneur, WSL sans systemd,
 * terminal), `systemd-run --user` échouerait : un process détaché y suffit.
 */
export function underUserUnit(cgroup: string, invocationId: string | undefined): boolean {
  return invocationId !== undefined && /\/user@\d+\.service\/.+\.service/.test(cgroup)
}

/**
 * `underUserUnit` pour ce process. Pas de valeurs par défaut sur la première : un
 * `invocationId` explicitement absent y vaudrait sinon celui de l'environnement, que
 * systemd pose aussi sous un runner de CI.
 */
export function thisProcessUnderUserUnit(): boolean {
  return underUserUnit(readCgroup(), process.env.INVOCATION_ID)
}

export function readCgroup(): string {
  try {
    return readFileSync('/proc/self/cgroup', 'utf8')
  } catch {
    return ''
  }
}
