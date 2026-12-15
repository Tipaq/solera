import { execFile } from 'node:child_process'
import { readFileSync, rmSync } from 'node:fs'
import { readlink, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { BackupPaths } from '../backup/backup.js'
import { thisProcessUnderUserUnit } from '../platform/systemd-unit.js'
import { errorMessage } from '../text.js'
import { LAUNCHD_LABEL, SYSTEMD_UNIT, versionOfRelease } from './layout.js'

const execFileAsync = promisify(execFile)

/**
 * Le chien de garde d'une mise à jour : lancé détaché par `UpdateExecutor` juste avant
 * le redémarrage, il survit à l'ancien serveur, sonde `/api/health` jusqu'à ce que la
 * nouvelle version y réponde, et sinon remet `current` sur la version d'avant et
 * redémarre le service. Si la nouvelle version a déjà migré la base, il la remet d'abord
 * à la sauvegarde prise avant la bascule, ou renonce à revenir en arrière s'il n'y en a
 * pas. Il attend enfin que l'ancienne version réponde, et dit si elle ne revient pas.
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
  /** Au-delà, la nouvelle version est tenue pour morte ; et l'ancienne, après un retour arrière. */
  timeoutMs: number
  intervalMs: number
  database: {
    paths: BackupPaths
    /** Les migrations appliquées avant la bascule (`appliedMigrations`). */
    applied: number
    /** La sauvegarde prise avant la bascule ; null si la nouvelle version n'apportait pas de migration. */
    backup: string | null
  }
}

/** Laissé par un retour arrière, lu par le serveur revenu pour le dire à l'interface. */
export interface RollbackRecord {
  target: string
  previous: string
  /** Pourquoi la nouvelle version a été tenue pour morte. */
  reason: string
  /** Ce que le retour arrière a fait de la base, et ce qu'il en est sorti. */
  notes?: string[]
  /** Le retour arrière n'a pas eu lieu : `target` est restée en place. */
  refused?: boolean
  at: string
}

export interface WatchdogDeps {
  /** La version que rend `/api/health`, ou null s'il ne répond pas. */
  probe: (url: string) => Promise<string | null>
  stop: () => Promise<void>
  start: () => Promise<void>
  applied: (databaseFile: string) => number
  restore: (paths: BackupPaths, backupDir: string) => Promise<unknown>
  sleep: (ms: number) => Promise<void>
  now: () => number
}

/**
 * `rolled_back` : l'ancienne version répond de nouveau. `rollback_down` : revenue sur le
 * disque, elle ne répond pas non plus. `rollback_refused` : la base a été migrée et ne peut
 * pas être remise, la nouvelle version reste en place.
 */
export type WatchdogOutcome = 'healthy' | 'rolled_back' | 'rollback_down' | 'rollback_refused'

const ROLLBACK_FILE = 'update-rollback.json'

export function rollbackFile(installDir: string): string {
  return join(installDir, ROLLBACK_FILE)
}

export async function watchUpdate(plan: WatchdogPlan, deps: WatchdogDeps): Promise<WatchdogOutcome> {
  const last = await waitForVersion(plan, plan.target, deps)
  if (last === plan.target) return 'healthy'

  const seconds = Math.round(plan.timeoutMs / 1000)
  const reason =
    last === null
      ? `La version ${plan.target} n'a pas répondu sur /api/health en ${seconds} s.`
      : `/api/health rend encore la version ${last} après ${seconds} s, et non ${plan.target}.`
  const notes: string[] = []
  const record: RollbackRecord = { target: plan.target, previous: plan.previous, reason, notes, at: new Date(deps.now()).toISOString() }
  const save = () => writeFile(rollbackFile(plan.installDir), JSON.stringify(record))
  const refuse = async (why: string): Promise<'rollback_refused'> => {
    record.refused = true
    notes.push(`${why} : retour arrière refusé, la version ${plan.target} reste en place.`)
    await save()
    return 'rollback_refused'
  }

  // L'ancienne version ne sait pas lire une base migrée plus loin qu'elle : sans la
  // sauvegarde d'avant la bascule, mieux vaut laisser la nouvelle en place, sans l'arrêter.
  const { paths, applied, backup } = plan.database
  const migratedSince = () => deps.applied(paths.database) > applied
  if (!backup && migratedSince()) {
    return refuse(`La version ${plan.target} a migré la base et aucune sauvegarde n'a été prise avant`)
  }

  // Le récit d'abord : un retour arrière sans lui reviendrait sans rien dire.
  await save()
  let stopped = true
  try {
    await deps.stop()
  } catch (err) {
    stopped = false
    notes.push(`Le service n'a pas pu être arrêté (${errorMessage(err)}).`)
  }
  // Recompté service arrêté : la nouvelle version a pu migrer depuis le premier compte.
  if (migratedSince()) {
    if (!backup || !stopped) {
      const refused = await refuse(
        backup
          ? `La version ${plan.target} a migré la base, qu'on ne peut pas restaurer sous un service qui tourne`
          : `La version ${plan.target} a migré la base et aucune sauvegarde n'a été prise avant`,
      )
      if (stopped) await startQuietly(deps, notes)
      await save()
      return refused
    }
    try {
      await deps.restore(paths, backup)
    } catch (err) {
      const refused = await refuse(
        `La version ${plan.target} a migré la base, et la sauvegarde d'avant la mise à jour n'a pas pu être restaurée (${errorMessage(err)})`,
      )
      await startQuietly(deps, notes)
      await save()
      return refused
    }
    notes.push(`La base est revenue à la sauvegarde d'avant la mise à jour (${backup}) ; celle que la version ${plan.target} avait migrée est gardée à côté.`)
    await save()
  }
  await switchCurrent(plan.installDir, plan.previous)
  // Même sans `start`, `Restart=` ou `KeepAlive` relance le process mort sur le lien remis.
  await startQuietly(deps, notes)
  await save()

  const previous = versionOfRelease(plan.previous)
  if ((await waitForVersion(plan, previous, deps)) !== previous) {
    notes.push(`La version ${previous} ne répond pas non plus après ${seconds} s : relancez le service à la main.`)
    await save()
    return 'rollback_down'
  }
  return 'rolled_back'
}

async function startQuietly(deps: WatchdogDeps, notes: string[]): Promise<void> {
  try {
    await deps.start()
  } catch (err) {
    notes.push(`Le service n'a pas pu être relancé (${errorMessage(err)}).`)
  }
}

/** Sonde la santé jusqu'à `version` ou au délai, et rend la dernière version vue. */
async function waitForVersion(plan: WatchdogPlan, version: string, deps: WatchdogDeps): Promise<string | null> {
  const deadline = deps.now() + plan.timeoutMs
  let last: string | null = null
  while (deps.now() < deadline) {
    last = await deps.probe(plan.healthUrl)
    if (last === version) return last
    await deps.sleep(plan.intervalMs)
  }
  return last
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

/**
 * Efface la trace d'un retour arrière. Jamais d'erreur : appelé au démarrage du serveur,
 * un fichier qu'on n'a pas le droit d'effacer ne doit pas l'empêcher de monter.
 */
export function clearRollback(installDir: string): void {
  try {
    rmSync(rollbackFile(installDir), { force: true })
  } catch {
    // La trace reste : À propos la montrera encore, rien de plus.
  }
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
 * Arrête le service, pour que la base puisse être remise sous lui. Sous systemd, le chien
 * de garde vit dans son propre scope et survit à l'arrêt. Sous launchd, `KeepAlive`
 * relancerait aussitôt un process tué : seul `bootout` le retire.
 */
export async function stopService(): Promise<void> {
  if (process.platform === 'darwin') {
    await execFileAsync('launchctl', ['bootout', `gui/${process.getuid?.() ?? 0}/${LAUNCHD_LABEL}`]).catch(() => undefined)
    return
  }
  await execFileAsync('systemctl', ['--user', 'stop', SYSTEMD_UNIT])
}

/**
 * Relance le service sur le lien remis en place. Sous systemd, une version qui meurt au
 * démarrage a pu épuiser `StartLimitBurst` : sans `reset-failed`, la relance serait
 * refusée. `restart` et non `start` : quand l'arrêt a échoué, le service tourne encore sur
 * la nouvelle version, et `start` n'y ferait rien. Sous launchd, `bootout` peut rendre la main avant la fin du process, et un
 * `bootstrap` trop tôt échoue : on réessaie un moment, comme `install.sh`.
 */
export async function startService(sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))): Promise<void> {
  if (process.platform === 'darwin') {
    const plist = join(homedir(), 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`)
    const domain = `gui/${process.getuid?.() ?? 0}`
    for (let attempt = 1; ; attempt++) {
      try {
        await execFileAsync('launchctl', ['bootstrap', domain, plist])
        return
      } catch (err) {
        if (attempt >= 20) throw err
        await sleep(1000)
      }
    }
  }
  await execFileAsync('systemctl', ['--user', 'reset-failed', SYSTEMD_UNIT]).catch(() => undefined)
  await execFileAsync('systemctl', ['--user', 'restart', SYSTEMD_UNIT])
}

/**
 * La commande qui lance le chien de garde. Sous une unité systemd utilisateur, son propre
 * scope : un `systemctl restart` tue tout le groupe de contrôle du service, et le chien de
 * garde avec lui (ADR 0006, même détection que l'hôte de runner). Ailleurs, et sous
 * launchd, sa propre session suffit.
 */
export function watchdogCommand(node: string, entry: string, plan: WatchdogPlan, scoped = thisProcessUnderUserUnit()): string[] {
  const argv = [node, entry, JSON.stringify(plan)]
  if (!scoped) return argv
  return ['systemd-run', '--user', '--scope', '--collect', '--quiet', '--description=Solera: update watchdog', '--', ...argv]
}

/** L'URL locale de la santé, vue du serveur qui écoute sur `host`. */
export function localHealthUrl(host: string, port: number): string {
  const local = host === '0.0.0.0' || host === '::' || host === '' ? '127.0.0.1' : host
  return `http://${local.includes(':') ? `[${local}]` : local}:${port}/api/health`
}
