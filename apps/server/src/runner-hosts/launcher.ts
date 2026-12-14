import { RUNNER_CONNECT_PATH } from '@solera/protocol'
import { spawn } from 'node:child_process'
import { closeSync, mkdirSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Ce que l'hôte lit sur stdin au démarrage, voir `runner-host/main.ts`. */
export interface RunnerHostBoot {
  url: string
  token: string
  /** Où l'hôte garde son spool. */
  spoolDir: string
  orphanMs: number
}

/**
 * Lance un hôte de runner et rend son pid s'il tourne sur cette machine ; un test en
 * passe un qui tourne dans le process.
 */
export type RunnerHostLauncher = (key: string, boot: RunnerHostBoot) => number | undefined

/**
 * Le point d'entrée de l'hôte : à côté de ce fichier en développement, dans
 * `dist/runner-host/` une fois construit, où le code de ce module a rejoint `dist/`.
 */
export function runnerHostEntry(): string {
  const url = import.meta.url
  return fileURLToPath(new URL(url.endsWith('.ts') ? '../runner-host/main.ts' : './runner-host/main.js', url))
}

/**
 * Lance l'hôte sur la machine du serveur, **détaché** : son propre groupe de process,
 * sa sortie dans un fichier, rien qui le relie au serveur. Il survit ainsi à la fin du
 * serveur (ADR 0006) ; sous systemd, l'unité doit le laisser vivre (`KillMode=process`).
 *
 * Le jeton passe par stdin, jamais par l'argv ni l'environnement, que les autres
 * process du même compte lisent.
 */
export function detachedLauncher(logDir: string): RunnerHostLauncher {
  return (key, boot) => {
    mkdirSync(logDir, { recursive: true })
    const log = openSync(join(logDir, `${key}.log`), 'a')
    try {
      // En développement, le serveur tourne sous tsx : ses options de chargement
      // servent aussi à l'hôte. Construit, elles sont vides.
      const child = spawn(process.execPath, [...process.execArgv.filter((arg) => !arg.startsWith('--inspect')), runnerHostEntry()], {
        detached: true,
        stdio: ['pipe', log, log],
        env: process.env,
      })
      child.stdin?.end(JSON.stringify(boot))
      child.unref()
      return child.pid
    } finally {
      closeSync(log)
    }
  }
}

/** L'adresse WebSocket de connexion des hôtes, à partir de celle que les agents joignent. */
export function runnerConnectUrl(agentUrl: string): string {
  return `${agentUrl.replace(/^http/, 'ws')}${RUNNER_CONNECT_PATH}`
}
