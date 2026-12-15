import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * Le serveur de l'app de bureau Windows tourne dans WSL2, comme celui de VS Code en mode
 * WSL : l'app reste la fenêtre ; le serveur, ses sessions, ses worktrees et ses dev
 * containers vivent dans la distribution Linux. Ce module en tient la partie qui ne
 * dépend pas d'Electron : lire les distributions, choisir la sienne, installer le
 * serveur, recopier les données d'une app d'avant WSL2. `wsl.exe` passe par un `WslRunner`,
 * que les tests remplacent.
 *
 * Les scripts (`apps/desktop/wsl/*.sh`) passent sur l'entrée standard de `sh -s` plutôt
 * qu'en argument : la ligne de commande de wsl.exe se relit selon les règles de Windows,
 * et un script n'en sortirait pas intact.
 */

export interface WslResult {
  code: number | null
  stdout: string
  stderr: string
}

/** Lance `wsl.exe` avec ces arguments, et ce texte sur son entrée standard. */
export type WslRunner = (args: string[], input?: string) => Promise<WslResult>

export interface Distribution {
  name: string
  version: number
  isDefault: boolean
}

/** Pourquoi le serveur ne peut pas tourner dans WSL : l'app l'explique, puis quitte. */
export type WslProblem =
  | { kind: 'missing' }
  | { kind: 'wsl1'; distribution: string }

export class WslUnavailable extends Error {
  constructor(readonly problem: WslProblem) {
    super(problem.kind === 'wsl1' ? `${problem.distribution} runs under WSL 1` : 'WSL 2 is not installed')
  }
}

/**
 * Les distributions qui ne sont pas un poste de travail : celles que Docker Desktop et
 * Rancher Desktop créent pour leur moteur. La première devient celle par défaut sur un
 * poste qui n'a qu'elle.
 */
const ENGINE_DISTRIBUTIONS = /^(docker-desktop|rancher-desktop)(-data)?$/i

/**
 * Ce que wsl.exe écrit : de l'UTF-16 sans WSL_UTF8=1, que les WSL anciens ignorent.
 * Le texte ASCII y a un octet nul sur deux.
 */
export function decodeWslOutput(buffer: Buffer): string {
  const sample = buffer.subarray(0, 64)
  const nulls = sample.filter((byte) => byte === 0).length
  const text = nulls * 4 >= sample.length && sample.length > 0 ? buffer.toString('utf16le') : buffer.toString('utf8')
  return text.replace(/^﻿/, '')
}

/**
 * Les distributions de `wsl.exe -l -v`. L'en-tête et l'état sont traduits dans la langue
 * de Windows (« NOM  ÉTAT  VERSION », « En cours d'exécution ») : on ne lit que l'étoile
 * de la distribution par défaut, le nom, premier mot, et la version, dernier.
 */
export function parseDistributions(output: string): Distribution[] {
  const distributions: Distribution[] = []
  for (const raw of output.split(/\r?\n/).slice(1)) {
    const line = raw.trim()
    if (!line) continue
    const isDefault = line.startsWith('*')
    const words = line.replace(/^\*\s*/, '').split(/\s+/)
    const version = Number(words.at(-1))
    if (words.length < 2 || !Number.isInteger(version)) continue
    distributions.push({ name: words[0]!, version, isDefault })
  }
  return distributions
}

/** Les distributions où le serveur peut tourner, moteurs de conteneurs exclus. */
export function workstations(distributions: Distribution[]): Distribution[] {
  return distributions.filter((distribution) => !ENGINE_DISTRIBUTIONS.test(distribution.name))
}

/**
 * La distribution du serveur : celle que l'utilisateur a choisie dans le menu, sinon celle
 * par défaut de WSL, sinon la première. Une distribution choisie puis désinstallée laisse
 * la place à celle par défaut.
 */
export function chooseDistribution(distributions: Distribution[], preferred: string | null): Distribution {
  const candidates = workstations(distributions)
  const chosen =
    candidates.find((distribution) => distribution.name === preferred) ??
    candidates.find((distribution) => distribution.isDefault) ??
    candidates[0]
  if (!chosen) throw new WslUnavailable({ kind: 'missing' })
  if (chosen.version !== 2) throw new WslUnavailable({ kind: 'wsl1', distribution: chosen.name })
  return chosen
}

/**
 * Le choix de l'utilisateur, gardé dans `wsl.json` à côté des réglages de l'app : la
 * distribution du serveur, et celle où les données d'une app d'avant WSL2 ont été
 * recopiées, pour ne le faire qu'une fois.
 */
export interface WslSettings {
  distribution?: string
  migratedTo?: string
}

export function readWslSettings(file: string): WslSettings {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    const settings: WslSettings = {}
    if (typeof parsed.distribution === 'string') settings.distribution = parsed.distribution
    if (typeof parsed.migratedTo === 'string') settings.migratedTo = parsed.migratedTo
    return settings
  } catch {
    return {}
  }
}

export function writeWslSettings(file: string, change: WslSettings): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify({ ...readWslSettings(file), ...change }, null, 2)}\n`)
}

/**
 * Les distributions installées. Sans wsl.exe, ou sans aucune distribution (wsl.exe
 * répond alors en erreur, avec l'aide de `wsl --install`), WSL est absent.
 */
export async function listDistributions(run: WslRunner): Promise<Distribution[]> {
  let result: WslResult
  try {
    result = await run(['--list', '--verbose'])
  } catch {
    throw new WslUnavailable({ kind: 'missing' })
  }
  const distributions = result.code === 0 ? parseDistributions(result.stdout) : []
  if (distributions.length === 0) throw new WslUnavailable({ kind: 'missing' })
  return distributions
}

/** Les arguments de wsl.exe qui lancent `sh -s` dans la distribution, script sur l'entrée. */
export function scriptArgs(distribution: string, args: string[]): string[] {
  return ['--distribution', distribution, '--exec', '/bin/sh', '-s', '--', ...args]
}

/** Les arguments de wsl.exe qui lancent le serveur par son lanceur (`install.sh`). */
export function launchArgs(distribution: string, launcher: string, version: string, port: number, lang: string): string[] {
  return ['--distribution', distribution, '--exec', '/bin/sh', launcher, version, String(port), lang]
}

/** Le dernier recours d'un arrêt qui n'aboutit pas : le groupe du serveur, CLI compris. */
export const KILL_SCRIPT =
  'pid="$(cat "${SOLERA_DESKTOP_HOME:-$HOME/.local/share/solera-desktop}/server.pid" 2>/dev/null)" && kill -KILL -- "-$pid" 2>/dev/null || true\n'

/**
 * *Arrêter* (D14), une fois le serveur arrêté : tue son groupe entier sans condition, ce
 * que les CLI y ont laissé (serveurs de dev, tâches de fond), puis dit sur sa sortie s'il
 * est vide (`gone`) ou non (`alive`).
 */
export const PURGE_SCRIPT = `pid="$(cat "\${SOLERA_DESKTOP_HOME:-$HOME/.local/share/solera-desktop}/server.pid" 2>/dev/null)" || { echo gone; exit 0; }
kill -KILL -- "-$pid" 2>/dev/null
i=0
while kill -0 -- "-$pid" 2>/dev/null && [ "$i" -lt 20 ]; do sleep 0.1; i=$((i + 1)); done
if kill -0 -- "-$pid" 2>/dev/null; then echo alive; else echo gone; fi
`

export interface InstallOptions {
  run: WslRunner
  distribution: string
  /** La version de l'app, celle de la release dont le serveur est téléchargé. */
  version: string
  /** `apps/desktop/wsl/install.sh`. */
  script: string
  /**
   * Un dossier Windows où des archives sont déjà posées (SOLERA_DESKTOP_WSL_ARCHIVES), et
   * où celles que la distribution n'a pas pu télécharger le seront.
   */
  archives: string
  /** Un dossier fourni par l'utilisateur, qu'on lit sans y écrire ni le vider. */
  archivesProvided: boolean
  /** Télécharge `url` côté Windows dans `file`. */
  download(url: string, file: string): Promise<void>
  join(dir: string, name: string): string
  onProgress?(message: string): void
}

/** Au-delà, le script redemande ce qu'il a déjà reçu : ce n'est plus le réseau. */
const MAX_INSTALL_ROUNDS = 4

/**
 * Installe le serveur dans la distribution s'il n'y est pas, et rend le chemin de son
 * lanceur. Ce que la distribution n'a pas pu télécharger (pas de réseau, un proxy que
 * Windows connaît et pas elle) est téléchargé côté Windows, puis le script repart avec.
 * Le Node privé se découvre en deux temps : son SHASUMS256, puis l'archive qu'il nomme.
 */
export async function installServer(options: InstallOptions): Promise<string> {
  const fetched = new Set<string>()
  let useArchives = options.archivesProvided
  for (let round = 0; round < MAX_INSTALL_ROUNDS; round++) {
    const args = useArchives ? [options.version, options.archives] : [options.version]
    const result = await options.run(scriptArgs(options.distribution, args), options.script)
    const lines = result.stdout.split(/\r?\n/)
    if (result.code === 0) {
      const ready = lines.find((line) => line.startsWith('ready '))
      if (!ready) throw new Error(`install.sh: no launcher announced\n${tail(result.stderr)}`)
      return ready.slice('ready '.length).trim()
    }
    if (result.code !== 3) throw new Error(tail(result.stderr) || `install.sh: exit code ${result.code}`)
    const missing = lines.filter((line) => line.startsWith('missing ')).map((line) => line.slice('missing '.length).trim())
    const fresh = missing.filter((url) => !fetched.has(url))
    if (fresh.length === 0) throw new Error(`could not download: ${missing.join(', ')}`)
    for (const url of fresh) {
      options.onProgress?.(url)
      await options.download(url, options.join(options.archives, url.slice(url.lastIndexOf('/') + 1)))
      fetched.add(url)
    }
    useArchives = true
  }
  throw new Error('install.sh kept asking for downloads')
}

/**
 * Recopie dans la distribution les données d'une app d'avant WSL2 (`migrate.sh`), puis les
 * repointe avec le serveur de `version`, déjà installé. Rend vrai si la copie a eu lieu ;
 * la distribution qui a déjà une base n'est pas touchée.
 */
export async function migrateWindowsData(options: {
  run: WslRunner
  distribution: string
  script: string
  /** Le dossier de l'app sous Windows, celui des données d'avant WSL2. */
  userData: string
  /** La version du serveur installé, qui repointe la copie. */
  version: string
}): Promise<boolean> {
  const result = await options.run(scriptArgs(options.distribution, [options.userData, options.version]), options.script)
  if (result.code !== 0) throw new Error(tail(result.stderr) || `migrate.sh: exit code ${result.code}`)
  return result.stdout.split(/\r?\n/).includes('migrated')
}

/** La fin d'une sortie d'erreur, pour un message lisible dans une boîte de dialogue. */
function tail(text: string): string {
  return text.trim().split(/\r?\n/).slice(-8).join('\n')
}

/** Le vrai wsl.exe. WSL_UTF8 lui fait écrire de l'UTF-8 plutôt que de l'UTF-16. */
export const runWsl: WslRunner = (args, input) =>
  new Promise((resolve, reject) => {
    const child = spawn('wsl.exe', args, {
      env: { ...process.env, WSL_UTF8: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk))
    child.once('error', reject)
    child.once('close', (code) =>
      resolve({ code, stdout: decodeWslOutput(Buffer.concat(stdout)), stderr: decodeWslOutput(Buffer.concat(stderr)) }),
    )
    child.stdin.end(input ?? '')
  })
