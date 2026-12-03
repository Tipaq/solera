import { execFile, execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { errorMessage } from '../text.js'

/**
 * Le seul endroit du serveur qui lance `git`.
 *
 * Chaque module qui parlait au dépôt avait son wrapper, et ils divergeaient : délai,
 * `maxBuffer`, invite de mot de passe, chemins accentués, et ce qu'un échec rendait —
 * une chaîne vide, un booléen, une exception sans le message de git. Ici, une seule
 * règle :
 *
 * - **`git()`** rend la sortie standard, et lève `GitError` sur tout échec, avec la
 *   phrase que git a écrite sur sa sortie d'erreur ;
 * - **`gitOk()`** dit seulement si la commande a réussi ;
 * - **`gitLines()`** rend les lignes non vides de la sortie ;
 * - **`gitResult()`** rend le code de sortie sans jamais lever, pour les commandes dont un code
 *   non nul n'est pas un échec (`merge-tree` en conflit, `diff --no-index`).
 *
 * Toujours, quel que soit l'appelant : pas d'invite de mot de passe (un git sans
 * terminal qui attend une saisie bloquerait jusqu'au délai), et les chemins accentués
 * écrits tels quels plutôt qu'en octets échappés entre guillemets.
 */

/** Une lecture d'état est courte ; un `log` sur un gros dépôt peut traîner. */
export const GIT_TIMEOUT_MS = 15_000

/**
 * Ce qui parle au réseau n'a pas le même ordre de grandeur : un `push` sur une ligne
 * lente met légitimement une minute.
 */
export const GIT_NETWORK_TIMEOUT_MS = 120_000

const MAX_BUFFER = 32 * 1024 * 1024

export interface GitOptions {
  timeout?: number
  /** Ajouté à l'environnement du serveur, pas à sa place. */
  env?: NodeJS.ProcessEnv
  /** Écrit sur l'entrée standard de git. */
  input?: string
  maxBuffer?: number
}

export interface GitResult {
  /** Code de sortie de git ; null s'il a été tué (délai dépassé) ou n'a pas démarré. */
  code: number | null
  stdout: string
  stderr: string
}

/** Un échec de git, avec son message à lui, bien plus parlant que « exit code 128 ». */
export class GitError extends Error {
  readonly code: number | null
  readonly stderr: string

  constructor(message: string, code: number | null = null, stderr = '') {
    super(message)
    this.name = 'GitError'
    this.code = code
    this.stderr = stderr
  }
}

/**
 * Le message à montrer d'un échec de git : sa sortie d'erreur, à défaut sa sortie
 * standard (`merge` y écrit ses conflits), à défaut celui de Node. Quatre lignes au
 * plus, jointes : c'est une phrase d'écran, pas un journal.
 */
export function gitMessage(err: unknown): string {
  if (err instanceof GitError) return err.message
  const stderr = (err as { stderr?: string }).stderr
  const stdout = (err as { stdout?: string }).stdout
  const text = stderr?.trim() || stdout?.trim() || (errorMessage(err))
  return text.split('\n').filter(Boolean).slice(0, 4).join(' ').trim()
}

/**
 * Lance git, et rend son code de sortie sans jamais lever : un git introuvable, un
 * dossier absent ou un délai dépassé rendent un code null.
 */
export function gitResult(cwd: string, args: string[], options: GitOptions = {}): Promise<GitResult> {
  return new Promise((resolve) => {
    const child = execFile(
      'git',
      ['-c', 'core.quotePath=false', ...args],
      {
        cwd,
        timeout: options.timeout ?? GIT_TIMEOUT_MS,
        maxBuffer: options.maxBuffer ?? MAX_BUFFER,
        env: { ...process.env, ...options.env, GIT_TERMINAL_PROMPT: '0' },
        // Sous Windows, pas de console qui clignote à chaque lecture d'état.
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (!err) return resolve({ code: 0, stdout, stderr })
        const code = (err as { code?: unknown }).code
        resolve({ code: typeof code === 'number' ? code : null, stdout, stderr: stderr || err.message })
      },
    )
    child.stdin?.end(options.input)
  })
}

/** La sortie standard de git, brute ; lève `GitError` si la commande échoue. */
export async function git(cwd: string, args: string[], options?: GitOptions): Promise<string> {
  const result = await gitResult(cwd, args, options)
  if (result.code === 0) return result.stdout
  throw new GitError(gitMessage(result), result.code, result.stderr)
}

/** Vrai si la commande a réussi ; aucun échec ne lève. */
export async function gitOk(cwd: string, args: string[], options?: GitOptions): Promise<boolean> {
  return (await gitResult(cwd, args, options)).code === 0
}

/** Les lignes non vides de la sortie ; lève `GitError` si la commande échoue. */
export async function gitLines(cwd: string, args: string[], options?: GitOptions): Promise<string[]> {
  return (await git(cwd, args, options)).split('\n').filter(Boolean)
}

/** La première ligne de la sortie, ou null si la commande échoue ou ne dit rien. */
export async function gitLine(cwd: string, args: string[], options?: GitOptions): Promise<string | null> {
  try {
    return (await git(cwd, args, options)).trim().split('\n')[0] || null
  } catch {
    return null
  }
}

let version: Promise<[major: number, minor: number] | null> | null = null

/**
 * La version de git est-elle au moins `major.minor` ? Plusieurs options n'existent que
 * depuis peu (`merge-tree --merge-base` en 2.40, `%(ahead-behind)` en 2.41), et Debian 12,
 * donc l'image Docker, en est à 2.39, comme les Command Line Tools d'Apple. Lue une fois
 * par process : la version ne change pas sans redémarrage.
 */
export async function gitVersionAtLeast(major: number, minor: number): Promise<boolean> {
  version ??= gitResult(tmpdir(), ['version']).then((result) => {
    const match = /(\d+)\.(\d+)/.exec(result.stdout)
    return match ? [Number(match[1]), Number(match[2])] : null
  })
  const found = await version
  if (!found) return false
  return found[0] > major || (found[0] === major && found[1] >= minor)
}

/**
 * L'identité git de l'utilisateur, lue sur l'hôte dans le dossier de travail (config
 * locale, globale et `includeIf` compris), en variables d'auteur et de committer. Pour un
 * agent qui commite là où le `~/.gitconfig` de l'hôte n'est pas : un bac à sable, un dev
 * container. Lue dans le dépôt plutôt qu'imposée à l'hôte, où elle écraserait l'identité
 * locale d'un autre dépôt. Rien de ce que git ne connaît pas.
 *
 * Synchrone : elle se lit au lancement d'un agent, avant que son environnement soit figé.
 */
export function gitIdentityEnv(cwd: string): Record<string, string> {
  const read = (key: string) => {
    try {
      return execFileSync('git', ['config', '--get', key], { cwd, encoding: 'utf8', timeout: 5_000, windowsHide: true }).trim()
    } catch {
      return ''
    }
  }
  const name = read('user.name')
  const email = read('user.email')
  return {
    ...(name ? { GIT_AUTHOR_NAME: name, GIT_COMMITTER_NAME: name } : {}),
    ...(email ? { GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_EMAIL: email } : {}),
  }
}
