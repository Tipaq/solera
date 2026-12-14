import { spawn } from 'node:child_process'

export interface ProbeResult {
  /** Le code de sortie ; `null` quand l'essai n'a pas démarré ou a été tué. */
  status: number | null
  stderr: string
  /** Pourquoi l'essai n'a pas abouti à un code de sortie : commande absente, délai dépassé. */
  error?: NodeJS.ErrnoException
}

/**
 * Lance un essai de confinement sans bloquer la boucle d'événements : il peut durer
 * jusqu'à `timeout`, et le serveur doit continuer de répondre pendant ce temps (#400).
 * Le délai tient même si un petit-enfant garde stderr ouvert : on n'attend pas sa
 * fermeture une fois l'essai tué (#709).
 */
export function runProbe(command: string, args: string[], timeout = 30_000): Promise<ProbeResult> {
  return new Promise((resolve) => {
    let settled = false
    const settle = (result: ProbeResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    let stderr = ''
    let error: NodeJS.ErrnoException | undefined
    const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'] })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
    })
    const timer = setTimeout(() => {
      error = Object.assign(new Error(`${command} timed out after ${String(timeout / 1000)}s`), { code: 'ETIMEDOUT' })
      child.kill('SIGKILL')
      child.stderr.destroy()
      settle({ status: null, stderr, error })
    }, timeout)
    child.on('error', (err) => {
      error = err
    })
    child.on('close', (status) => {
      settle({ status: error ? null : status, stderr, error })
    })
  })
}
