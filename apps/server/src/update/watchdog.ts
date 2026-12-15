import { execFile } from 'node:child_process'
import { readFileSync, rmSync } from 'node:fs'
import { readlink, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { underUserUnit } from '../platform/systemd-unit.js'

const execFileAsync = promisify(execFile)

/**
 * Le chien de garde d'une mise à jour : lancé détaché par `UpdateExecutor` juste avant
 * le redémarrage, il survit à l'ancien serveur, sonde `/api/health` jusqu'à ce que la
 * nouvelle version y réponde, et sinon remet `current` sur la version d'avant et
 * redémarre le service.
 *
 * C'est la leçon du 2026-10-11 : une bascule sur une version qui ne démarre pas, un
 * service que systemd abandonne après cinq essais, et l'interface qui aurait permis de
 * revenir en arrière est justement celle qui ne répond plus.
 */
export interface WatchdogPlan {
  installDir: string
  /** Cible de `current` avant la bascule, relative à `installDir` (`releases/v0.29.0`). */
  previous: string
  /** Version attendue sur `/api/health` (`0.30.0`). */
  target: string
  healthUrl: string
  /** Au-delà, la nouvelle version est tenue pour morte. */
  timeoutMs: number
  intervalMs: number
}

/** Laissé par un retour arrière, lu par le serveur revenu pour le dire à l'interface. */
export interface RollbackRecord {
  target: string
  previous: string
  reason: string
  at: string
}

export interface WatchdogDeps {
  /** La version que rend `/api/health`, ou null s'il ne répond pas. */
  probe: (url: string) => Promise<string | null>
  restart: () => Promise<void>
  sleep: (ms: number) => Promise<void>
  now: () => number
}

const ROLLBACK_FILE = 'update-rollback.json'

export function rollbackFile(installDir: string): string {
  return join(installDir, ROLLBACK_FILE)
}

export async function watchUpdate(plan: WatchdogPlan, deps: WatchdogDeps): Promise<'healthy' | 'rolled_back'> {
  const deadline = deps.now() + plan.timeoutMs
  let last: string | null = null
  while (deps.now() < deadline) {
    last = await deps.probe(plan.healthUrl)
    if (last === plan.target) return 'healthy'
    await deps.sleep(plan.intervalMs)
  }

  const seconds = Math.round(plan.timeoutMs / 1000)
  const reason =
    last === null
      ? `La version ${plan.target} n'a pas répondu sur /api/health en ${seconds} s.`
      : `/api/health rend encore la version ${last} après ${seconds} s, et non ${plan.target}.`
  // Le récit d'abord : un retour arrière sans lui reviendrait sans rien dire.
  const record: RollbackRecord = { target: plan.target, previous: plan.previous, reason, at: new Date(deps.now()).toISOString() }
  await writeFile(rollbackFile(plan.installDir), JSON.stringify(record))
  await switchCurrent(plan.installDir, plan.previous)
  await deps.restart()
  return 'rolled_back'
}

/** Même bascule atomique que l'exécuteur : `rename` écrase `current` sans fenêtre sans lien. */
export async function switchCurrent(installDir: string, target: string): Promise<void> {
  const tmp = join(installDir, 'current.tmp')
  await rm(tmp, { force: true })
  await symlink(target, tmp)
  await rename(tmp, join(installDir, 'current'))
}

export async function readCurrent(installDir: string): Promise<string | null> {
  return readlink(join(installDir, 'current')).catch(() => null)
}

export function readRollback(installDir: string): RollbackRecord | null {
  try {
    return JSON.parse(readFileSync(rollbackFile(installDir), 'utf8')) as RollbackRecord
  } catch {
    return null
  }
}

export function clearRollback(installDir: string): void {
  rmSync(rollbackFile(installDir), { force: true })
}

export async function probeHealth(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(3000) })
    if (!res.ok) return null
    const body = (await res.json()) as { version?: unknown }
    return typeof body.version === 'string' ? body.version : null
  } catch {
    return null
  }
}

/**
 * Relance le service sur le lien remis en place. Sous systemd, une version qui meurt au
 * démarrage a pu épuiser `StartLimitBurst` : sans `reset-failed`, le `restart` serait
 * refusé. Sous launchd, `KeepAlive` relance déjà un process qui meurt ; `kickstart -k`
 * remplace aussi celui qui tourne sans répondre.
 */
export async function restartService(): Promise<void> {
  if (process.platform === 'darwin') {
    await execFileAsync('launchctl', ['kickstart', '-k', `gui/${process.getuid?.() ?? 0}/io.github.tipaq.solera`])
    return
  }
  await execFileAsync('systemctl', ['--user', 'reset-failed', 'solera.service']).catch(() => undefined)
  await execFileAsync('systemctl', ['--user', 'restart', 'solera.service'])
}

/**
 * La commande qui lance le chien de garde. Sous une unité systemd utilisateur, son propre
 * scope : un `systemctl restart` tue tout le groupe de contrôle du service, et le chien de
 * garde avec lui (ADR 0006, même détection que l'hôte de runner). Ailleurs, et sous
 * launchd, sa propre session suffit.
 */
export function watchdogCommand(node: string, entry: string, plan: WatchdogPlan, scoped = underUserUnit()): string[] {
  const argv = [node, entry, JSON.stringify(plan)]
  if (!scoped) return argv
  return ['systemd-run', '--user', '--scope', '--collect', '--quiet', '--description=Solera: update watchdog', '--', ...argv]
}

/** L'URL locale de la santé, vue du serveur qui écoute sur `host`. */
export function localHealthUrl(host: string, port: number): string {
  const local = host === '0.0.0.0' || host === '::' || host === '' ? '127.0.0.1' : host
  return `http://${local.includes(':') ? `[${local}]` : local}:${port}/api/health`
}
