import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { openDatabase } from '@solera/db'
import { loadConfig } from '../config.js'
import { migrationsFolder, runPendingMigrations } from '../migrations.js'
import {
  checkRelocation,
  claudeHomes,
  relocateInstance,
  type PathMapping,
  type RelocationCheck,
  type RelocationTargets,
} from '../relocate/repoint.js'
import { soleraAnswers } from '../relocate/server-running.js'

/**
 * Repointe une instance copiée depuis une autre machine, voir `relocate/repoint.ts`.
 *
 *   node server/cli/repoint.js --map /home/ancien=/home/nouveau [--map …] [--dry-run]
 *   node server/cli/repoint.js --map /home/ancien=/home/nouveau --check
 *   node server/cli/repoint.js --map 'C:\Users\a\AppData\Local\Solera=/home/a/solera' --solera-only
 *
 * `--solera-only` ne touche qu'aux données de Solera, pas aux CLI du home ni aux dépôts
 * (voir `relocateInstance`) : l'app de bureau s'en sert pour les données Windows qu'elle
 * recopie dans WSL.
 *
 * Service arrêté : le serveur tient la base ouverte et réécrirait derrière nous.
 */
async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      map: { type: 'string', multiple: true },
      'dry-run': { type: 'boolean', default: false },
      check: { type: 'boolean', default: false },
      force: { type: 'boolean', default: false },
      'solera-only': { type: 'boolean', default: false },
    },
  })

  const mappings: PathMapping[] = (values.map ?? []).map((spec) => {
    const at = spec.indexOf('=')
    if (at <= 0) throw new Error(`--map attend ANCIEN=NOUVEAU, reçu « ${spec} »`)
    return { from: spec.slice(0, at), to: spec.slice(at + 1) }
  })
  if (mappings.length === 0) throw new Error('Au moins un --map ANCIEN=NOUVEAU est nécessaire.')

  const config = loadConfig()
  if (!values.check && !values.force && (await soleraAnswers(config.server.host, config.server.port))) {
    throw new Error(
      `Solera répond sur ${config.server.host}:${config.server.port} : arrête le service d'abord (--force pour passer outre).`,
    )
  }

  const { db, sqlite } = openDatabase(config.paths.database)
  try {
    const home = homedir()
    const targets: RelocationTargets = {
      sqlite,
      paths: config.paths,
      home,
      xdgDataHome: process.env.XDG_DATA_HOME || join(home, '.local/share'),
      // Copié avec les données, il les suit ; celui d'un déménagement se règle à la main.
      configFile: values['solera-only'] ? process.env.SOLERA_CONFIG : undefined,
    }

    const soleraOnly = values['solera-only']
    if (!values.check) {
      const dryRun = values['dry-run']
      if (!dryRun) {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-')
        const backup = `${config.paths.database}.avant-repointage-${stamp}`
        await sqlite.backup(backup)
        console.log(`Sauvegarde de la base : ${backup}`)
        // Une base venue d'une version plus ancienne prend d'abord le schéma de celle-ci.
        runPendingMigrations(db, migrationsFolder())
      }
      const report = relocateInstance(targets, mappings, { dryRun, soleraOnly })
      console.log(dryRun ? '\nÀ blanc, rien n’est écrit. Serait réécrit :' : '\nRéécrit :')
      const of = (kind: string) => report.changes.filter((c) => c.kind === kind)
      for (const c of of('colonne')) console.log(`  ${c.target} : ${c.count}`)
      console.log(`  fichiers texte : ${of('fichier').length}`)
      console.log(`  dossiers de transcripts Claude renommés : ${of('dossier').length}`)
      console.log(`  dépôts réparés (git worktree repair) : ${of('git').length}`)
      for (const c of report.conflicts) console.log(`  ! ${c}`)
      if (dryRun) return 0
    }

    const check = checkRelocation(sqlite, mappings, { claudeHomes: claudeHomes(targets, { soleraOnly }) })
    return printCheck(check) ? 0 : 1
  } finally {
    sqlite.close()
  }
}

/** Affiche la vérification ; vrai quand rien de bloquant ne reste. */
function printCheck(check: RelocationCheck): boolean {
  console.log('\nVérification :')
  const missingProjects = check.missing.filter((m) => m.kind === 'projet')
  const others = check.missing.filter((m) => m.kind !== 'projet')
  for (const l of check.leftovers) console.log(`  ✗ ancien chemin encore présent : ${l.target} (${l.count})`)
  for (const m of missingProjects) console.log(`  ✗ projet introuvable : ${m.path}`)
  for (const g of check.brokenGit) console.log(`  ✗ git ne s'y retrouve pas : ${g}`)
  for (const d of check.staleClaudeDirs) console.log(`  ✗ transcripts Claude pas renommés : ${d}`)
  // Un worktree ou une pièce jointe absents viennent souvent d'avant le déménagement.
  for (const m of others) console.log(`  ? ${m.kind} introuvable : ${m.path}`)
  const ok =
    check.leftovers.length === 0 &&
    missingProjects.length === 0 &&
    check.brokenGit.length === 0 &&
    check.staleClaudeDirs.length === 0
  console.log(ok ? '  ✓ tout est en place' : '  Des points bloquent, voir ci-dessus.')
  return ok
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : err)
    process.exit(2)
  },
)
