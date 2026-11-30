import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { and, eq, isNull, ne } from 'drizzle-orm'
import { worktrees, type Db, type ProjectRow, type WorktreeRow } from '@solera/db'
import { parentBranchFor } from '../cards/parent-branch.js'
import { GitError, addWorktree, listBranches, removeWorktree } from '../git.js'
import { defaultBase } from './assess.js'
import { directoryGone } from './gone.js'

const run = promisify(execFile)

/** Un fetch parle au réseau : plus long qu'un git local. */
const NETWORK_TIMEOUT_MS = 60_000

/** Le suffixe de la branche qui prend la suite d'une branche fusionnée et retirée. */
const CONTINUED = '-continued'

/** Ce qu'une recréation a fait de l'arbre, pour le dire au fil et à l'agent. */
export interface RevivedWorktree {
  path: string
  /** La branche qu'avait l'arbre avant son retrait. */
  previousBranch: string
  /** La branche extraite maintenant : la même, ou sa suite. */
  branch: string
  /** Vrai si la branche d'avant existait encore et a été reprise telle quelle. */
  reusedBranch: boolean
  /** D'où part une branche neuve ; null quand la branche d'avant est reprise. */
  base: string | null
}

/**
 * Le nom de la branche qui prend la suite de `branch` : `feat/x-continued`, puis
 * `feat/x-continued-2`… La suite d'une suite ne s'allonge pas : elle repart du nom
 * d'origine.
 */
export function continuedBranchName(branch: string, taken: ReadonlySet<string>): string {
  const root = branch.replace(new RegExp(`${CONTINUED}(-\\d+)?$`), '')
  for (let n = 1; ; n += 1) {
    const candidate = n === 1 ? `${root}${CONTINUED}` : `${root}${CONTINUED}-${n}`
    if (!taken.has(candidate)) return candidate
  }
}

async function git(repo: string, args: string[], timeout = 15_000): Promise<boolean> {
  try {
    await run('git', args, { cwd: repo, timeout })
    return true
  } catch {
    return false
  }
}

/**
 * Recrée, au même chemin, le worktree d'une conversation dont le dossier est parti
 * (carte #304).
 *
 * Le cas visé est le retrait d'un arbre fusionné, par Solera (`releaseMergedWorktrees`)
 * ou par git (`gh pr merge --delete-branch`). La session qui y vivait n'est pas finie
 * pour autant : on lui pose une question, on lui demande une suite. Le même chemin
 * plutôt qu'un neuf, parce que les CLI rangent leurs sessions par dossier (Claude sous
 * `~/.claude/projects/<cwd>`) : l'agent y retrouve la sienne sans rien recopier.
 *
 * La branche : celle d'avant si elle existe encore, puisque c'est alors seulement le
 * dossier qui manquait ; sinon une branche neuve, `<ancienne>-continued`, partie de la
 * base telle que la forge la connaît, où la fusion a eu lieu. Reprendre l'ancien nom
 * prêterait à confusion avec la PR déjà fusionnée.
 *
 * Les dépendances (`node_modules`, `target/`) ne sont pas reconstruites : c'est le poids
 * qu'on a rendu au disque, et l'agent les réinstalle s'il en a besoin.
 *
 * Rend null quand il n'y a rien à recréer : pas d'arbre, ou un arbre bien présent.
 */
export async function reviveWorktree(db: Db, project: ProjectRow, worktreeId: string): Promise<RevivedWorktree | null> {
  const row = db.select().from(worktrees).where(eq(worktrees.id, worktreeId)).get()
  if (!row || row.projectId !== project.id) return null
  if (!row.removedAt && !directoryGone(row.path)) return null

  const repo = project.workspacePath
  if (!(await git(repo, ['rev-parse', '--is-inside-work-tree']))) {
    throw new GitError(`The project folder is no longer a git repository: ${repo}.`)
  }

  // L'entrée que git garde d'un dossier disparu bloquerait `worktree add` au même chemin.
  // Celle-là seule : pas de `prune`, qui purgerait en silence les autres arbres perdus.
  await removeWorktree(repo, row.path, true).catch(() => undefined)

  const branches = new Set(await listBranches(repo).catch((): string[] => []))
  const previousBranch = row.name
  let branch = previousBranch
  let base: string | null = null
  if (!branches.has(previousBranch)) {
    // Les noms des autres arbres du projet comptent aussi : leur ligne en tient un, même
    // si leur branche a disparu.
    const rows = db
      .select({ name: worktrees.name })
      .from(worktrees)
      .where(and(eq(worktrees.projectId, project.id), ne(worktrees.id, row.id), isNull(worktrees.removedAt)))
      .all()
    branch = continuedBranchName(previousBranch, new Set([...branches, ...rows.map((r) => r.name)]))
    base = await startPoint(db, project, row)
  }

  const { reusedBranch } = await addWorktree(repo, row.path, branch, base ?? branch)

  // Une ligne retirée de même nom (une suite plus ancienne) bloquerait l'index unique.
  if (branch !== row.name) {
    db.delete(worktrees)
      .where(and(eq(worktrees.projectId, project.id), eq(worktrees.name, branch), ne(worktrees.id, row.id)))
      .run()
  }
  // La même ligne, pour que les conversations qui y tiennent par `worktreeId` suivent.
  // `createdAt` aussi : un arbre recréé est neuf, et le délai de grâce du retrait le
  // protège comme tel (`RELEASE_GRACE_MS`).
  const patch: Partial<WorktreeRow> = {
    name: branch,
    baseRef: reusedBranch ? branch : (base ?? branch),
    createdAt: Date.now(),
    removedAt: null,
  }
  db.update(worktrees).set(patch).where(eq(worktrees.id, row.id)).run()

  return { path: row.path, previousBranch, branch, reusedBranch, base: reusedBranch ? null : base }
}

/**
 * D'où part la branche de suite : la branche de la carte parente s'il y en a une (#68),
 * sinon la branche par défaut, ramenée de la forge quand il y en a une. La copie locale
 * de `main` peut avoir des dizaines de commits de retard, et la suite d'un travail
 * fusionné doit partir de cette fusion.
 */
async function startPoint(db: Db, project: ProjectRow, row: WorktreeRow): Promise<string> {
  const repo = project.workspacePath
  const parent = await parentBranchFor(db, project, row.cardId).catch(() => null)
  const base = parent ?? (await defaultBase(repo)) ?? 'HEAD'
  const local = base.replace(/^origin\//, '')
  if (
    (await git(repo, ['remote', 'get-url', 'origin'])) &&
    (await git(repo, ['fetch', '--quiet', 'origin', local], NETWORK_TIMEOUT_MS))
  ) {
    return `origin/${local}`
  }
  return base
}
