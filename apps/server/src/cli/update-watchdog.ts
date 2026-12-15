import { probeHealth, restartService, watchUpdate, type WatchdogPlan } from '../update/watchdog.js'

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
    restart: restartService,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
  })
  console.log(
    outcome === 'healthy'
      ? `${new Date().toISOString()} version ${plan.target} en marche`
      : `${new Date().toISOString()} retour arrière vers ${plan.previous}`,
  )
  return outcome === 'healthy' ? 0 : 1
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : err)
    process.exit(2)
  },
)
