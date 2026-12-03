import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { constants, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

/**
 * La file d'attente des tâches lourdes : typecheck, tests, suites d'interface (#387).
 *
 * Plusieurs sessions travaillent sur la même machine, et dans le pod de Solera, plafonné à
 * 7 Gio. Un typecheck prend 1,5 Gio, une suite d'interface davantage avec Vite et
 * Chromium : six sessions qui les lancent en même temps ont fait redémarrer le pod le
 * 2026-12-03. Les scripts prennent donc la file eux-mêmes, au lieu de compter sur
 * l'agent pour préfixer sa commande.
 *
 * Sous Linux, c'est le verrou que les sessions prenaient déjà à la main, `flock
 * /tmp/solera-heavy.lock` : un script et une commande préfixée s'attendent l'un l'autre.
 * Le process se relance sous `flock`, qui tient le verrou jusqu'à sa sortie. Sans
 * `flock` (macOS, Windows), un dossier créé atomiquement dans le dossier temporaire tient
 * lieu de verrou, avec le pid de son détenteur pour reprendre celui d'un process mort.
 *
 * Les enfants héritent de `SOLERA_HEAVY_LOCK=held` et ne reprennent pas la file : une
 * suite lancée par `ui-suites.mjs` tourne sous le verrou de son lanceur. Une commande
 * encore préfixée à la main, `flock /tmp/solera-heavy.lock pnpm typecheck`, ne pose pas
 * cette variable : le script voit dans `/proc/locks` qu'un de ses ancêtres tient le
 * verrou, sans quoi il l'attendrait pour toujours.
 * `SOLERA_HEAVY_LOCK=off` la saute, et la CI ne la prend pas : chaque job y a sa machine.
 */

const LOCK_FILE = '/tmp/solera-heavy.lock'
const LOCK_DIR = join(tmpdir(), 'solera-heavy.lock.d')

/**
 * Attend son tour, puis rend la main avec le verrou tenu jusqu'à la sortie du process.
 * Sous Linux, le process courant ne fait que relancer le script sous `flock` et sortir
 * avec son code : rien de ce qui suit l'appel ne s'exécute dans le premier process.
 */
export async function holdHeavyLock() {
  const state = process.env.SOLERA_HEAVY_LOCK
  if (state === 'held' || state === 'off' || process.env.CI) return
  if (hasFlock()) return heldByAncestor() ? undefined : reexecUnderFlock()
  await takeLockDir()
  process.env.SOLERA_HEAVY_LOCK = 'held'
}

function hasFlock() {
  return process.platform === 'linux' && spawnSync('flock', ['--version'], { stdio: 'ignore' }).status === 0
}

/** Un ancêtre de ce process tient-il déjà le verrou, par un `flock` préfixé à la main ? */
function heldByAncestor() {
  try {
    const inode = statSync(LOCK_FILE).ino
    const holders = readFileSync('/proc/locks', 'utf8')
      .split('\n')
      .map((line) => line.trim().split(/\s+/))
      .filter((fields) => fields[1] === 'FLOCK' && fields[5]?.endsWith(`:${inode}`))
      .map((fields) => Number(fields[4]))
    for (let pid = process.ppid; pid > 1; pid = parentOf(pid)) if (holders.includes(pid)) return true
  } catch {
    // Pas de fichier verrou, ou pas de /proc : personne ne le tient.
  }
  return false
}

function parentOf(pid) {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
  return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1])
}

function waiting(where) {
  console.error(`En attente de la file des tâches lourdes (${where}) : une autre vérification tourne.`)
}

async function reexecUnderFlock() {
  if (spawnSync('flock', ['-n', LOCK_FILE, 'true'], { stdio: 'ignore' }).status !== 0) waiting(LOCK_FILE)
  const child = spawn('flock', [LOCK_FILE, process.execPath, ...process.execArgv, ...process.argv.slice(1)], {
    stdio: 'inherit',
    env: { ...process.env, SOLERA_HEAVY_LOCK: 'held' },
  })
  // Le relais du signal suffit : l'enfant fait son propre ménage (cleanup.mjs).
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => child.kill(signal))
  const [code, signal] = await new Promise((resolve) => child.on('exit', (...args) => resolve(args)))
  process.exit(code ?? 128 + (constants.signals[signal] ?? 0))
}

async function takeLockDir() {
  let announced = false
  for (;;) {
    try {
      mkdirSync(LOCK_DIR)
      writeFileSync(join(LOCK_DIR, 'pid'), String(process.pid))
      process.on('exit', () => rmSync(LOCK_DIR, { recursive: true, force: true }))
      return
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
    if (!holderAlive()) {
      rmSync(LOCK_DIR, { recursive: true, force: true })
      continue
    }
    if (!announced) waiting(LOCK_DIR)
    announced = true
    await sleep(1000)
  }
}

function holderAlive() {
  let pid
  try {
    pid = Number(readFileSync(join(LOCK_DIR, 'pid'), 'utf8'))
  } catch {
    // Le détenteur vient de créer le dossier et n'a pas encore écrit son pid.
    return true
  }
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}
