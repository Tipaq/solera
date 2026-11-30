import { execFile } from 'node:child_process'
import { access } from 'node:fs/promises'
import { join, relative, isAbsolute } from 'node:path'
import { promisify } from 'node:util'
import { and, eq, inArray, isNull, ne } from 'drizzle-orm'
import { appSettings, conversations, permissionRequests, sessionMessages, worktrees, type Db, type ProjectRow } from '@solera/db'
import type { WorktreeKeepReason, WorktreeState, WorktreeStatusDto, WorktreeStatusListDto } from '@solera/protocol'
import { SOLERA_WORKTREE_LOCK, worktreeLock } from '../git.js'
import { pendingRequests } from '../sessions/request-lifecycle.js'
import type { WorktreeCleanup } from './cleanup.js'
import type { WorktreeStatusService } from './status-service.js'

const run = promisify(execFile)

/**
 * Un arbre où rien n'a bougé depuis moins que ce délai reste : celui qu'on vient d'ouvrir
 * sur une branche déjà fusionnée, pour la relire, ou de recréer pour une session qui
 * reprend (`reviveWorktree`), ne doit pas repartir sous elle. Le délai court depuis la
 * création de l'arbre, le dernier mouvement de ses sessions et sa dernière modification
 * de fichier (#316).
 */
export const RELEASE_GRACE_MS = 60 * 60 * 1000

/** Un fetch parle au réseau : plus long qu'un git local. */
const NETWORK_TIMEOUT_MS = 30_000

/** La clé de `app_settings` qui date la mise en route du retrait. */
const SINCE_KEY = 'worktreeReleaseSince'

/** Les états qu'un arbre doit avoir au moment du retrait : fusionné, ou recréé et resté vide. */
const RELEASABLE_STATES: readonly WorktreeState[] = ['merged', 'empty']

/**
 * Depuis quand le retrait automatique tourne sur cette instance, posé à son premier
 * démarrage. Seuls les arbres créés depuis sont retirés seuls : ceux d'avant, parfois
 * par centaines, se retirent en une passe choisie, pas d'un coup à la mise à jour.
 */
export function releaseSince(db: Db, now: number): number {
  db.insert(appSettings).values({ key: SINCE_KEY, value: JSON.stringify(now), updatedAt: now }).onConflictDoNothing().run()
  const row = db.select({ value: appSettings.value }).from(appSettings).where(eq(appSettings.key, SINCE_KEY)).get()
  const since = row ? Number(JSON.parse(row.value)) : now
  return Number.isFinite(since) ? since : now
}

/** Ce que le retrait demande au reste du daemon, hors de la base et de git. */
export interface ReleaseGuards {
  /** Les services et processus suivis, et les terminaux ouverts, dans l'arbre. */
  occupants(path: string): Promise<{ services: string[]; terminals: number }>
  /** Les messages de l'utilisateur en file pour une conversation. */
  queued(conversationId: string): number
}

/** Les arbres gardés et pourquoi, par chemin : ce que la liste des worktrees montre. */
export class ReleaseHolds {
  private readonly byPath = new Map<string, WorktreeKeepReason[]>()

  get(path: string): WorktreeKeepReason[] | undefined {
    return this.byPath.get(path)
  }

  /** Vrai si les raisons ont changé : le log ne le dit qu'une fois. */
  set(path: string, reasons: WorktreeKeepReason[]): boolean {
    const known = this.byPath.get(path)
    if (reasons.length === 0) return this.byPath.delete(path)
    this.byPath.set(path, reasons)
    return known?.join() !== reasons.join()
  }
}

/**
 * Retire les worktrees dont la branche est fusionnée (carte #304), et ceux recréés pour
 * une session qui n'y a rien fait (#316).
 *
 * Un arbre fusionné ne porte plus rien que la base n'ait : `state === 'merged'` dit
 * déjà que ses commits y sont (par contenu, ou par la PR fusionnée qui les a portés, et
 * rien de plus que son commit) et qu'il n'a aucune modification à lui. Il pèse pourtant
 * son checkout et ses builds (`node_modules`, `target/` de cargo, jusqu'à 8 Go), et
 * s'accumulait par centaines. Un arbre recréé (`reviveWorktree`) sur une branche de suite
 * où rien n'a été commité est `empty` : une question posée à une vieille session le
 * laissait là pour toujours.
 *
 * Le retrait est celui du nettoyage (arbre, branche), à deux différences près : les
 * sessions qui y vivaient restent dans leur fil, non archivées, et ce qui tourne dans
 * l'arbre le garde au lieu d'être arrêté. Leur prochain message recrée l'arbre au même
 * chemin (`reviveWorktree`), et le CLI y retrouve sa session.
 *
 * Laissés : les arbres créés hors de Solera ou hors de son dossier, celui de la branche
 * par défaut, ceux d'avant la mise en route (`releaseSince`), et ceux où il reste du
 * travail que `merged` ne voit pas (`syncKeepReasons`, `localKeepReasons`). Ces derniers
 * le disent, dans le log du daemon et dans la liste des worktrees (`holds`).
 */
export function watchMergedWorktrees(
  db: Db,
  status: WorktreeStatusService,
  cleanup: Pick<WorktreeCleanup, 'run'>,
  worktreesRoot: string,
  guards: ReleaseGuards,
  holds: ReleaseHolds,
): void {
  const inFlight = new Set<string>()
  const since = releaseSince(db, Date.now())
  status.onComputed((project, list) => {
    const candidates = releaseCandidates(db, list, { root: worktreesRoot, since, now: Date.now() })
    // Un arbre qui n'est plus candidat (modifié depuis, par exemple) n'a plus rien à dire.
    const considered = new Set(candidates.map((entry) => entry.tree.path))
    for (const tree of list.worktrees) if (!considered.has(tree.path)) holds.set(tree.path, [])
    for (const { tree, reasons } of candidates) {
      if (reasons.length > 0) {
        hold(holds, tree, reasons)
        continue
      }
      if (inFlight.has(tree.path)) continue
      inFlight.add(tree.path)
      void release(cleanup, project, tree, list.base!, guards, holds).finally(() => inFlight.delete(tree.path))
    }
  })
}

function hold(holds: ReleaseHolds, tree: WorktreeStatusDto, reasons: WorktreeKeepReason[], detail = ''): void {
  if (holds.set(tree.path, reasons)) {
    console.info(`[worktrees] ${tree.name} ${tree.state === 'merged' ? 'fusionné' : 'recréé et vide'}, gardé : ${reasons.join(', ')}${detail}.`)
  }
}

async function release(
  cleanup: Pick<WorktreeCleanup, 'run'>,
  project: ProjectRow,
  tree: WorktreeStatusDto,
  base: string,
  guards: ReleaseGuards,
  holds: ReleaseHolds,
): Promise<void> {
  try {
    const { reasons, details } = await localKeepReasons(project.workspacePath, tree, base, guards)
    if (reasons.length > 0) {
      hold(holds, tree, reasons, details.length > 0 ? ` (${details.join(' ; ')})` : '')
      return
    }
    holds.set(tree.path, [])
    // `run` relit l'arbre à l'instant et refuse s'il travaille, a changé d'état, ou si
    // quelque chose s'y est lancé : la liste a pu vieillir.
    const result = await cleanup.run(project, {
      path: tree.path,
      deleteBranch: true,
      stopServices: false,
      keepSessions: true,
      requireStates: RELEASABLE_STATES,
      requireVacant: true,
    })
    if (result?.removed) {
      console.info(`[worktrees] ${tree.name} retiré : ${tree.state === 'merged' ? 'branche fusionnée' : 'arbre recréé resté vide'}.`)
    }
  } catch (err) {
    console.warn(`[worktrees] ${tree.name} non retiré :`, err instanceof Error ? err.message : err)
  }
}

/** Un arbre que le retrait considère, et ce qui, dans la base, le retient déjà. */
export interface ReleaseCandidate {
  tree: WorktreeStatusDto
  reasons: WorktreeKeepReason[]
}

/**
 * Les arbres que le retrait considère : fusionnés, ou recréés et vides, créés par Solera
 * dans son dossier depuis la mise en route. Avec ce que la base dit déjà du travail qui
 * y reste ; git et le reste du daemon sont lus ensuite, arbre par arbre.
 */
export function releaseCandidates(
  db: Db,
  list: WorktreeStatusListDto,
  { root, since, now }: { root: string; since: number; now: number },
): ReleaseCandidate[] {
  if (!list.base) return []
  const candidates: ReleaseCandidate[] = []
  for (const tree of list.worktrees) {
    if (!RELEASABLE_STATES.includes(tree.state) || tree.id === null || tree.external) continue
    if (tree.branch === null || tree.branch === list.base) continue
    if (!inside(root, tree.path)) continue

    const row = db
      .select({ createdAt: worktrees.createdAt, removedAt: worktrees.removedAt, revivedAt: worktrees.revivedAt })
      .from(worktrees)
      .where(eq(worktrees.id, tree.id))
      .get()
    if (!row || row.removedAt !== null || row.createdAt < since) continue
    // Un arbre vide créé normalement vient peut-être d'être ouvert pour travailler.
    if (tree.state === 'empty' && row.revivedAt === null) continue

    candidates.push({ tree, reasons: syncKeepReasons(db, tree, row.createdAt, now) })
  }
  return candidates
}

/** Exporté pour les tests : les arbres que le retrait prendrait, à ce que la base en dit. */
export function releasable(
  db: Db,
  list: WorktreeStatusListDto,
  options: { root: string; since: number; now: number },
): WorktreeStatusDto[] {
  return releaseCandidates(db, list, options).filter((entry) => entry.reasons.length === 0).map((entry) => entry.tree)
}

/**
 * Ce que la base dit du travail qui reste dans l'arbre : ses sessions, qu'elles y vivent
 * ou y écrivent. Une session qui travaille, a bougé depuis moins que le délai de grâce,
 * garde un travail de fond, un message à recevoir ou une demande qui attend un clic n'a
 * peut-être pas fini.
 */
function syncKeepReasons(db: Db, tree: WorktreeStatusDto, createdAt: number, now: number): WorktreeKeepReason[] {
  const reasons: WorktreeKeepReason[] = []
  const ids = tree.conversations.map((entry) => entry.id)
  const rows = ids.length
    ? db
        .select({
          id: conversations.id,
          status: conversations.status,
          updatedAt: conversations.updatedAt,
          archivedAt: conversations.archivedAt,
          backgroundCount: conversations.backgroundCount,
          loopCount: conversations.loopCount,
        })
        .from(conversations)
        .where(inArray(conversations.id, ids))
        .all()
    : []
  const open = rows.filter((row) => row.archivedAt === null)
  const openIds = open.map((row) => row.id)

  // Les sessions archivées comptent dans l'activité aussi : archiver ne vaut pas avoir fini.
  const lastActivity = Math.max(createdAt, tree.lastEditAt ?? 0, ...rows.map((row) => row.updatedAt))
  if (now - lastActivity < RELEASE_GRACE_MS || open.some((row) => row.status === 'running' || row.status === 'awaiting_input')) {
    reasons.push('recent')
  }
  if (open.some((row) => row.backgroundCount > 0 || row.loopCount > 0)) reasons.push('background')
  if (openIds.length > 0) {
    const held = db
      .select({ id: sessionMessages.id })
      .from(sessionMessages)
      .where(
        and(
          inArray(sessionMessages.toConversationId, openIds),
          isNull(sessionMessages.deliveredAt),
          isNull(sessionMessages.deliveredVia),
          // Un compte rendu n'est remis que pendant un tour : il attendrait pour toujours.
          ne(sessionMessages.kind, 'outcome'),
        ),
      )
      .get()
    if (held) reasons.push('queued')

    const permission = db
      .select({ id: permissionRequests.id })
      .from(permissionRequests)
      .where(and(inArray(permissionRequests.conversationId, openIds), eq(permissionRequests.status, 'pending')))
      .get()
    if (permission || pendingRequests(db, openIds).size > 0) reasons.push('pending-requests')
  }
  return reasons
}

/**
 * Ce que git et le daemon disent du travail qui reste dans l'arbre, et que `merged` ne
 * voit pas : une opération git en cours, un stash, des commits poussés d'ailleurs, des
 * fichiers ignorés, un service ou un terminal, un verrou, un message en file. Le détail
 * va dans le log du daemon.
 *
 * Le fetch de la branche, seul à parler au réseau, ne part que si rien d'autre ne garde
 * l'arbre. Dans le doute, une lecture qui échoue garde l'arbre.
 */
export async function localKeepReasons(
  repo: string,
  tree: WorktreeStatusDto,
  base: string,
  guards: ReleaseGuards,
): Promise<{ reasons: WorktreeKeepReason[]; details: string[] }> {
  const reasons: WorktreeKeepReason[] = []
  const details: string[] = []
  const branch = tree.branch!

  const [operation, stashed, files, lock, occupants] = await Promise.all([
    gitOperation(tree.path),
    stashesOf(repo, branch),
    keptIgnoredFiles(tree.path),
    worktreeLock(repo, tree.path).catch(() => '?'),
    guards.occupants(tree.path),
  ])
  if (operation) {
    reasons.push('git-operation')
    details.push(operation)
  }
  if (stashed > 0) reasons.push('stash')
  if (files.length > 0) {
    reasons.push('ignored-files')
    details.push(files.slice(0, 5).join(', ') + (files.length > 5 ? '…' : ''))
  }
  if (occupants.services.length > 0) {
    reasons.push('services')
    details.push(occupants.services.join(', '))
  }
  if (occupants.terminals > 0) reasons.push('terminals')
  if (lock !== null && lock !== SOLERA_WORKTREE_LOCK) {
    reasons.push('locked')
    if (lock) details.push(`verrou : ${lock}`)
  }
  if (tree.conversations.some((entry) => guards.queued(entry.id) > 0)) reasons.push('queued')

  if (reasons.length === 0 && (await remoteAhead(repo, branch, base)) > 0) reasons.push('remote-ahead')
  return { reasons, details }
}

/** Les traces qu'une opération git en cours laisse dans le gitdir de l'arbre. */
const OPERATIONS: [file: string, name: string][] = [
  ['rebase-merge', 'rebase'],
  ['rebase-apply', 'rebase'],
  ['MERGE_HEAD', 'merge'],
  ['CHERRY_PICK_HEAD', 'cherry-pick'],
  ['REVERT_HEAD', 'revert'],
  ['sequencer', 'cherry-pick'],
  ['BISECT_LOG', 'bisect'],
]

/**
 * L'opération git en cours dans l'arbre, s'il y en a une : rebase, merge, cherry-pick,
 * revert ou bisect. Son état vit dans le gitdir de l'arbre (`.git/worktrees/<nom>`),
 * et partirait avec lui. Un gitdir illisible compte comme une opération : on garde.
 */
export async function gitOperation(path: string): Promise<string | null> {
  let gitDir: string
  try {
    gitDir = (await run('git', ['rev-parse', '--absolute-git-dir'], { cwd: path, timeout: 15_000 })).stdout.trim()
  } catch {
    return '?'
  }
  for (const [file, name] of OPERATIONS) {
    if (await access(join(gitDir, file)).then(() => true, () => false)) return name
  }
  return null
}

/**
 * Les entrées du stash faites sur la branche : « WIP on <branche>: » ou « On <branche>: ».
 * Le stash est partagé entre tous les worktrees, mais une entrée faite ici a été mise de
 * côté pour cet arbre, et quelqu'un compte la reprendre. Illisible, il garde l'arbre.
 */
export async function stashesOf(repo: string, branch: string): Promise<number> {
  try {
    const { stdout } = await run('git', ['stash', 'list', '--format=%gs'], { cwd: repo, timeout: 15_000, maxBuffer: 4 * 1024 * 1024 })
    return stdout
      .split('\n')
      .filter((line) => line.startsWith(`WIP on ${branch}: `) || line.startsWith(`On ${branch}: `)).length
  } catch {
    return 1
  }
}

/**
 * Les commits de `origin/<branche>` que ni la branche locale ni la base n'ont : poussés
 * d'ailleurs, d'un autre poste ou par un agent distant. La branche distante est relue
 * d'abord ; sans réseau, la dernière lecture fait foi. Sans branche distante, rien.
 */
export async function remoteAhead(repo: string, branch: string, base: string): Promise<number> {
  const remote = `refs/remotes/origin/${branch}`
  await run('git', ['fetch', '--quiet', '--no-tags', 'origin', `+refs/heads/${branch}:${remote}`], {
    cwd: repo,
    timeout: NETWORK_TIMEOUT_MS,
  }).catch(() => undefined)
  try {
    await run('git', ['rev-parse', '--verify', '--quiet', remote], { cwd: repo, timeout: 15_000 })
  } catch {
    return 0
  }
  try {
    const { stdout } = await run('git', ['rev-list', '--count', remote, '--not', `refs/heads/${branch}`, base, '--'], {
      cwd: repo,
      timeout: 15_000,
    })
    return Number(stdout.trim()) || 0
  } catch {
    return 1
  }
}

/**
 * Les dossiers ignorés qu'un install ou un build recrée : leur perte ne coûte que du
 * temps. Tout autre fichier ignoré garde l'arbre (`keptIgnoredFiles`).
 */
const REGENERABLE_DIRS = new Set([
  // JavaScript
  'node_modules', 'bower_components', 'jspm_packages', '.pnpm-store', '.yarn', '.npm',
  'dist', 'build', 'out', '.output', 'storybook-static',
  '.turbo', '.next', '.nuxt', '.svelte-kit', '.astro', '.vite', '.parcel-cache', '.cache',
  '.angular', '.expo', '.docusaurus', '.vercel', '.nx',
  'coverage', '.nyc_output',
  // Rust, JVM, Dart, Apple
  'target', '.gradle', '.dart_tool', 'DerivedData', 'Pods',
  // Python
  '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox', '.nox', '.venv', 'venv', '.eggs',
  // PHP, Go
  'vendor',
])

/** Les fichiers ignorés qu'un outil réécrit à chaque passage. */
const REGENERABLE_FILE = /(^|\/)(\.DS_Store|Thumbs\.db|\.eslintcache|\.stylelintcache|[^/]+\.tsbuildinfo|[^/]+\.py[co]|(npm-debug|yarn-error|pnpm-debug)\.log[^/]*)$/

/** Un dossier `*.egg-info` de Python : régénéré lui aussi. */
const EGG_INFO = /\.egg-info$/

function regenerable(entry: string): boolean {
  const segments = entry.replace(/\/$/, '').split('/')
  if (segments.some((segment) => REGENERABLE_DIRS.has(segment) || EGG_INFO.test(segment))) return true
  return REGENERABLE_FILE.test(entry)
}

/**
 * Les fichiers ignorés par git qu'un arbre garde et que rien ne recrée : un `.env`, une
 * base locale (`*.sqlite`, `*.db`), des notes, des captures, une configuration locale.
 * `merged` ne les voit pas, git ne suivant pas ce qu'il ignore, et le retrait les
 * emporterait. Un arbre qui en a garde son dossier, à nettoyer à la main. Seuls les
 * dossiers qu'un install ou un build recrée (`REGENERABLE_DIRS`) ne comptent pas.
 *
 * `--ignored=matching` résume un dossier ignoré par un motif en une ligne, terminée par
 * `/` : `node_modules` ou `target/` ne sont pas parcourus, et un `.env` d'un paquet
 * installé n'y compte pas. Un dossier ignoré d'un autre nom compte entier. (`ls-files
 * --directory` résumait aussi un dossier non suivi qui ne contient que de l'ignoré, un
 * `__pycache__` gardant alors son parent.) Un arbre illisible est gardé lui aussi : dans
 * le doute, on ne retire pas.
 */
export async function keptIgnoredFiles(path: string): Promise<string[]> {
  try {
    const { stdout } = await run(
      'git',
      ['status', '--porcelain', '-z', '--ignored=matching', '--untracked-files=normal'],
      { cwd: path, timeout: 15_000, maxBuffer: 16 * 1024 * 1024 },
    )
    return stdout
      .split('\0')
      .filter((entry) => entry.startsWith('!! '))
      .map((entry) => entry.slice(3))
      .filter((entry) => !regenerable(entry))
  } catch {
    return ['?']
  }
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}
