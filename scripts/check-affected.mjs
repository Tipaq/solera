#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { holdHeavyLock } from './checks/heavy-lock.mjs'

/**
 * Vérifie avant de pousser, mais seulement ce que la branche touche (#387) :
 *
 *   pnpm check:affected                    base devinée : origin/main ou la branche de jalon la plus proche
 *   pnpm check:affected --base origin/x    base donnée
 *
 * - typecheck et tests des paquets modifiés depuis la base, et de ceux qui en dépendent,
 *   par Turborepo : un paquet déjà vérifié avec les mêmes entrées, dans ce worktree ou un
 *   autre, sort du cache sans rien relancer ;
 * - eslint sur les fichiers modifiés, et seulement eux.
 *
 * Le non commité compte. La suite complète, et les suites d'interface, restent à la CI.
 */

const root = join(fileURLToPath(import.meta.url), '../..')

await holdHeavyLock()

const git = (...args) => {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} : ${result.stderr.trim()}`)
  return result.stdout.trim()
}

/** La base la plus proche : celle dont la branche s'écarte du moins de commits. */
function guessBase() {
  const candidates = git('for-each-ref', '--format=%(refname:short)', 'refs/remotes/origin/main', 'refs/remotes/origin/parent/*', 'refs/remotes/origin/jalon/*')
    .split('\n')
    .filter(Boolean)
  if (!candidates.length) throw new Error('ni origin/main ni branche de carte mère : donner la base par --base')
  const ahead = (ref) => Number(git('rev-list', '--count', `${ref}..HEAD`))
  return candidates.map((ref) => ({ ref, ahead: ahead(ref) })).sort((a, b) => a.ahead - b.ahead)[0].ref
}

const flag = process.argv.indexOf('--base')
if (flag !== -1 && !process.argv[flag + 1]) {
  console.error('Usage : pnpm check:affected [--base <ref>]')
  process.exit(1)
}
const base = flag === -1 ? (process.env.SOLERA_BASE ?? guessBase()) : process.argv[flag + 1]
const mergeBase = git('merge-base', base, 'HEAD')
console.log(`Base : ${base} (${mergeBase.slice(0, 8)})`)

// `shell` sous Windows : les binaires de node_modules/.bin y sont des scripts `.cmd`.
const run = (command, args, env = {}) =>
  spawnSync(command, args, { cwd: root, stdio: 'inherit', shell: process.platform === 'win32', env: { ...process.env, ...env } })
    .status

const turbo = run('pnpm', ['exec', 'turbo', 'run', 'typecheck', 'test', '--affected', '--concurrency=1', '--output-logs=errors-only'], {
  TURBO_SCM_BASE: mergeBase,
  TURBO_SCM_HEAD: 'HEAD',
})

const changed = new Set(
  [git('diff', '--name-only', '--diff-filter=d', mergeBase), git('ls-files', '--others', '--exclude-standard')]
    .join('\n')
    .split('\n')
    .filter((file) => /^(apps|packages)\/.*\.(ts|tsx|js|mjs|cjs)$/.test(file) && existsSync(join(root, file))),
)
let lint = 0
if (changed.size) {
  console.log(`eslint : ${changed.size} fichier(s) modifié(s)`)
  lint = run('pnpm', ['exec', 'eslint', '--no-warn-ignored', ...changed])
}

process.exit(turbo === 0 && lint === 0 ? 0 : 1)
