import { execFile, spawn } from 'node:child_process'
import { closeSync, createWriteStream, mkdirSync, openSync } from 'node:fs'
import { mkdir, readdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import type { UpdateStatus } from '@solera/protocol'
import type { FastifyBaseLogger } from 'fastify'
import { takeBackup, type BackupPaths } from '../backup/backup.js'
import { errorMessage } from '../text.js'
import { detectChannel, installDir } from './channel.js'
import { RELEASE_NAME, RELEASES_DIR, releaseName, releasePath, SYSTEMD_UNIT, versionOfRelease, WATCHDOG_INTERVAL_MS, WATCHDOG_TIMEOUT_MS } from './layout.js'
import { appliedMigrations, bundledMigrations } from './migrations-guard.js'
import { CURRENT_VERSION, compareVersions } from './version.js'
import { verifyArchive } from './checksum.js'
import type { ReleaseAsset, ReleaseChecker } from './release-checker.js'
import { clearRollback, readCurrent, readRollback, switchCurrent, watchdogCommand, type WatchdogPlan } from './watchdog.js'

const execFileAsync = promisify(execFile)

/**
 * Applique une mise à jour sur le layout de l'installeur :
 *
 *   $SOLERA_INSTALL_DIR/
 *   ├── releases/vX.Y.Z/     un arbre autonome par version (node_modules inclus)
 *   └── current -> releases/vX.Y.Z
 *
 * Rien n'est jamais modifié dans une release existante : on télécharge, on
 * vérifie la somme de contrôle, on extrait dans un dossier de transit, puis on
 * bascule le lien `current` d'un `rename` atomique. Tant que la bascule n'a pas eu lieu, un échec laisse
 * l'installation intacte. Le redémarrage est délégué à systemd, ou à launchd sur macOS.
 *
 * Après la bascule, un chien de garde détaché (`watchdog.ts`) attend que la nouvelle
 * version réponde sur `/api/health` ; sinon il remet `current` sur la version d'avant et
 * redémarre le service, qui dit alors l'échec à l'interface. Une nouvelle version qui
 * apporte des migrations les applique à son démarrage : la base est sauvegardée avant la
 * bascule, et le chien de garde la remet avant de revenir à l'ancienne version.
 */
export class UpdateExecutor {
  private status: UpdateStatus = {
    phase: 'idle',
    targetVersion: null,
    startedAt: null,
    log: [],
    error: null,
  }

  constructor(
    private readonly checker: ReleaseChecker,
    private readonly logger: FastifyBaseLogger,
    private readonly options: {
      /** Ce que le chien de garde sonde après le redémarrage (`localHealthUrl`). */
      healthUrl: () => string
      /** Où et combien garder la sauvegarde d'avant une migration : celles de `backup/backup.ts`. */
      backup: () => { paths: BackupPaths; root: string; keep: number }
      watchdog?: { timeoutMs: number; intervalMs: number }
    },
  ) {
    // Revenu d'un retour arrière : À propos le montre jusqu'à la prochaine tentative. Une
    // version qui a fini par arriver autrement (install.sh relancé) l'efface.
    const rollback = detectChannel() === 'installer' ? readRollback(installDir()) : null
    // Un retour refusé laisse justement `target` en place : il se montre quand même.
    if (rollback && !rollback.refused && compareVersions(CURRENT_VERSION, rollback.target) >= 0) {
      clearRollback(installDir())
    } else if (rollback) {
      const back = rollback.refused ? [] : [`Retour automatique à ${releaseName(versionOfRelease(rollback.previous))}.`]
      const message = [rollback.reason, ...back, ...(rollback.notes ?? [])].join(' ')
      this.status = { phase: 'failed', targetVersion: rollback.target, startedAt: rollback.at, log: [message], error: message }
    }
  }

  getStatus(): UpdateStatus {
    return this.status
  }

  isRunning(): boolean {
    return !['idle', 'failed'].includes(this.status.phase)
  }

  /**
   * Valide et démarre la mise à jour, sans l'attendre : la route répond 202 et
   * le client suit la progression en sondant getStatus().
   */
  start(targetTag: string): void {
    if (detectChannel() !== 'installer') {
      throw new UpdateError('unsupported_channel', 'This installation does not support the built-in update.')
    }
    if (this.isRunning()) {
      throw new UpdateError('update_running', 'An update is already in progress.')
    }
    const target = targetTag.replace(/^v/, '')
    if (compareVersions(target, CURRENT_VERSION) <= 0) {
      throw new UpdateError('not_newer', `Version ${target} is not newer than ${CURRENT_VERSION}.`)
    }
    const asset = this.checker.findAsset(target)
    if (!asset) {
      throw new UpdateError('asset_not_found', `No archive for this platform in release v${target}.`)
    }

    clearRollback(installDir())
    this.status = {
      phase: 'downloading',
      targetVersion: target,
      startedAt: new Date().toISOString(),
      log: [],
      error: null,
    }
    void this.run(target, asset).catch((err: unknown) => {
      const message = errorMessage(err)
      this.logger.error({ err }, 'mise à jour échouée')
      this.append(`Échec : ${message}`)
      this.status = { ...this.status, phase: 'failed', error: message }
    })
  }

  private async run(target: string, asset: ReleaseAsset): Promise<void> {
    const root = installDir()
    const tmpDir = join(root, 'tmp')
    const stagingDir = join(root, RELEASES_DIR, `.staging-${releaseName(target)}`)
    const releaseDir = join(root, releasePath(target))

    try {
      await mkdir(tmpDir, { recursive: true })
      const archive = join(tmpDir, `solera-v${target}.tar.gz`)

      this.append(`Téléchargement de la version ${target}…`)
      const res = await fetch(asset.url, { redirect: 'follow' })
      if (!res.ok || !res.body) {
        throw new Error(`téléchargement refusé (HTTP ${res.status})`)
      }
      await pipeline(Readable.fromWeb(res.body), createWriteStream(archive))
      this.append('Archive téléchargée.')
      await this.verify(archive, asset)

      this.status = { ...this.status, phase: 'extracting' }
      this.append('Extraction…')
      await rm(stagingDir, { recursive: true, force: true })
      await mkdir(stagingDir, { recursive: true })
      // L'archive a un dossier racine `solera/` : on l'aplatit dans le dossier
      // de transit, renommé en dossier de release seulement une fois complet.
      await execFileAsync('tar', ['-xzf', archive, '--strip-components=1', '-C', stagingDir])
      await this.ensureNativeModules(stagingDir)
      // Depuis le transit : une sauvegarde ratée ne laisse pas de release à moitié installée.
      const database = await backupBeforeMigrations(stagingDir, target, this.options.backup(), (line) => this.append(line))
      await rm(releaseDir, { recursive: true, force: true })
      await rename(stagingDir, releaseDir)
      await rm(archive, { force: true })
      this.append('Extraction terminée.')

      this.status = { ...this.status, phase: 'switching' }
      // Le retour arrière du chien de garde : la cible d'avant la bascule.
      const previous = await readCurrent(root)
      await switchCurrent(root, releasePath(target))
      this.append(`Version ${target} activée.`)

      for (const name of await pruneOldReleases(root, target, previous)) this.append(`Ancienne version ${name} supprimée.`)

      this.status = { ...this.status, phase: 'restarting' }
      if (previous) {
        this.startWatchdog({
          installDir: root,
          previous,
          target,
          healthUrl: this.options.healthUrl(),
          ...(this.options.watchdog ?? { timeoutMs: WATCHDOG_TIMEOUT_MS, intervalMs: WATCHDOG_INTERVAL_MS }),
          database,
        })
      } else {
        this.append('Avertissement : aucune version précédente, pas de retour arrière possible.')
      }
      this.append('Redémarrage du service…')
      this.scheduleRestart()
    } catch (err) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined)
      throw err
    }
  }

  /**
   * Compare l'archive au SHA256SUMS de sa release avant tout déballage, comme install.sh.
   * Une release antérieure aux sommes n'en publie pas : un avertissement, pas un échec,
   * pour qu'on puisse encore y monter. Un SHA256SUMS publié mais illisible, ou une somme
   * qui diffère, arrête la mise à jour et jette l'archive.
   */
  private async verify(archive: string, asset: ReleaseAsset): Promise<void> {
    if (!asset.checksumsUrl) {
      this.append('Avertissement : cette release ne publie pas de SHA256SUMS, archive non vérifiée.')
      return
    }
    try {
      const res = await fetch(asset.checksumsUrl, { redirect: 'follow' })
      if (!res.ok) throw new Error(`SHA256SUMS refusé (HTTP ${res.status})`)
      await verifyArchive(archive, asset.name, await res.text())
    } catch (err) {
      await rm(archive, { force: true }).catch(() => undefined)
      throw err
    }
    this.append('Somme de contrôle vérifiée.')
  }

  /**
   * Vérifie que le module natif de la nouvelle version se charge, et le recompile
   * sinon — avant la bascule, jamais après.
   *
   * Tous les modules natifs de l'arbre passent par N-API : leurs binaires ne sont plus
   * liés à l'ABI de Node, donc ils devraient se charger partout. Devraient — une archive
   * tronquée ou une plateforme que les prebuilds ne couvrent pas donne encore un module
   * qui refuse de se charger, et la version installée démarre, meurt, et systemd la
   * relance sans fin : l'interface qui aurait permis de revenir en arrière est justement
   * celle qui ne remonte plus. Échouer ici laisse `current` sur la version qui marche.
   */
  private async ensureNativeModules(dir: string): Promise<void> {
    const loads = () =>
      // Une requête, pas un simple require : un Node à qui manque la version de N-API du
      // module le charge, puis plante au premier appel.
      execFileAsync(process.execPath, ['-e', 'require("better-sqlite3")(":memory:").prepare("select 1").get()'], { cwd: dir })

    try {
      await loads()
      return
    } catch (err) {
      this.append(
        `Module natif illisible sous ${process.version}, recompilation… (${err instanceof Error ? err.message.split('\n')[0] : String(err)})`,
      )
    }

    try {
      // Les sources voyagent dans l'archive : la recompilation ne télécharge rien, mais
      // demande une chaîne de compilation sur la machine.
      await execFileAsync('npm', ['rebuild', 'better-sqlite3'], { cwd: dir })
      await loads()
    } catch (err) {
      throw new Error(
        `better-sqlite3 ne peut pas être recompilé pour ${process.version} : ${err instanceof Error ? err.message.split('\n')[0] : String(err)}. ` +
          `Installez de quoi compiler (${process.platform === 'darwin' ? 'xcode-select --install' : 'build-essential, python3'}). La version en place est conservée.`,
      )
    }
    this.append('Module natif recompilé.')
  }

  /**
   * Lance le chien de garde depuis la version qui tourne, qui reste sur le disque
   * (`pruneOldReleases`). Un lancement raté ne bloque pas la mise à jour : il la laisse
   * sans filet, et le dit.
   */
  private startWatchdog(plan: WatchdogPlan): void {
    const url = import.meta.url
    const entry = fileURLToPath(new URL(url.endsWith('.ts') ? '../cli/update-watchdog.ts' : './cli/update-watchdog.js', url))
    const [command, ...args] = watchdogCommand(process.execPath, entry, plan)
    const logDir = join(plan.installDir, 'tmp')
    try {
      mkdirSync(logDir, { recursive: true })
      const log = openSync(join(logDir, 'update-watchdog.log'), 'a')
      try {
        const child = spawn(command!, args, { detached: true, stdio: ['ignore', log, log], env: process.env })
        child.once('spawn', () => this.append('Chien de garde lancé : retour arrière si la nouvelle version ne répond pas.'))
        child.once('error', (err) =>
          this.append(`Avertissement : chien de garde non lancé (${err.message}), pas de retour arrière automatique.`),
        )
        child.unref()
      } finally {
        closeSync(log)
      }
    } catch (err) {
      this.append(`Avertissement : chien de garde non lancé (${errorMessage(err)}), pas de retour arrière automatique.`)
    }
  }

  /**
   * `systemctl --user restart` tue ce process en plein appel : le fils doit
   * être détaché pour survivre. Si systemctl n'est pas joignable (pas de bus
   * utilisateur), on sort en erreur pour que `Restart=` de l'unité relance le
   * process, qui suivra alors le lien `current` déjà basculé.
   *
   * Sous launchd, l'agent est `KeepAlive` : il relance le process quelle que soit
   * sa sortie. Un SIGTERM à soi-même passe par l'arrêt propre de main.ts, sans
   * avoir à connaître le label de l'agent.
   */
  private scheduleRestart(): void {
    setTimeout(() => {
      if (process.platform === 'darwin') {
        process.kill(process.pid, 'SIGTERM')
        return
      }
      try {
        const child = spawn('systemctl', ['--user', 'restart', SYSTEMD_UNIT], {
          detached: true,
          stdio: 'ignore',
        })
        child.on('error', () => process.exit(1))
        child.unref()
      } catch {
        process.exit(1)
      }
    }, 500)
  }

  private append(line: string): void {
    this.logger.info({ update: true }, line)
    this.status = { ...this.status, log: [...this.status.log, line] }
  }
}

export class UpdateError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

/**
 * Garde la version courante et les deux précédentes, supprime le reste et rend leurs noms.
 * Jamais `target`, ni celle d'avant la bascule (`previous`, relative au dossier
 * d'installation) : c'est le retour arrière du chien de garde.
 */
export async function pruneOldReleases(root: string, target: string, previous: string | null): Promise<string[]> {
  const entries = await readdir(join(root, RELEASES_DIR))
  const versions = entries.filter((name) => RELEASE_NAME.test(name)).sort((a, b) => compareVersions(b, a))
  const removed: string[] = []
  for (const name of versions.slice(3)) {
    if (name === releaseName(target) || previous === join(RELEASES_DIR, name)) continue
    await rm(join(root, RELEASES_DIR, name), { recursive: true, force: true })
    removed.push(name)
  }
  return removed
}

/**
 * Sauvegarde la base avant la bascule si la nouvelle version apporte des migrations :
 * elle les appliquera à son démarrage, et le retour arrière du chien de garde aura
 * besoin de la base d'avant. Un journal illisible compte comme des migrations. Une
 * sauvegarde ratée arrête la mise à jour, `current` encore sur la version qui marche.
 *
 * Ce que l'ancienne version écrit entre la sauvegarde et son arrêt n'y est pas : la
 * restauration le garde à côté, sans le remettre.
 */
export async function backupBeforeMigrations(
  releaseDir: string,
  target: string,
  { paths, root, keep }: { paths: BackupPaths; root: string; keep: number },
  say: (line: string) => void,
): Promise<WatchdogPlan['database']> {
  const applied = appliedMigrations(paths.database)
  const bundled = bundledMigrations(releaseDir)
  if (bundled !== null && bundled <= applied) return { paths, applied, backup: null }

  say(
    bundled === null
      ? `Sauvegarde de la base : les migrations de la version ${target} ne se lisent pas, elle peut en apporter…`
      : `Sauvegarde de la base : la version ${target} apporte ${bundled - applied} migration(s)…`,
  )
  try {
    const { dir } = await takeBackup(paths, root, { keep })
    say(`Base sauvegardée dans ${dir}.`)
    return { paths, applied, backup: dir }
  } catch (err) {
    throw new Error(`sauvegarde de la base impossible avant la migration (${errorMessage(err)}). La version en place est conservée.`)
  }
}
