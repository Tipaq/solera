import { spawn } from 'node:child_process'
import { chmod, cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CHECK_SKIP_EXIT_CODE,
  MAX_CHECK_OUTPUT_CHARS,
  type ScheduleCheckResultDto,
  type ScheduleCheckVerdict,
} from '@solera/protocol'
import { agentProcessEnv } from '../agents/process-env.js'
import { gitBash } from '../platform/shells.js'
import { killTree } from '../platform/process-tree.js'
import { serviceAppsAvailable } from '../services/apps.js'
import { clip } from '../text.js'

/** Ce qui finit une sortie coupée, sur sa propre ligne pour ne pas se lire comme elle. */
const TRUNCATED = '\n[… tronqué]'

/**
 * La vérification d'une tâche planifiée : un script joué par le daemon avant le tour
 * LLM, qui décide par son code de sortie s'il y a quelque chose à faire.
 *
 * Un exécutable et non un bac à sable : une vérification utile lance une commande, lit
 * un fichier, appelle le réseau, et un bac à sable qui permet tout cela ne protège plus
 * rien. La garde est ailleurs : le script vient de la base, et celui qu'un agent écrit
 * ne tourne pas avant qu'une personne l'ait validé.
 */

/** Ce que l'erreur standard garde, pour le débogage seulement. */
const MAX_STDERR_CHARS = 4000

/** Après le délai, le temps laissé au script pour se terminer proprement. */
const KILL_GRACE_MS = 3000

/**
 * Après la sortie du script, le temps laissé aux tuyaux pour livrer ce qu'il a écrit.
 * Pas plus : un descendant lancé en arrière-plan (`sleep 60 &`, ou détaché par `setsid`)
 * hérite des tuyaux et les tiendrait ouverts aussi longtemps qu'il vit.
 */
const EXIT_DRAIN_MS = 200

export interface CheckContext {
  taskId: string
  taskName: string
  projectId: string
  /** Dossier de travail du script : la racine du projet. */
  cwd: string
  /** Dossier propre à la tâche, conservé d'un tir à l'autre. */
  stateDir: string
  firedAt: number
  trigger: 'schedule' | 'manual' | 'test'
  previous: { startedAt: number; status: string } | null
  timeoutMs: number
}

/**
 * Le dossier d'état d'une tâche, sous les données de Solera (`paths.scheduleState`) et
 * jamais dans le dépôt.
 */
export function checkStateDir(scheduleState: string, taskId: string): string {
  return join(scheduleState, taskId)
}

export function verdictOf(exitCode: number | null, timedOut: boolean): ScheduleCheckVerdict {
  if (timedOut || exitCode === null) return 'error'
  if (exitCode === 0) return 'launch'
  return exitCode === CHECK_SKIP_EXIT_CODE ? 'skip' : 'error'
}

/**
 * Joue le script et rend son verdict. Ne lève jamais : un script introuvable, un délai
 * dépassé ou un shell absent deviennent un verdict `error` lisible dans l'historique.
 *
 * Un essai (`trigger: 'test'`) travaille sur une copie du dossier d'état : un script qui
 * y note la dernière version vue ferait sinon écarter le vrai tir suivant.
 */
export async function runCheck(script: string, context: CheckContext): Promise<ScheduleCheckResultDto> {
  const started = Date.now()
  const workdir = await mkdtemp(join(tmpdir(), 'solera-check-'))
  try {
    await mkdir(context.stateDir, { recursive: true })
    let stateDir = context.stateDir
    if (context.trigger === 'test') {
      stateDir = join(workdir, 'state')
      await cp(context.stateDir, stateDir, { recursive: true })
    }

    const file = join(workdir, 'check')
    await writeFile(file, script, { mode: 0o700 })
    await chmod(file, 0o700)
    // Sans shebang, le script est du shell : c'est ce qu'on écrit le plus souvent ici.
    let command: string[]
    try {
      command = checkCommand(script, file)
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      return { verdict: verdictOf(null, false), exitCode: null, timedOut: false, stdout: '', stderr: reason, durationMs: Date.now() - started }
    }

    const env = agentProcessEnv({
      SOLERA_TASK_ID: context.taskId,
      SOLERA_TASK_NAME: context.taskName,
      SOLERA_PROJECT_ID: context.projectId,
      SOLERA_PROJECT_DIR: context.cwd,
      SOLERA_STATE_DIR: stateDir,
      SOLERA_FIRED_AT: new Date(context.firedAt).toISOString(),
      SOLERA_TRIGGER: context.trigger,
      SOLERA_PREVIOUS_RUN_AT: context.previous ? new Date(context.previous.startedAt).toISOString() : '',
      SOLERA_PREVIOUS_RUN_STATUS: context.previous?.status ?? '',
    })

    // Hors du cgroup du daemon quand systemd le permet : un script qui s'emballe en
    // mémoire ne doit pas geler Solera, qui partage son plafond avec les sessions.
    const argv = (await serviceAppsAvailable())
      ? ['systemd-run', '--user', '--scope', '--quiet', '--collect', `--description=Solera check: ${context.taskName}`, '--', ...command]
      : command

    return await execute(argv, context.cwd, env, context.timeoutMs, started)
  } finally {
    await rm(workdir, { recursive: true, force: true })
  }
}

function execute(
  argv: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  started: number,
): Promise<ScheduleCheckResultDto> {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    let killer: NodeJS.Timeout | undefined
    let drain: NodeJS.Timeout | undefined

    // Un groupe de processus à lui : le délai doit emporter les commandes que le script
    // a lancées, pas seulement le shell (voir `killTree`, qui s'en passe sous Windows).
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd,
      env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })

    const finish = (exitCode: number | null, extraError = '') => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(killer)
      clearTimeout(drain)
      // Un descendant peut tenir encore les tuyaux : on lâche nos bouts plutôt que de
      // l'attendre, sans quoi le tir resterait « en vérification » pour toujours.
      child.stdout?.destroy()
      child.stderr?.destroy()
      const errorText = `${stderr}${extraError}`
      resolve({
        verdict: verdictOf(exitCode, timedOut),
        exitCode: timedOut ? null : exitCode,
        timedOut,
        stdout: clip(stdout, MAX_CHECK_OUTPUT_CHARS, TRUNCATED),
        stderr: clip(errorText, MAX_STDERR_CHARS, TRUNCATED),
        durationMs: Date.now() - started,
      })
    }

    const kill = (signal: NodeJS.Signals) => {
      if (child.pid) killTree(child.pid, signal)
    }
    const timer = setTimeout(() => {
      timedOut = true
      kill('SIGTERM')
      // Passé le répit, on conclut quoi qu'il arrive : un descendant sorti du groupe
      // (`setsid`) échappe au signal et ne doit pas bloquer la tâche.
      killer = setTimeout(() => {
        kill('SIGKILL')
        finish(null)
      }, KILL_GRACE_MS)
    }, timeoutMs)

    // On garde un peu plus que le plafond pour savoir qu'il a été dépassé.
    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length <= MAX_CHECK_OUTPUT_CHARS) stdout += chunk.toString()
    })
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length <= MAX_STDERR_CHARS) stderr += chunk.toString()
    })
    child.on('error', (err) => finish(null, `Lancement impossible : ${err.message}`))
    // Le verdict tient au code de sortie du script, pas à la fermeture des tuyaux.
    child.on('exit', (code) => {
      if (!timedOut) clearTimeout(timer)
      drain = setTimeout(() => finish(code), EXIT_DRAIN_MS)
    })
    child.on('close', (code) => finish(code))
  })
}

/**
 * La commande qui exécute le script. Sous Windows, le bash de Git for Windows tient lieu
 * de `/bin/sh` et suit aussi le shebang d'un script qui en a un ; sans lui, rien ne
 * saurait exécuter ce script, et le dire vaut mieux qu'un échec obscur.
 */
function checkCommand(script: string, file: string): string[] {
  const shebang = script.startsWith('#!')
  if (process.platform !== 'win32') return shebang ? [file] : ['/bin/sh', file]
  const bash = gitBash()
  if (!bash) throw new Error('Git for Windows est introuvable : son bash exécute les scripts de vérification.')
  return shebang ? [bash, '-c', 'exec "$0"', file] : [bash, file]
}

/** La première ligne non vide, pour la raison affichée dans l'historique. */
export function firstLine(text: string): string | null {
  const line = text.split('\n').map((entry) => entry.trim()).find(Boolean)
  return line ? line.slice(0, 300) : null
}
