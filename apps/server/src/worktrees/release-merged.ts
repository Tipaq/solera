import { execFile } from 'node:child_process'
import { relative, isAbsolute } from 'node:path'
import { promisify } from 'node:util'
import { and, eq, inArray, isNull } from 'drizzle-orm'
import { appSettings, conversations, worktrees, type Db, type ProjectRow } from '@solera/db'
import type { WorktreeStatusDto, WorktreeStatusListDto } from '@solera/protocol'
import type { WorktreeCleanup } from './cleanup.js'
import type { WorktreeStatusService } from './status-service.js'

const run = promisify(execFile)

/**
 * Un arbre plus jeune que ce délai reste : celui qu'on vient d'ouvrir sur une branche
 * déjà fusionnée, pour la relire, ou de recréer pour une session qui reprend
 * (`reviveWorktree`), ne doit pas repartir sous elle.
 */
export const RELEASE_GRACE_MS = 60 * 60 * 1000

/** La clé de `app_settings` qui date la mise en route du retrait. */
const SINCE_KEY = 'worktreeReleaseSince'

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

/**
 * Retire les worktrees dont la branche est fusionnée (carte #304).
 *
 * Un arbre fusionné ne porte plus rien que la base n'ait : `state === 'merged'` dit
 * déjà que ses commits y sont (par contenu, ou par la PR fusionnée qui les a portés, et
 * rien de plus que son commit) et qu'il n'a aucune modification à lui. Il pèse pourtant
 * son checkout et ses builds (`node_modules`, `target/` de cargo, jusqu'à 8 Go), et
 * s'accumulait par centaines.
 *
 * Le retrait est celui du nettoyage (services, terminaux, arbre, branche), à une
 * différence près : les sessions qui y vivaient restent dans leur fil, non archivées.
 * Leur prochain message recrée l'arbre au même chemin (`reviveWorktree`), et le CLI y
 * retrouve sa session.
 *
 * Laissés : les arbres créés hors de Solera ou hors de son dossier, celui de la branche
 * par défaut, ceux où une session travaille (au prochain calcul), les plus jeunes que
 * `RELEASE_GRACE_MS`, ceux d'avant la mise en route (`releaseSince`), et ceux qui gardent
 * un `.env` (`localSecrets`).
 */
export function watchMergedWorktrees(
  db: Db,
  status: WorktreeStatusService,
  cleanup: Pick<WorktreeCleanup, 'run'>,
  worktreesRoot: string,
): void {
  const inFlight = new Set<string>()
  const since = releaseSince(db, Date.now())
  status.onComputed((project, list) => {
    for (const tree of releasable(db, list, { root: worktreesRoot, since, now: Date.now() })) {
      if (inFlight.has(tree.path)) continue
      inFlight.add(tree.path)
      void release(cleanup, project, tree).finally(() => inFlight.delete(tree.path))
    }
  })
}

async function release(cleanup: Pick<WorktreeCleanup, 'run'>, project: ProjectRow, tree: WorktreeStatusDto): Promise<void> {
  try {
    const secrets = await localSecrets(tree.path)
    if (secrets.length > 0) {
      console.info(`[worktrees] ${tree.name} fusionné, gardé : il contient ${secrets.join(', ')}.`)
      return
    }
    // `run` relit l'arbre à l'instant et refuse s'il travaille : la liste a pu vieillir.
    const result = await cleanup.run(project, {
      path: tree.path,
      deleteBranch: true,
      stopServices: true,
      keepSessions: true,
      requireMerged: true,
    })
    if (result?.removed) console.info(`[worktrees] ${tree.name} retiré : branche fusionnée.`)
  } catch (err) {
    console.warn(`[worktrees] ${tree.name} fusionné, non retiré :`, err instanceof Error ? err.message : err)
  }
}

/** Exporté pour les tests : les arbres qu'un calcul d'avancement rend retirables. */
export function releasable(
  db: Db,
  list: WorktreeStatusListDto,
  { root, since, now }: { root: string; since: number; now: number },
): WorktreeStatusDto[] {
  if (!list.base) return []
  return list.worktrees.filter((tree) => {
    if (tree.state !== 'merged' || tree.id === null || tree.external) return false
    if (tree.branch === null || tree.branch === list.base) return false
    if (!inside(root, tree.path)) return false

    const row = db.select({ createdAt: worktrees.createdAt, removedAt: worktrees.removedAt }).from(worktrees).where(eq(worktrees.id, tree.id)).get()
    if (!row || row.removedAt !== null || row.createdAt < since || now - row.createdAt < RELEASE_GRACE_MS) return false

    // Une session qui travaille encore dans l'arbre, ou y écrit, n'a peut-être pas fini.
    const ids = tree.conversations.map((entry) => entry.id)
    if (ids.length === 0) return true
    return !db
      .select({ id: conversations.id })
      .from(conversations)
      .where(and(inArray(conversations.id, ids), isNull(conversations.archivedAt), inArray(conversations.status, ['running', 'awaiting_input'])))
      .get()
  })
}

/** Un fichier d'environnement : `.env`, `.env.local`, `.envrc`… */
const ENV_FILE = /(^|\/)\.env(rc|\.[^/]*)?$/

/**
 * Les fichiers d'environnement ignorés par git qu'un arbre garde (`.env`, `.env.local`,
 * `.envrc`) : des secrets ou une configuration locale que rien ne recrée. `merged` ne
 * les voit pas, git ne suivant pas ce qu'il ignore, et le retrait les emporterait. Un
 * arbre qui en a un reste, à nettoyer à la main.
 *
 * `--directory` résume un dossier ignoré en une ligne : `node_modules` ou `target/` ne
 * sont pas parcourus, et un `.env` d'un paquet installé n'y compte pas. Un arbre illisible
 * est gardé lui aussi : dans le doute, on ne retire pas.
 */
export async function localSecrets(path: string): Promise<string[]> {
  try {
    const { stdout } = await run(
      'git',
      ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'],
      { cwd: path, timeout: 15_000, maxBuffer: 16 * 1024 * 1024 },
    )
    return stdout.split('\0').filter((file) => ENV_FILE.test(file))
  } catch {
    return ['?']
  }
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}
