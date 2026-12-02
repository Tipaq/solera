import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { openDatabase } from '@solera/db'
import { loadConfig } from '../config.js'
import { migrationsFolder, runPendingMigrations } from '../migrations.js'
import { importInstance } from '../relocate/import-instance.js'
import { soleraAnswers } from '../relocate/server-running.js'

/**
 * Importe une autre instance dans celle-ci, voir `relocate/import-instance.ts`.
 *
 *   node server/cli/import-instance.js --from-home /copie/du/home [--from-data DIR] [--dry-run]
 *
 * `--from-home` est une copie du HOME de la source : sa base est dans
 * `.local/share/solera` (ou `--from-data`), ses transcripts Claude dans `.claude`. La
 * copie, puis la base de cette instance après sa sauvegarde, sont mises au schéma de
 * cette version avant l'import ; à blanc, rien n'est migré et les deux schémas doivent
 * déjà concorder. Service arrêté.
 */
async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      'from-home': { type: 'string' },
      'from-data': { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      force: { type: 'boolean', default: false },
    },
  })
  const fromHome = values['from-home']
  if (!fromHome) throw new Error('--from-home DIR est nécessaire : une copie du HOME de l’instance à importer.')
  const fromData = values['from-data'] ?? join(fromHome, '.local/share/solera')
  if (!existsSync(join(fromData, 'solera.db'))) throw new Error(`Pas de solera.db dans ${fromData}`)

  const config = loadConfig()
  if (resolve(fromData) === resolve(config.paths.data)) throw new Error('La source est le répertoire de données de cette instance.')
  if (!values.force && (await soleraAnswers(config.server.host, config.server.port))) {
    throw new Error(
      `Solera répond sur ${config.server.host}:${config.server.port} : arrête le service d'abord (--force pour passer outre).`,
    )
  }
  const dryRun = values['dry-run']

  const source = openDatabase(join(fromData, 'solera.db'))
  const target = openDatabase(config.paths.database)
  try {
    if (!dryRun) {
      runPendingMigrations(source.db, migrationsFolder())
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const backup = `${config.paths.database}.avant-import-${stamp}`
      await target.sqlite.backup(backup)
      console.log(`Sauvegarde de la base : ${backup}`)
      runPendingMigrations(target.db, migrationsFolder())
    }
    const accounts = join(fromData, 'claude-accounts')
    const report = importInstance(
      {
        sqlite: source.sqlite,
        dataDir: fromData,
        claudeHomes: [
          join(fromHome, '.claude'),
          ...(existsSync(accounts) ? readdirSync(accounts).map((a) => join(accounts, a)) : []),
        ],
      },
      {
        sqlite: target.sqlite,
        dataDir: config.paths.data,
        claudeHome: process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'),
      },
      { dryRun },
    )

    for (const e of report.errors) console.log(`  ✗ ${e}`)
    if (report.errors.length > 0) {
      console.log('\nRien n’a été importé.')
      return 1
    }
    console.log(dryRun ? '\nÀ blanc, rien n’est écrit. Serait importé :' : '\nImporté :')
    for (const p of report.projects) {
      console.log(`  projet « ${p.name} » : ${p.merged ? `fondu dans ${p.target}` : 'ajouté'}`)
    }
    for (const t of report.tables) {
      console.log(`  ${t.table} : ${t.inserted}${t.kept > 0 ? ` (${t.kept} déjà là, gardés tels quels)` : ''}`)
    }
    const { copied, kept, merged } = report.files
    console.log(
      `  fichiers : ${copied}${kept > 0 ? ` (${kept} déjà là)` : ''}${merged > 0 ? `, ${merged} index de mémoire réunis` : ''}`,
    )
    for (const n of report.notes) console.log(`  ! ${n}`)
    return 0
  } finally {
    source.sqlite.close()
    target.sqlite.close()
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : err)
    process.exit(2)
  },
)
