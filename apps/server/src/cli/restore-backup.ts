import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { listBackups } from '../backup/backup.js'
import { restoreBackup } from '../backup/restore.js'
import { backupRoot, loadConfig } from '../config.js'
import { soleraAnswers } from '../relocate/server-running.js'

/**
 * Restaure une sauvegarde de `backup/backup.ts`, voir `docs/backup.md`.
 *
 *   node server/cli/restore-backup.js DOSSIER
 *   node server/cli/restore-backup.js --latest [--dir DOSSIER_DES_SAUVEGARDES]
 *
 * Service arrêté : le serveur tient la base ouverte et réécrirait derrière nous.
 */
async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      latest: { type: 'boolean', default: false },
      dir: { type: 'string' },
      force: { type: 'boolean', default: false },
    },
  })
  const config = loadConfig()

  let target = positionals[0]
  if (!target && values.latest) {
    const root = values.dir ?? backupRoot(config)
    const newest = (await listBackups(root)).at(-1)
    if (!newest) throw new Error(`Aucune sauvegarde dans ${root}.`)
    target = join(root, newest)
  }
  if (!target) throw new Error('Donne le dossier de la sauvegarde, ou --latest.')

  if (!values.force && (await soleraAnswers(config.server.host, config.server.port))) {
    throw new Error(
      `Solera répond sur ${config.server.host}:${config.server.port} : arrête le service d'abord (--force pour passer outre).`,
    )
  }

  const { manifest, setAside } = await restoreBackup(config.paths, target)
  console.log(`Restauré : ${target}`)
  console.log(`  prise le ${manifest.createdAt} par Solera ${manifest.soleraVersion}`)
  for (const item of manifest.contents) console.log(`  ✓ ${item}`)
  if (setAside.length > 0) console.log('\nCe qui était en place, gardé à côté :')
  for (const path of setAside) console.log(`  ${path}`)
  console.log('\nRelance le service : les migrations éventuelles passent au démarrage.')
  return 0
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : err)
    process.exit(2)
  },
)
