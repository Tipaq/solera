import type { FastifyBaseLogger } from 'fastify'

/**
 * Le journal du serveur, pour les modules qui n'ont pas de logger injecté : le
 * gestionnaire de sessions, les worktrees, le journal des événements.
 *
 * C'est celui de Fastify (pino), relié par `main.ts` dès que l'application existe :
 * mêmes niveau, format et destination que le reste. Avant, ou dans un test qui ne
 * monte pas d'application, il retombe sur la sortie standard.
 */
type ServerLog = Pick<FastifyBaseLogger, 'info' | 'warn' | 'error'>

let bound: ServerLog | null = null

const write =
  (print: (...args: unknown[]) => void) =>
  (obj: unknown, msg?: string): void =>
    msg === undefined ? print(obj) : print(msg, obj)

const fallback = { info: write(console.info), warn: write(console.warn), error: write(console.error) } as ServerLog

export function bindServerLog(log: ServerLog): void {
  bound = log
}

export function serverLog(): ServerLog {
  return bound ?? fallback
}
