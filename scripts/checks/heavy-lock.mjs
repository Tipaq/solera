import { spawnSync } from 'node:child_process'
import { mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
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
 * Le script ouvre le fichier verrou et le fait verrouiller par `flock <fd>` : le verrou
 * appartient à ce descripteur, donc au process node, et tombe avec lui, quelle que soit
 * la façon dont il meurt. Sans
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

/** Attend son tour, puis rend la main avec le verrou tenu jusqu'à la sortie du process. */
export async function holdHeavyLock() {
  const state = process.env.SOLERA_HEAVY_LOCK
  if (state === 'held' || state === 'off' || process.env.CI) return
  if (!hasFlock()) await takeLockDir()
  else if (!heldByAncestor()) takeFlock()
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

function takeFlock() {
  // Ouvert sans être fermé : le verrou vit autant que ce descripteur, c'est-à-dire que
  // le process. Node l'ouvre en O_CLOEXEC, les enfants n'en héritent pas.
  // Tué pendant l'attente, le script laisse ce `flock` attendre : il prend le verrou à son
  // tour, sort aussitôt, et le rend.
  const fd = openSync(LOCK_FILE, 'a')
  const flock = (...args) => spawnSync('flock', [...args, '3'], { stdio: ['ignore', 'ignore', 'inherit', fd] }).status
  if (flock('-n', '-x') === 0) return
  waiting(LOCK_FILE)
  if (flock('-x') !== 0) throw new Error(`flock ${LOCK_FILE} a échoué`)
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
      reclaim()
      continue
    }
    if (!announced) waiting(LOCK_DIR)
    announced = true
    await sleep(1000)
  }
}

function holderAlive(dir = LOCK_DIR) {
  let pid
  try {
    pid = Number(readFileSync(join(dir, 'pid'), 'utf8'))
  } catch {
    // Le détenteur vient de créer le dossier et n'a pas encore écrit son pid, ou il est
    // mort entre les deux : au-delà de dix secondes, c'est la seconde.
    try {
      return Date.now() - statSync(dir).mtimeMs < 10_000
    } catch {
      return false
    }
  }
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

/**
 * Reprend le verrou d'un process mort. Deux attentes peuvent le voir mort en même temps :
 * le renommage, atomique, n'en laisse passer qu'une, et si le dossier déplacé est en fait
 * celui d'un détenteur vivant arrivé entre-temps, il retourne à sa place.
 */
function reclaim() {
  const stale = `${LOCK_DIR}.${process.pid}`
  try {
    renameSync(LOCK_DIR, stale)
  } catch {
    return
  }
  if (holderAlive(stale)) {
    try {
      renameSync(stale, LOCK_DIR)
      return
    } catch {
      // Un autre a pris la place : le détenteur déplacé garde son process, pas la file.
    }
  }
  rmSync(stale, { recursive: true, force: true })
}
