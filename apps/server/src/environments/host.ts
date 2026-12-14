import { execFile, spawn as spawnProcess } from 'node:child_process'
import { cp } from 'node:fs/promises'
import { spawn as spawnPty } from 'node-pty'
import { MACHINE_ENVIRONMENT, type ExecutionEnvironment } from '@solera/protocol'
import { resolveBinary } from '../agents/cli-binary.js'
import { launchOf } from '../agents/launch.js'
import { childProcess, ptyProcess, type Process, type PtyProcess } from './process.js'
import type { EnvironmentProvider, ExecRequest, ExecResult, PtyRequest, SpawnRequest } from './provider.js'

/**
 * L'hôte, non confiné : ce que Solera a toujours fait, rangé derrière le contrat.
 *
 * Les chemins sont ceux de l'hôte, la copie est une copie locale, et rien n'est à
 * fermer. Le seul travail propre à l'hôte est celui des lanceurs `.cmd` de Windows, que
 * `launchOf` déplie : c'est ici, et nulle part ailleurs, qu'un CLI de l'hôte se lance.
 */
export class HostEnvironment implements EnvironmentProvider {
  readonly environment: ExecutionEnvironment = MACHINE_ENVIRONMENT

  spawn(request: SpawnRequest): Process {
    const launch = launchOf(request.command)
    return childProcess(spawnProcess(launch.command, [...launch.args, ...request.args], {
      cwd: request.cwd,
      env: request.env,
      signal: request.signal,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    }))
  }

  spawnPty(request: PtyRequest): PtyProcess {
    const launch = launchOf(request.command)
    const pty = spawnPty(launch.command, [...launch.args, ...request.args], {
      name: request.name,
      cols: request.cols,
      rows: request.rows,
      cwd: request.cwd,
      env: request.env as Record<string, string> | undefined,
    })
    return ptyProcess(pty, request.signal)
  }

  exec(request: ExecRequest): Promise<ExecResult> {
    const launch = launchOf(request.command)
    return new Promise((resolve, reject) => {
      execFile(
        launch.command,
        [...launch.args, ...request.args],
        {
          cwd: request.cwd,
          env: request.env,
          signal: request.signal,
          timeout: request.timeoutMs,
          windowsHide: true,
        },
        (err, stdout, stderr) => {
          const code = err ? (err as { code?: unknown }).code : 0
          // Un code numérique est une sortie normale de la commande ; ENOENT ou un
          // signal (délai dépassé) n'en sont pas.
          if (err && typeof code !== 'number') return reject(err)
          resolve({ stdout: String(stdout), stderr: String(stderr), code: typeof code === 'number' ? code : 0 })
        },
      )
    })
  }

  resolveBinary(binary: string, managedDir: string): string | null {
    return resolveBinary(binary, managedDir)
  }

  pathInside(hostPath: string): string {
    return hostPath
  }

  pathOutside(insidePath: string): string {
    return insidePath
  }

  urlOfHost(url: string): string {
    return url
  }

  async copyIn(hostPath: string, insidePath: string): Promise<void> {
    if (hostPath !== insidePath) await cp(hostPath, insidePath, { recursive: true })
  }

  async copyOut(insidePath: string, hostPath: string): Promise<void> {
    if (hostPath !== insidePath) await cp(insidePath, hostPath, { recursive: true })
  }

  async close(): Promise<void> {}
}

/** L'hôte n'a pas d'état : une seule instance pour tout le serveur. */
export const hostEnvironment = new HostEnvironment()
