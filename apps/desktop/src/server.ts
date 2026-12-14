import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { appendFileSync, closeSync, mkdirSync, openSync, renameSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Readable } from 'node:stream'
import { KILL_SCRIPT, PURGE_SCRIPT, launchArgs, scriptArgs } from './wsl'

export interface ServerOptions {
  /** Le Node embarqué, celui sous lequel l'arbre d'exécution a été installé et vérifié. */
  node: string
  /** L'arbre d'exécution de la release : `server/`, `web/`, `node_modules/`. */
  runtime: string
  dataDir: string
  configFile: string
  logFile: string
  port: number
  env: NodeJS.ProcessEnv
}

export interface Handshake {
  origin: string
  session: string
  /**
   * Le nom du cookie de session. Le serveur le dérive de son dossier de données
   * (`loadConfig`), pour que deux instances d'un même poste ne s'écrasent pas.
   */
  cookie: string
}

export interface RunningServer {
  /** Se résout quand le serveur répond et que la session de l'utilisateur est ouverte. */
  ready: Promise<Handshake>
  onExit(listener: (code: number | null) => void): void
  stop(): Promise<void>
  /**
   * Après `stop`, pour *Arrêter* (D14) : tue sans condition le groupe du serveur, où
   * restent les process que ses CLI ont lancés, et rend vrai s'il est vide.
   */
  purge(): Promise<boolean>
}

/** Au-delà, le journal repart d'un fichier neuf, l'ancien gardé à côté. */
const LOG_ROTATE_BYTES = 10 * 1024 * 1024
/** Les migrations d'une base ancienne prennent quelques secondes, pas deux minutes. */
const READY_TIMEOUT_MS = 120_000
/** Le temps de ranger les sessions en cours, comme à l'arrêt du service d'un serveur. */
const STOP_TIMEOUT_MS = 15_000

/**
 * Lance le serveur de Solera tel que la release le livre, avec les réglages qu'une
 * installation pose dans son service (`deploy/solera.plist.tmpl`), plus le profil de
 * bureau.
 *
 * Le serveur annonce son port et la session de l'utilisateur sur le descripteur 3, un
 * tube réservé à cet échange (`apps/server/src/instance/desktop.ts`) : la session ne
 * passe ni par le réseau ni par le journal, où vont stdout et stderr. Son entrée standard
 * est un tube que l'app ferme pour demander l'arrêt.
 *
 * macOS et Linux seulement : sous Windows, le serveur tourne dans WSL2 (`startWslServer`).
 */
export function startServer(options: ServerOptions): RunningServer {
  mkdirSync(dirname(options.logFile), { recursive: true })
  mkdirSync(options.dataDir, { recursive: true })
  rotate(options.logFile)
  const log = openSync(options.logFile, 'a')
  // Node dimensionne son tas selon la machine : 256 Mo ne suffisaient pas toujours à
  // charger les données d'un utilisateur.
  const child = spawn(options.node, [join(options.runtime, 'server', 'main.js')], {
    cwd: options.runtime,
    env: {
      ...options.env,
      NODE_ENV: 'production',
      SOLERA_PROFILE: 'desktop',
      SOLERA_HANDSHAKE_FD: '3',
      SOLERA_DATA_DIR: options.dataDir,
      SOLERA_CONFIG: options.configFile,
      SOLERA_WEB_ROOT: join(options.runtime, 'web'),
      SOLERA_HOST: '127.0.0.1',
      SOLERA_PORT: String(options.port),
    },
    stdio: ['pipe', log, log, 'pipe'],
    // Son propre groupe de processus : le dernier recours (`killTree`) emporte alors avec
    // lui les CLI qu'il a lancés.
    detached: true,
  })
  // Le serveur a sa propre copie du descripteur ; la nôtre ne servirait qu'à fuir.
  closeSync(log)

  return supervise(child, child.stdio[3] as Readable, () => killTree(child.pid), () => purgeGroup(child.pid))
}

export interface WslServerOptions {
  distribution: string
  /** Le lanceur que `install.sh` a écrit dans la distribution. */
  launcher: string
  version: string
  port: number
  /** La locale POSIX, quand le shell de connexion n'en pose pas. */
  lang: string
  logFile: string
}

/**
 * Lance dans WSL2 le serveur que `installServer` (`wsl.ts`) y a posé, par son lanceur.
 * wsl.exe ne transmet que les trois flux standard : le lanceur branche le descripteur 3
 * du serveur sur la sortie standard, dont la seule ligne qui compte est l'échange, et
 * envoie la sortie du serveur avec ses erreurs, dans le journal. Ce que le shell de
 * connexion écrirait sur la sortie avant de lancer le serveur y va aussi. Fermer l'entrée
 * standard de wsl.exe ferme celle du serveur, et lui demande de s'arrêter.
 */
export function startWslServer(options: WslServerOptions): RunningServer {
  mkdirSync(dirname(options.logFile), { recursive: true })
  rotate(options.logFile)
  const log = openSync(options.logFile, 'a')
  const child = spawn(
    'wsl.exe',
    launchArgs(options.distribution, options.launcher, options.version, options.port, options.lang),
    // Une console cachée plutôt qu'une fenêtre.
    { stdio: ['pipe', 'pipe', log], windowsHide: true },
  )
  closeSync(log)
  const toLog = (line: string) => {
    try {
      appendFileSync(options.logFile, `${line}\n`)
    } catch {
      // Un journal qu'on ne peut pas écrire n'arrête pas le serveur.
    }
  }
  // Le groupe du serveur, dans la distribution, puis wsl.exe lui-même.
  const kill = () => {
    spawnSync('wsl.exe', scriptArgs(options.distribution, []), {
      input: KILL_SCRIPT,
      stdio: ['pipe', 'ignore', 'ignore'],
      timeout: 10_000,
      windowsHide: true,
    })
    killTree(child.pid)
  }
  const purge = async () => {
    const result = spawnSync('wsl.exe', scriptArgs(options.distribution, []), {
      input: PURGE_SCRIPT,
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
    })
    return result.stdout?.trim() === 'gone'
  }
  return supervise(child, child.stdout as Readable, kill, purge, toLog)
}

/**
 * Attend l'échange du serveur sur `channel`, et rend de quoi suivre et arrêter le
 * processus. L'échange est la première ligne JSON qui porte un port, une session et un
 * cookie ; les autres lignes du canal vont à `other`, jamais celle-là, qui porte la session.
 */
function supervise(
  child: ChildProcess,
  channel: Readable,
  kill: () => void,
  purge: () => Promise<boolean>,
  other: (line: string) => void = () => {},
): RunningServer {
  let exited = false
  child.once('exit', () => {
    exited = true
  })

  const ready = new Promise<Handshake>((resolve, reject) => {
    let buffer = ''
    let settled = false
    const timer = setTimeout(() => {
      kill()
      reject(new Error(`le serveur n'a pas répondu en ${READY_TIMEOUT_MS / 1000} s`))
    }, READY_TIMEOUT_MS)
    const fail = (err: Error) => {
      clearTimeout(timer)
      reject(err)
    }
    channel.setEncoding('utf8')
    channel.on('data', (chunk: string) => {
      buffer += chunk
      let end: number
      while ((end = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, end).replace(/\r$/, '')
        buffer = buffer.slice(end + 1)
        const handshake = settled ? null : parseHandshake(line)
        if (!handshake) {
          if (line) other(line)
          continue
        }
        settled = true
        clearTimeout(timer)
        resolve(handshake)
      }
    })
    child.once('error', fail)
    child.once('exit', (code, signal) => fail(new Error(`le serveur s'est arrêté au démarrage (${signal ?? `code ${code}`})`)))
  })
  // Un rejet après la résolution (l'arrêt normal, plus tard) ne doit rien signaler.
  ready.catch(() => {})

  return {
    ready,
    onExit(listener) {
      child.on('exit', (code) => listener(code))
    },
    stop() {
      if (exited) return Promise.resolve()
      return new Promise((resolve) => {
        const timer = setTimeout(kill, STOP_TIMEOUT_MS)
        child.once('exit', () => {
          clearTimeout(timer)
          resolve()
        })
        child.stdin?.end()
      })
    },
    purge,
  }
}

/** L'échange du serveur (`announceToLauncher`), ou null pour toute autre ligne. */
export function parseHandshake(line: string): Handshake | null {
  if (!line.startsWith('{')) return null
  try {
    const { port, session, cookie } = JSON.parse(line) as { port?: unknown; session?: unknown; cookie?: unknown }
    if (typeof port !== 'number' || typeof session !== 'string' || typeof cookie !== 'string') return null
    return { origin: `http://127.0.0.1:${port}`, session, cookie }
  } catch {
    return null
  }
}

/**
 * Le dernier recours, quand le serveur n'a pas su s'arrêter : il emporte aussi les CLI
 * qu'il a lancés, que rien d'autre n'arrêterait. Sous Windows, `taskkill /T` suit
 * l'arbre de wsl.exe ; ailleurs, le signal va au groupe du serveur (`-pid`), qu'il dirige depuis
 * son lancement en `detached`. Les terminaux, que node-pty place chacun dans sa propre
 * session, n'en font pas partie : ils se ferment quand le serveur, leur maître, disparaît.
 */
function killTree(pid: number | undefined): void {
  if (pid === undefined) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    // Groupe déjà vide : le serveur et ses enfants sont partis d'eux-mêmes.
  }
}

/**
 * Le groupe du serveur, tué sans condition puis attendu deux secondes au plus : vrai
 * quand il est vide. Les terminaux, chacun dans sa session, n'en font pas partie : ils
 * se ferment avec le serveur, leur maître.
 */
export async function purgeGroup(pid: number | undefined): Promise<boolean> {
  if (pid === undefined) return true
  killTree(pid)
  const deadline = Date.now() + 2_000
  while (groupAlive(pid)) {
    if (Date.now() > deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return true
}

function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function rotate(file: string): void {
  try {
    if (statSync(file).size > LOG_ROTATE_BYTES) renameSync(file, `${file}.1`)
  } catch {
    // Pas encore de journal : rien à faire tourner.
  }
}
