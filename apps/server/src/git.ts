import { spawn } from 'node:child_process'
import { readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, posix, resolve } from 'node:path'
import type { DiffFileDto, FileState, GitHeadDto } from '@solera/protocol'
import { git, GitError, gitMessage } from './git/exec.js'
import { defaultBase, listWorktrees } from './worktrees/assess.js'
import { serverLog } from './logger.js'

export { GitError } from './git/exec.js'

/**
 * Ce qui fait d'un `git diff` un patch unifié lisible par l'interface, quelle que soit la
 * configuration de l'utilisateur : une couleur forcée, un diff externe, un textconv ou
 * `diff.noprefix` donneraient un texte que ni l'écran ni `git apply` ne savent lire, et
 * `diff.relative` des chemins tantôt depuis la racine, tantôt depuis le sous-dossier.
 */
export const PATCH_FLAGS = [
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--src-prefix=a/',
  '--dst-prefix=b/',
  '--no-relative',
]

/**
 * Le sous-dossier où le projet est ouvert, avec sa barre finale (`apps/web/`) ; vide à
 * la racine du dépôt.
 */
export async function readPrefix(cwd: string): Promise<string> {
  return (await git(cwd, ['rev-parse', '--show-prefix']).catch(() => '')).trim()
}

/**
 * Un chemin que git donne depuis la racine du dépôt, ramené au dossier du projet.
 *
 * `status`, `--numstat` et les en-têtes de patch parlent depuis la racine même lancés
 * d'un sous-dossier, alors que les gestes et l'ouverture d'un fichier prennent des
 * chemins relatifs au projet. Un fichier hors du sous-dossier devient `../x`.
 */
export function fromPrefix(prefix: string, path: string): string {
  return prefix ? posix.relative(prefix, path) : path
}

/** Les chemins des en-têtes d'un patch, ramenés au dossier du projet. Voir `fromPrefix`. */
export function relativePatch(prefix: string, patch: string): string {
  if (!prefix) return patch
  const side = (marker: string, path: string) => `${marker}${fromPrefix(prefix, path)}`
  let header = false
  return patch
    .split('\n')
    .map((line) => {
      if (line.startsWith('diff --git ')) {
        header = true
        const body = line.slice('diff --git '.length)
        const at = body.indexOf(' b/')
        if (!body.startsWith('a/') || at === -1) return line
        return `diff --git ${side('a/', body.slice(2, at))} ${side('b/', body.slice(at + 3))}`
      }
      // Hors en-tête, `--- a/x` peut être une ligne retirée qui commençait par `-- a/x`.
      if (!header) return line
      if (line.startsWith('@@')) header = false
      else if (line.startsWith('--- a/')) return side('--- a/', line.slice(6))
      else if (line.startsWith('+++ b/')) return side('+++ b/', line.slice(6))
      else {
        const moved = /^(rename|copy) (from|to) (.*)$/.exec(line)
        if (moved) return `${moved[1]} ${moved[2]} ${fromPrefix(prefix, moved[3]!)}`
      }
      return line
    })
    .join('\n')
}

export interface GitStatus {
  branch: string
  isDirty: boolean
  /** Fichiers que `git status` signale, suivis ou non : « 4 non commités ». */
  changedFiles: number
  /** Lignes gagnées et perdues depuis `HEAD`, zéro quand l'arbre est propre. */
  added: number
  removed: number
}

/** `12 files changed, 40 insertions(+), 7 deletions(-)`, dont on ne garde que les deux chiffres. */
function parseShortstat(line: string): { added: number; removed: number } {
  const added = /(\d+) insertion/.exec(line)
  const removed = /(\d+) deletion/.exec(line)
  return { added: Number(added?.[1] ?? 0), removed: Number(removed?.[1] ?? 0) }
}

/**
 * Retourne null si le chemin n'est pas un dépôt git, ce qui est un cas normal :
 * un projet peut pointer sur un dossier quelconque.
 *
 * Le volume du diff part avec le reste plutôt qu'à la demande : la page Projets le
 * montre sur chaque ligne, et une seconde requête par projet rendrait la liste
 * dépendante d'autant d'allers-retours qu'elle a de lignes. `git diff HEAD` échoue
 * sur un dépôt sans commit, cas où l'on s'en tient à zéro.
 */
export async function readGitStatus(cwd: string): Promise<GitStatus | null> {
  try {
    const inside = (await git(cwd, ['rev-parse', '--is-inside-work-tree'])).trim()
    if (inside !== 'true') return null

    const [branch, porcelain, shortstat] = await Promise.all([
      git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']),
      git(cwd, ['status', '--porcelain']),
      git(cwd, ['diff', '--shortstat', 'HEAD']).catch(() => ''),
    ])

    const changedFiles = porcelain.split('\n').filter((line) => line.trim().length > 0).length
    return {
      branch: branch.trim(),
      isDirty: changedFiles > 0,
      changedFiles,
      ...parseShortstat(shortstat),
    }
  } catch {
    return null
  }
}

/**
 * La branche extraite dans un répertoire, et rien d'autre : ce que dit la pastille du
 * fil. Une ou deux commandes, contre quatre pour `readGitStatus` — elle se relit à
 * chaque fin de tour.
 *
 * Pendant un rebase, HEAD est détachée, mais la branche qu'on rebase est connue : la
 * taire laisserait croire qu'on n'est sur aucune.
 */
export async function readGitHead(cwd: string): Promise<GitHeadDto | null> {
  const branch = await git(cwd, ['symbolic-ref', '--short', '-q', 'HEAD']).then((raw) => raw.trim()).catch(() => null)
  if (branch) return { branch, detached: null, rebasing: null }
  const hash = await git(cwd, ['rev-parse', '--short', 'HEAD']).then((raw) => raw.trim()).catch(() => null)
  if (!hash) {
    // Hors dépôt, ou dépôt sans commit : `rev-parse --git-dir` les distingue.
    const repo = await git(cwd, ['rev-parse', '--git-dir']).then(() => true).catch(() => false)
    return repo ? { branch: null, detached: null, rebasing: null } : null
  }
  let rebasing: string | null = null
  for (const name of ['rebase-merge/head-name', 'rebase-apply/head-name']) {
    const path = await git(cwd, ['rev-parse', '--git-path', name]).then((raw) => raw.trim()).catch(() => null)
    const head = path ? await readFile(resolve(cwd, path), 'utf8').catch(() => null) : null
    if (head) {
      rebasing = head.trim().replace(/^refs\/heads\//, '')
      break
    }
  }
  return { branch: null, detached: hash, rebasing }
}

/** Ce qu'un dossier a d'extrait : chaque champ null quand git ne sait pas le dire. */
export interface Checkout {
  /** Null en HEAD détachée ou hors d'un dépôt. */
  branch: string | null
  /** Le commit court. */
  head: string | null
  /** Commits en avance sur la branche par défaut, et en retard sur elle. */
  ahead: number | null
  behind: number | null
  /** Fichiers modifiés ou non suivis. */
  dirtyFiles: number | null
}

/**
 * Branche, commit, écart à la base et fichiers non commités d'un dossier, sous-dossier
 * d'un arbre compris : ce qu'un service lancé là sert (`actions/served.ts`).
 */
export async function readCheckout(cwd: string): Promise<Checkout> {
  const read = (args: string[]) => git(cwd, args).then((out) => out.trim(), () => null)
  const [branch, head, status, base] = await Promise.all([
    read(['symbolic-ref', '--quiet', '--short', 'HEAD']),
    read(['rev-parse', '--short', 'HEAD']),
    read(['status', '--porcelain', '--untracked-files=all']),
    defaultBase(cwd).catch(() => null),
  ])
  const counts = base && head ? await read(['rev-list', '--left-right', '--count', `${base}...HEAD`]) : null
  const [behind = null, ahead = null] = counts ? counts.split(/\s+/).map((n) => Number(n) || 0) : []
  return {
    branch: branch || null,
    head: head || null,
    ahead,
    behind,
    // Une ligne par fichier, renommage compris ; un nom à retour à la ligne est cité.
    dirtyFiles: status === null ? null : status.split('\n').filter(Boolean).length,
  }
}

export async function listBranches(cwd: string): Promise<string[]> {
  const stdout = await git(cwd, ['branch', '--format=%(refname:short)', '--sort=-committerdate'])
  return stdout.split('\n').map((l) => l.trim()).filter(Boolean)
}

/**
 * Crée un worktree. `git worktree add` échoue si la branche existe déjà, donc on
 * bascule sur un rattachement plutôt que d'imposer un nom neuf : reprendre une branche
 * existante est un usage courant.
 */
export async function addWorktree(
  repo: string,
  path: string,
  branch: string,
  baseRef: string,
): Promise<{ reusedBranch: boolean }> {
  const branches = await listBranches(repo).catch((): string[] => [])
  const reusedBranch = branches.includes(branch)

  try {
    await git(
      repo,
      reusedBranch
        ? ['worktree', 'add', path, branch]
        : ['worktree', 'add', path, '-b', branch, baseRef],
    )
  } catch (err) {
    const message = gitMessage(err)
    // git répond « already used by worktree » : une branche ne peut être extraite que
    // dans un seul worktree à la fois. Le dire clairement évite de chercher longtemps.
    if (/already (checked out|used by worktree)/i.test(message)) {
      throw new GitError(
        `La branche « ${branch} » est déjà extraite dans un autre worktree ou dans le projet lui-même.`,
      )
    }
    throw err
  }
  return { reusedBranch }
}

/**
 * La raison du verrou que Solera pose sur un worktree dont il a réécrit les liens pour un
 * dev container (#155) : elle le distingue de celui d'une personne.
 */
export const SOLERA_WORKTREE_LOCK = 'Solera: git links rewritten for a dev container, where git may take this worktree for stale'

/**
 * Verrouille un worktree pour Solera, s'il ne l'est pas déjà : le fichier `locked` de son
 * dossier d'administration, qu'écrirait `git worktree lock`. Un verrou existant reste.
 */
export async function lockWorktreeForSolera(adminDir: string): Promise<void> {
  try {
    await writeFile(join(adminDir, 'locked'), `${SOLERA_WORKTREE_LOCK}\n`, { flag: 'wx' })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
  }
}

/**
 * Effacer un arbre, c'est effacer ses `node_modules` : des dizaines de milliers de
 * fichiers, bien plus que les 15 s d'une lecture d'état sur un disque lent ou partagé
 * (#434). Un git tué en route laisse un arbre à moitié effacé.
 */
export const WORKTREE_REMOVE_TIMEOUT_MS = 10 * 60_000

/**
 * Posé dans le dossier d'administration d'un arbre qu'un retrait forcé efface : il y
 * survit, alors que l'arbre est déjà entamé, et dit qu'il reste à finir le retrait
 * (`finishInterruptedRemovals`). Git l'emporte avec ce dossier quand le retrait aboutit.
 */
const REMOVING_MARKER = 'solera-removing'

/**
 * Retire un worktree. Le verrou que Solera y a posé (`SOLERA_WORKTREE_LOCK`) est levé
 * d'abord, et reposé si le retrait échoue ; celui qu'une personne a posé reste, et git
 * refuse alors de le retirer.
 *
 * Un retrait forcé que git n'a pas mené au bout (tué, délai dépassé) est fini ici :
 * l'arbre était condamné, et à moitié effacé il paraîtrait modifié et resterait pour
 * toujours. Si le daemon meurt avant, le marqueur le dit au passage suivant.
 */
export async function removeWorktree(
  repo: string,
  path: string,
  force: boolean,
  { timeout = WORKTREE_REMOVE_TIMEOUT_MS }: { timeout?: number } = {},
): Promise<void> {
  const ours = (await worktreeLock(repo, path)) === SOLERA_WORKTREE_LOCK
  if (ours) await git(repo, ['worktree', 'unlock', path])
  const admin = force ? await worktreeAdminDir(repo, path) : null
  if (admin) {
    await writeFile(join(admin, REMOVING_MARKER), '').catch((err: unknown) => {
      serverLog().warn({ err }, `worktrees : marqueur de retrait non posé pour ${path}, un retrait coupé ne serait pas repris`)
    })
  }
  try {
    await git(repo, ['worktree', 'remove', ...(force ? ['--force'] : []), path], { timeout })
  } catch (err) {
    // Sans code de sortie : tué au délai, mais aussi pas lancé du tout. Fini seulement si
    // aucune personne ne garde l'arbre, que git aurait respectée sans rien effacer.
    if (admin && err instanceof GitError && err.code === null && !(await heldByPerson(admin))) {
      await finishRemoval(repo, path)
      return
    }
    if (admin) await rm(join(admin, REMOVING_MARKER), { force: true }).catch(() => undefined)
    if (ours) await git(repo, ['worktree', 'lock', '--reason', SOLERA_WORKTREE_LOCK, path]).catch(() => undefined)
    throw err
  }
}

/**
 * Finit les retraits forcés interrompus du dépôt (#434) : efface ce qui reste de l'arbre,
 * puis son entrée. Rend les chemins des arbres retirés, pour que l'appelant les marque
 * disparus dans la base.
 */
export async function finishInterruptedRemovals(repo: string): Promise<string[]> {
  const finished: string[] = []
  for (const { path, admin } of await worktreeAdminDirs(repo)) {
    if (!(await stat(join(admin, REMOVING_MARKER)).then(() => true, () => false))) continue
    // Le daemon a pu mourir entre le marqueur et git : un verrou d'une personne garde l'arbre.
    if (await heldByPerson(admin)) {
      serverLog().warn(`worktrees : retrait interrompu de ${path} laissé, l'arbre est verrouillé`)
      continue
    }
    await finishRemoval(repo, path)
    finished.push(path)
  }
  return finished
}

async function finishRemoval(repo: string, path: string): Promise<void> {
  await rm(path, { recursive: true, force: true })
  // Le dossier parti, git retire l'entrée sans rien avoir à effacer. Deux `--force` :
  // le verrou de Solera, reposé par un dev container, ne doit pas la retenir.
  await git(repo, ['worktree', 'remove', '--force', '--force', path])
}

/** Vrai si l'arbre porte un verrou que Solera n'a pas posé (`SOLERA_WORKTREE_LOCK`). */
async function heldByPerson(admin: string): Promise<boolean> {
  const reason = await readFile(join(admin, 'locked'), 'utf8').catch(() => null)
  return reason !== null && reason.trim() !== SOLERA_WORKTREE_LOCK
}

/** Le dossier d'administration d'un arbre, sous `.git/worktrees/` ; null si git ne le connaît pas. */
export async function worktreeAdminDir(repo: string, path: string): Promise<string | null> {
  return (await worktreeAdminDirs(repo)).find((entry) => samePath(entry.path, path))?.admin ?? null
}

/**
 * Les arbres du dépôt et leur dossier d'administration, lus par le fichier `gitdir` de
 * chacun : il se lit encore quand l'arbre a perdu son `.git`. Relatif dans un dev
 * container (#155), d'où le `resolve` depuis le dossier d'administration.
 */
async function worktreeAdminDirs(repo: string): Promise<{ path: string; admin: string }[]> {
  const common = resolve(repo, (await git(repo, ['rev-parse', '--git-common-dir'])).trim())
  const root = join(common, 'worktrees')
  const names = await readdir(root).catch(() => [] as string[])
  const entries: { path: string; admin: string }[] = []
  for (const name of names) {
    const admin = join(root, name)
    const link = (await readFile(join(admin, 'gitdir'), 'utf8').catch(() => '')).trim()
    if (link) entries.push({ path: dirname(resolve(admin, link)), admin })
  }
  return entries
}

/**
 * La raison du verrou d'un worktree, lue depuis le dépôt : elle se lit encore quand le
 * dossier du worktree a disparu. Null s'il n'est pas verrouillé.
 */
export async function worktreeLock(repo: string, path: string): Promise<string | null> {
  return (await listWorktrees(repo)).find((entry) => samePath(entry.path, path))?.locked ?? null
}

const samePath = (a: string, b: string) =>
  process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b)

/**
 * Supprime une branche locale, par `-D` : une branche fusionnée par squash n'est pas un
 * ancêtre de la base, et `-d` la refuserait. À l'appelant de s'être assuré qu'elle ne
 * porte rien que la base n'ait déjà.
 */
export async function deleteBranch(repo: string, branch: string): Promise<void> {
  await git(repo, ['branch', '-D', '--', branch])
}

/**
 * Un clone qui n'a plus rien dit depuis ce délai est considéré perdu.
 *
 * Une inactivité plutôt qu'une durée totale : un dépôt de plusieurs gigaoctets sur une
 * ligne lente met légitimement une heure, alors qu'un clone qui ne produit plus une
 * ligne pendant cinq minutes ne reviendra pas.
 */
const CLONE_IDLE_TIMEOUT_MS = 5 * 60 * 1000

export interface CloneProgress {
  /** La phase telle que git la nomme : « Receiving objects », « Resolving deltas ». */
  phase: string
  /** Null tant que la phase en cours n'est pas chiffrée. */
  percent: number | null
}

/**
 * Erreur de clone, sous la forme que le client sait traduire.
 *
 * Le message reste en anglais, comme celui des erreurs d'API : c'est le code que
 * l'interface affiche, et le message ne sert que de repli lisible dans les logs.
 */
export class CloneError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'CloneError'
  }
}

/**
 * Reconnaît dans la sortie de git les deux échecs qui ont une cause actionnable : un
 * dépôt privé sans jeton valide, et une URL qui ne mène à rien. Le reste part avec le
 * texte brut de git, plus précis que ne le serait une reformulation.
 */
function cloneFailure(stderr: string): CloneError {
  const text = stderr.trim()

  if (/could not read Username|terminal prompts disabled|Authentication failed/i.test(text)) {
    return new CloneError('clone_auth_failed', 'Authentication failed for this repository.')
  }
  if (/Repository not found|repository '[^']*' does not exist/i.test(text)) {
    return new CloneError('clone_repo_not_found', 'Repository not found.')
  }

  const detail = text.split('\n').filter(Boolean).slice(-3).join(' ').trim()
  return new CloneError('clone_failed', detail || 'git failed without a message.')
}

/**
 * Clone un dépôt distant.
 *
 * Ne passe pas par `git()`, dont le délai est dimensionné pour des lectures d'état.
 * La progression est lue sur la sortie d'erreur, où git écrit
 * quand `--progress` est demandé, ce qu'il ne fait pas de lui-même hors terminal.
 */
export async function cloneRepository(
  url: string,
  destination: string,
  env: NodeJS.ProcessEnv,
  onProgress: (progress: CloneProgress) => void,
): Promise<void> {
  const child = spawn('git', ['clone', '--progress', '--', url, destination], {
    env: { ...process.env, ...env },
  })

  // Seules les dernières lignes servent au diagnostic, mais git en produit des milliers
  // pendant un gros clone : les garder toutes ferait grossir la mémoire pour rien.
  const tail: string[] = []
  let buffer = ''

  return new Promise<void>((resolve, reject) => {
    let idleTimer: NodeJS.Timeout

    const fail = (error: CloneError) => {
      clearTimeout(idleTimer)
      child.kill('SIGKILL')
      reject(error)
    }

    const resetIdleTimer = () => {
      clearTimeout(idleTimer)
      idleTimer = setTimeout(
        () => fail(new CloneError('clone_stalled', 'The clone stopped making progress.')),
        CLONE_IDLE_TIMEOUT_MS,
      )
    }
    resetIdleTimer()

    child.stderr.on('data', (chunk: Buffer) => {
      resetIdleTimer()
      // git sépare les mises à jour d'une même phase par des retours chariot pour
      // réécrire la ligne en place : les traiter comme des fins de ligne.
      buffer += chunk.toString()
      const lines = buffer.split(/[\r\n]/)
      buffer = lines.pop() ?? ''

      for (const line of lines) {
        const text = line.trim()
        if (!text) continue
        tail.push(text)
        if (tail.length > 20) tail.shift()

        const match = /^(.+?):\s+(\d+)%/.exec(text)
        if (match) onProgress({ phase: match[1] ?? '', percent: Number(match[2]) })
        else onProgress({ phase: text, percent: null })
      }
    })

    child.on('error', (err) =>
      fail(new CloneError('clone_failed', `git could not be started: ${err.message}`)),
    )

    child.on('close', (code) => {
      clearTimeout(idleTimer)
      if (code === 0) resolve()
      // Déjà rejeté par `fail` si c'est nous qui l'avons tué ; un second reject est ignoré.
      else reject(cloneFailure(tail.join('\n')))
    })
  })
}

/**
 * Inscrit le helper de credentials de Solera dans la configuration locale du dépôt.
 *
 * Local et non global : deux comptes de la même instance clonent chacun avec leur
 * propre identifiant de propriétaire, et une configuration globale n'en porterait qu'un.
 * Les worktrees héritent de cette configuration, qui vit dans le dépôt principal.
 *
 * Précédé d'une valeur vide, qui écarte les helpers des configurations système et
 * globale, pour la raison donnée à `credentialEnv` : le trousseau de macOS en tête.
 */
export async function setCredentialHelper(cwd: string, helper: string): Promise<void> {
  await git(cwd, ['config', '--local', '--replace-all', 'credential.helper', ''])
  await git(cwd, ['config', '--local', '--add', 'credential.helper', helper])
}

/**
 * Les helpers de credentials de la configuration locale, dans l'ordre où git les
 * interroge. Null hors dépôt ou sans aucun helper local : rien à y voir.
 */
export async function readLocalCredentialHelpers(cwd: string): Promise<string[] | null> {
  try {
    // `-z` : une valeur se termine par un octet nul, ce qui garde la valeur vide de tête.
    const raw = await git(cwd, ['config', '--local', '-z', '--get-all', 'credential.helper'])
    return raw.split('\0').slice(0, -1)
  } catch {
    return null
  }
}

/**
 * Remplace toute la liste des helpers locaux, ordre compris.
 *
 * Effacer puis tout réécrire plutôt que `--replace-all` avec un motif : c'est la seule
 * forme qui garantisse que chaque valeur reste à sa place dans la liste.
 */
export async function writeLocalCredentialHelpers(cwd: string, helpers: string[]): Promise<void> {
  await git(cwd, ['config', '--local', '--unset-all', 'credential.helper'])
  for (const helper of helpers) {
    await git(cwd, ['config', '--local', '--add', 'credential.helper', helper])
  }
}

/**
 * État de tous les fichiers du dépôt, en un seul appel.
 *
 * Les codes de `--porcelain` sont réduits à ce que montre une arborescence : savoir
 * qu'un fichier est modifié dans l'index *et* dans le répertoire de travail n'apprend
 * rien à qui regarde une liste de fichiers.
 *
 * Un appel par fichier serait ruineux dans un dossier de plusieurs centaines
 * d'entrées, et l'explorateur en déplie un niveau à la fois. `-z` sépare par octet nul,
 * seul format qui survive à un nom de fichier contenant un espace ou un guillemet.
 *
 * Retourne null hors dépôt git : un projet peut pointer sur un dossier quelconque.
 */
export async function readFileStates(cwd: string): Promise<Map<string, FileState> | null> {
  let raw: string
  let prefix: string
  try {
    const inside = (await git(cwd, ['rev-parse', '--is-inside-work-tree'])).trim()
    if (inside !== 'true') return null
    prefix = await readPrefix(cwd)
    raw = await git(cwd, [
      'status',
      '--porcelain',
      '-z',
      '--untracked-files=all',
      '--ignored=matching',
    ])
  } catch {
    return null
  }

  const states = new Map<string, FileState>()
  const fields = raw.split('\0')

  for (let i = 0; i < fields.length; i += 1) {
    const field = fields[i]
    if (!field || field.length < 4) continue

    const code = field.slice(0, 2)
    let path = field.slice(3)

    // Un renommage occupe deux champs : le nouveau nom, puis l'ancien. C'est le
    // nouveau qui existe sur le disque, donc le suivant est consommé et ignoré.
    if (code[0] === 'R' || code[0] === 'C') i += 1

    // Git remonte les dossiers entièrement ignorés comme une seule entrée terminée
    // par un séparateur : la garder telle quelle ne correspondrait à aucune entrée.
    if (path.endsWith('/')) path = path.slice(0, -1)
    // Le porcelain parle depuis la racine, l'explorateur depuis le dossier du projet.
    path = fromPrefix(prefix, path)

    if (code === '!!') states.set(path, 'ignored')
    else if (code === '??') states.set(path, 'untracked')
    else if (code.includes('D')) states.set(path, 'deleted')
    else if (code.includes('A') || code[0] === 'R' || code[0] === 'C') states.set(path, 'added')
    else states.set(path, 'modified')
  }

  return states
}

export interface WorkingDiff {
  files: DiffFileDto[]
  /** Diff unifié complet, tronqué au-delà de `MAX_DIFF_BYTES`. */
  patch: string
  truncated: boolean
}

/** Un diff de plusieurs mégaoctets ne s'affiche pas et ne se transporte pas utilement. */
export const MAX_DIFF_BYTES = 512 * 1024

/**
 * Découpe la sortie de `--numstat` en fichiers, ramenés au sous-dossier `prefix` (voir
 * `fromPrefix`). Un binaire y donne « - » au lieu d'un nombre.
 */
export function parseNumstat(numstat: string, prefix = ''): DiffFileDto[] {
  return numstat
    .split('\0')
    .flatMap((chunk) => chunk.split('\n'))
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [added, removed, path] = line.split('\t')
      return { path: path ?? '', added: Number(added) || 0, removed: Number(removed) || 0 }
    })
    .filter((file) => file.path.length > 0)
    .map((file) => ({ ...file, path: fromPrefix(prefix, file.path) }))
}

/** Les fichiers d'un `--numstat` et leur patch, borné à `MAX_DIFF_BYTES`. */
function workingDiff(numstat: string, patch: string): WorkingDiff {
  const truncated = Buffer.byteLength(patch) > MAX_DIFF_BYTES
  return { files: parseNumstat(numstat), patch: truncated ? patch.slice(0, MAX_DIFF_BYTES) : patch, truncated }
}

/**
 * Ce qu'une branche apporte depuis qu'elle a quitté la base (`base...head`), et son
 * avance et son retard sur elle : le diff « avec la base » (S6).
 *
 * Les deux références sont d'abord résolues en commits, `--end-of-options` devant : un
 * nom inconnu répond `null` plutôt qu'un message de git, et rien ne passe pour une
 * option. Le diff part ensuite sur les hashes.
 */
export async function readRangeDiff(
  cwd: string,
  base: string,
  head: string,
): Promise<(WorkingDiff & { ahead: number; behind: number }) | null> {
  const resolve = (ref: string) =>
    git(cwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]).then(
      (out) => out.trim(),
      () => null,
    )
  const [from, to] = await Promise.all([resolve(base), resolve(head)])
  if (!from || !to) return null

  const range = `${from}...${to}`
  const [numstat, patch, counts] = await Promise.all([
    git(cwd, ['diff', '--numstat', '--no-relative', range]),
    git(cwd, ['diff', '--patch', ...PATCH_FLAGS, range]),
    git(cwd, ['rev-list', '--left-right', '--count', range]),
  ])
  const [behind, ahead] = counts.trim().split(/\s+/).map(Number)
  return { ...workingDiff(numstat, patch), ahead: ahead ?? 0, behind: behind ?? 0 }
}

/**
 * Ce qu'un commit a changé, contre son premier parent.
 *
 * `-m --first-parent` pour qu'une fusion montre ce qu'elle apporte à la branche plutôt
 * que rien du tout, qui est ce que `git show` en dit par défaut.
 */
export async function readCommitDiff(cwd: string, hash: string): Promise<WorkingDiff> {
  const [numstat, patch] = await Promise.all([
    git(cwd, ['show', '--format=', '--numstat', '-m', '--first-parent', hash]),
    git(cwd, ['show', '--format=', '--patch', ...PATCH_FLAGS, '-m', '--first-parent', hash]),
  ])
  return workingDiff(numstat, patch)
}
