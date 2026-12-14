import { parseArgs } from 'node:util'
import { listBackups, takeBackup } from '../backup/backup.js'
import { backupRoot, loadConfig } from '../config.js'

/**
 * Prend une sauvegarde tout de suite, la même que la tâche planifiée : `backup/backup.ts`.
 *
 *   node server/cli/backup.js [--dir DOSSIER] [--keep N]
 *   node server/cli/backup.js --list
 *
 * Serveur en marche ou non : la base n'est que lue.
 */
async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      dir: { type: 'string' },
      keep: { type: 'string' },
      list: { type: 'boolean', default: false },
    },
  })
  const config = loadConfig()
  const root = values.dir ?? backupRoot(config)

  if (values.list) {
    const all = await listBackups(root)
    if (all.length === 0) console.log(`Aucune sauvegarde dans ${root}.`)
    for (const name of all) console.log(name)
    return 0
  }

  const keep = values.keep === undefined ? config.backup.keep : Number(values.keep)
  if (!Number.isInteger(keep) || keep < 1) throw new Error(`--keep attend un entier positif, reçu « ${values.keep} »`)

  const done = await takeBackup(config.paths, root, { keep })
  console.log(`Sauvegarde prise : ${done.dir} (${(done.bytes / 1024 / 1024).toFixed(1)} Mo)`)
  for (const name of done.pruned) console.log(`  effacée, au-delà des ${keep} plus récentes : ${name}`)
  return 0
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : err)
    process.exit(2)
  },
)
