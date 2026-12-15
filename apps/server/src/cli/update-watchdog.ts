import { restoreBackup } from '../backup/restore.js'
import { appliedMigrations } from '../update/migrations-guard.js'
import { probeHealth, startService, stopService, watchUpdate, type WatchdogPlan } from '../update/watchdog.js'

/**
 * Le chien de garde d'une mise à jour intégrée (`update/watchdog.ts`), lancé détaché par
 * `UpdateExecutor` juste avant le redémarrage :
 *
 *   node server/cli/update-watchdog.js '<plan JSON>'
 *
 * Sa sortie va dans `tmp/update-watchdog.log` du layout de l'installeur.
 */
async function main(): Promise<number> {
  const plan = JSON.parse(process.argv[2] ?? '') as WatchdogPlan
  console.log(`${new Date().toISOString()} attente de la version ${plan.target} sur ${plan.healthUrl}`)
  const outcome = await watchUpdate(plan, {
    probe: probeHealth,
    stop: stopService,
    start: startService,
    applied: appliedMigrations,
    restore: restoreBackup,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
  })
  const said: Record<typeof outcome, string> = {
    healthy: `version ${plan.target} en marche`,
    rolled_back: `retour arrière vers ${plan.previous}, qui répond`,
    rollback_down: `retour arrière vers ${plan.previous}, qui ne répond pas non plus`,
    rollback_refused: `retour arrière refusé, la base a été migrée : voir update-rollback.json`,
  }
  console.log(`${new Date().toISOString()} ${said[outcome]}`)
  return outcome === 'healthy' ? 0 : 1
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : err)
    process.exit(2)
  },
)
