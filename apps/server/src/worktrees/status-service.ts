import { and, eq, isNull } from 'drizzle-orm'
import { conversationPaths, conversations, projects, worktrees, type Db, type ProjectRow } from '@solera/db'
import type {
  LooseBranchDto,
  TreeCardFields,
  WorktreeKeepReason,
  WorktreeLink,
  WorktreeStatusDto,
  WorktreeStatusListDto,
} from '@solera/protocol'
import type { EventLog } from '../events/event-log.js'
import { serverLog } from '../logger.js'
import {
  UNREADABLE,
  assessWorktree,
  branchFacts,
  commitOf,
  defaultBase,
  listWorktrees,
  looseBranches,
  type BranchFacts,
  type LooseBranch,
} from './assess.js'
import { DiskUsage } from './disk-usage.js'
import { directoryGone, markWorktreeGone } from './gone.js'
import { landedPullRequests, type MergedPullRequestSource } from './landed.js'
import { treeCards } from './tree-card.js'

/**
 * Au-delà, une liste rendue est recalculée ; en deçà, elle est resservie telle quelle.
 * Court, parce que l'arbre bouge sous les sessions ; mais l'interface relit la
 * liste à chaque fin de tour, et sans ce délai chaque relecture lancerait des dizaines
 * de git.
 */
const TTL_MS = 30_000

/** Arbres jugés de front : chacun lance plusieurs git, un gros dépôt les sent passer. */
const CONCURRENCY = 3

/**
 * Délai avant de recalculer un projet de soi-même après un tour ou une action git :
 * plusieurs tours qui finissent ensemble ne coûtent qu'un calcul.
 */
const REFRESH_DELAY_MS = 5_000

type ComputedListener = (project: ProjectRow, list: WorktreeStatusListDto) => void | Promise<void>

interface CacheEntry {
  value: WorktreeStatusListDto | null
  /** Périmée par un tour ou une action git : resservie une fois, le temps de recalculer. */
  stale: boolean
  /** Calcul en cours, partagé entre les appelants qui arrivent pendant qu'il tourne. */
  pending: Promise<WorktreeStatusListDto> | null
}

/** Une liste, et la lecture des faits de ses branches qui reste à faire, s'il en reste. */
interface Computed {
  value: WorktreeStatusListDto
  details: (() => Promise<WorktreeStatusListDto>) | null
}

/**
 * Les faits des branches déjà lus, par commit de tête : ils ne dépendent que de lui et
 * de la base, qu'on retient avec eux.
 */
interface KnownFacts {
  base: string
  baseHead: string
  byHead: Map<string, BranchFacts>
}

/**
 * L'avancement des worktrees d'un projet, calculé par arbre et non par session, et
 * servi depuis un cache que la fin d'un tour, une action git ou une création de
 * worktree invalident.
 *
 * Une liste périmée est rendue tout de suite pendant que la suivante se calcule :
 * l'interface n'attend jamais un `git status` sur un dépôt de plusieurs
 * gigaoctets. Seul le tout premier appel d'un projet attend.
 */
export class WorktreeStatusService {
  private readonly cache = new Map<string, CacheEntry>()
  private readonly listeners: ComputedListener[] = []
  private readonly refreshTimers = new Map<string, NodeJS.Timeout>()
  private readonly knownFacts = new Map<string, KnownFacts>()
  private holds: { get(path: string): WorktreeKeepReason[] | undefined } | null = null

  constructor(
    private readonly db: Db,
    log: EventLog,
    /**
     * Les PR fusionnées sur la forge, qui reconnaissent un squash après que la base a
     * avancé (#126). Sans elle, ou quand la forge ne répond pas, seul le contenu juge.
     */
    private readonly mergedPullRequests?: MergedPullRequestSource,
    /** La taille des arbres, mesurée en fond : partagée par tous les projets, une mesure à la fois. */
    private readonly disk = new DiskUsage(),
  ) {
    // La fin d'un tour est le moment où l'arbre a le plus de chances d'avoir changé ;
    // une édition hors du cwd peut rattacher la session à un nouvel arbre.
    log.subscribeAll((entry) => {
      if (entry.event.type !== 'turn.completed' && entry.event.type !== 'file.edited') return
      const row = this.db
        .select({ projectId: conversations.projectId })
        .from(conversations)
        .where(eq(conversations.id, entry.conversationId))
        .get()
      // Un fil libre n'a pas de projet, donc pas d'arbre à recalculer.
      if (!row?.projectId) return
      this.invalidate(row.projectId)
      if (entry.event.type === 'turn.completed') this.scheduleRefresh(row.projectId)
    })
  }

  /**
   * Prévient après chaque calcul : c'est là qu'une fusion se voit. Avec un abonné, le
   * service recalcule aussi de lui-même après un tour ou une action git, pour qu'une
   * fusion faite par un agent soit vue sans que personne n'ait l'interface ouverte.
   */
  onComputed(listener: ComputedListener): void {
    this.listeners.push(listener)
  }

  private scheduleRefresh(projectId: string): void {
    if (this.listeners.length === 0) return
    clearTimeout(this.refreshTimers.get(projectId))
    const timer = setTimeout(() => {
      this.refreshTimers.delete(projectId)
      try {
        const project = this.db.select().from(projects).where(eq(projects.id, projectId)).get()
        if (project) void this.get(project).catch(() => undefined)
      } catch {
        // Base fermée à l'arrêt du daemon : il n'y a plus rien à recalculer.
      }
    }, REFRESH_DELAY_MS)
    timer.unref()
    this.refreshTimers.set(projectId, timer)
  }

  invalidate(projectId: string): void {
    const entry = this.cache.get(projectId)
    if (entry) entry.stale = true
  }

  /**
   * Oublie la liste au lieu de la périmer : après un arbre créé ou retiré, resservir
   * l'ancienne montrerait ce qu'on vient de supprimer, le temps du recalcul.
   */
  forget(projectId: string): void {
    this.cache.delete(projectId)
  }

  /** Invalide le projet dont le workspace ou l'un des worktrees est `cwd`. */
  invalidateForCwd(cwd: string): void {
    const project = this.db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.workspacePath, cwd))
      .get()
    if (project) {
      this.invalidate(project.id)
      return this.scheduleRefresh(project.id)
    }
    const tree = this.db
      .select({ projectId: worktrees.projectId })
      .from(worktrees)
      .where(eq(worktrees.path, cwd))
      .get()
    if (tree) {
      this.invalidate(tree.projectId)
      this.scheduleRefresh(tree.projectId)
    }
  }

  async get(project: ProjectRow): Promise<WorktreeStatusListDto> {
    const entry = this.cache.get(project.id) ?? { value: null, stale: false, pending: null }
    this.cache.set(project.id, entry)

    const current = entry.value
    if (current && !entry.stale && Date.now() - current.computedAt < TTL_MS) return current

    if (!entry.pending) {
      // Le drapeau tombe au départ du calcul : une invalidation arrivée pendant qu'il
      // tourne doit compter, elle vise un état qu'il n'a peut-être pas vu.
      entry.stale = false
      entry.pending = this.compute(project)
        .then(({ value, details }) => {
          entry.value = value
          // Les faits des branches se lisent après : la liste n'attend pas un `git log`
          // par branche. Ils remplacent la liste qu'ils complètent, si rien ne l'a
          // remplacée entre-temps.
          if (details) {
            void details().then((completed) => {
              if (entry.value === value) entry.value = completed
            })
          }
          // Hors du chemin de la réponse : un abonné lent ne retarde pas la liste.
          for (const listener of this.listeners) {
            void Promise.resolve()
              .then(() => listener(project, value))
              .catch((err: unknown) => serverLog().warn({ err }, 'worktrees : abonné en échec'))
          }
          return value
        })
        .finally(() => {
          entry.pending = null
        })
      // Servie périmée, la liste n'attend pas ce calcul : son échec ne doit pas devenir
      // un rejet que personne n'écoute, et faire tomber le daemon. Ceux qui l'attendent
      // le reçoivent quand même, par la promesse elle-même.
      entry.pending.catch((err: unknown) => serverLog().warn({ err }, 'worktrees : calcul en échec'))
    }
    // Une liste connue mais périmée part tout de suite, signalée comme telle ; le
    // calcul lancé servira la lecture suivante.
    if (current) return { ...current, fresh: false }
    return entry.pending
  }

  /**
   * Comme `get`, complétée des tailles sur disque déjà mesurées : ce que les routes de
   * la liste servent. Une taille manquante ou vieillie part en mesure, et la liste ne
   * l'attend pas ; `sizesPending` dit à l'interface de repasser.
   */
  async sized(project: ProjectRow): Promise<WorktreeStatusListDto> {
    const list = await this.get(project)
    let pending = false
    const read = (path: string) => {
      const size = this.disk.read(path)
      pending ||= size.pending
      return size.bytes
    }
    const rootSizeBytes = read(project.workspacePath)
    const trees = list.worktrees.map((tree) => {
      const keptBecause = this.holds?.get(tree.path)
      if (keptBecause) tree = { ...tree, keptBecause }
      if (tree.state !== 'missing') return { ...tree, sizeBytes: read(tree.path) }
      // Parti hors d'un nettoyage (une PR fusionnée avec sa branche, un `git worktree
      // remove`) : recréé au même chemin, il ne doit pas reprendre l'ancienne taille.
      this.disk.forget(tree.path)
      return tree
    })
    return { ...list, worktrees: trees, rootSizeBytes, sizesPending: pending }
  }

  /** Ce que le retrait automatique dit des arbres qu'il garde, servi avec la liste (#316). */
  setHolds(holds: { get(path: string): WorktreeKeepReason[] | undefined }): void {
    this.holds = holds
  }

  /** Oublie la taille d'un arbre retiré : recréé au même chemin, il se remesure. */
  forgetSize(path: string): void {
    this.disk.forget(path)
  }

  /** Comme `get`, mais attend le recalcul plutôt que de rendre une liste périmée. */
  async current(project: ProjectRow): Promise<WorktreeStatusListDto> {
    const list = await this.get(project)
    if (list.fresh) return list
    return (await this.cache.get(project.id)?.pending) ?? list
  }

  /**
   * Les branches sans arbre, jugées à l'instant et sans passer par le cache : ce que la
   * suppression en lot rejuge avant de rien toucher. La base et les branches sorties
   * dans un arbre, l'arbre principal compris, n'y sont pas ; elles sont rendues à côté.
   */
  async looseBranches(project: ProjectRow): Promise<{ base: string | null; checkedOut: Set<string>; branches: LooseBranch[] }> {
    const { entries, base, landed } = await this.read(project)
    const checkedOut = new Set(entries.flatMap((entry) => (entry.branch ? [entry.branch] : [])))
    // Une distante seule n'a pas de locale à supprimer.
    const branches = await looseBranches(project.workspacePath, base, checkedOut, landed)
    return { base, checkedOut, branches: branches.filter((branch) => !branch.remoteOnly) }
  }

  /** Ce que git et la forge disent du dépôt, avant de juger quoi que ce soit. */
  private async read(project: ProjectRow) {
    const repo = project.workspacePath
    const [entries, base, merged] = await Promise.all([
      listWorktrees(repo),
      defaultBase(repo),
      this.mergedPullRequests?.(project).catch(() => null) ?? null,
    ])
    const landed = base && merged ? landedPullRequests(merged, base) : new Map<string, never[]>()
    return { entries, base, landed }
  }

  private async compute(project: ProjectRow): Promise<Computed> {
    const repo = project.workspacePath
    const { entries, base, landed } = await this.read(project)
    const rows = this.db
      .select()
      .from(worktrees)
      .where(and(eq(worktrees.projectId, project.id), isNull(worktrees.removedAt)))
      .all()

    // Réconciliation par chemin : ce que git liste, ce que la base connaît, l'union des
    // deux. L'arbre principal n'est pas un chantier, il sort de la liste.
    type Unified = {
      id: string | null
      name: string
      path: string
      branch: string | null
      head: string | null
      prunable: boolean
    }
    const unified = new Map<string, Unified>()
    for (const entry of entries) {
      if (entry.main) continue
      unified.set(entry.path, {
        id: null,
        name: entry.branch ?? entry.head?.slice(0, 7) ?? entry.path,
        path: entry.path,
        branch: entry.branch,
        head: entry.head,
        prunable: entry.prunable,
      })
    }
    for (const row of rows) {
      const known = unified.get(row.path)
      if (known) {
        known.id = row.id
        known.name = known.branch ?? row.name
      } else {
        unified.set(row.path, { id: row.id, name: row.name, path: row.path, branch: null, head: null, prunable: true })
      }
    }

    const list = [...unified.values()]
    // Un arbre que git ne sait pas juger (gitdir cassé, objet manquant) est marqué
    // illisible, seul : il ne doit ni faire échouer la liste entière, ni la laisser
    // périmée pour toujours.
    const assessed = await mapLimited(list, CONCURRENCY, (tree) =>
      (base
        ? assessWorktree(repo, base, tree, { landed: tree.branch ? landed.get(tree.branch) : undefined })
        : assessWorktree(repo, 'HEAD', { ...tree, head: null })).catch(
        (err: unknown) => {
          serverLog().warn({ err, path: tree.path }, 'worktrees : arbre illisible')
          return UNREADABLE
        },
      ),
    )
    // Un arbre connu en base dont le dossier est parti : on le marque, pour que ses
    // conversations montrent le bandeau « worktree disparu » (carte #61). `missing` vaut
    // aussi pour une entrée que git dit prunable ; seul le constat sur le disque marque.
    list.forEach((tree, index) => {
      if (tree.id && assessed[index]?.state === 'missing' && directoryGone(tree.path)) {
        markWorktreeGone(this.db, tree.id)
      }
    })
    const paths = this.touchedPaths(project.id)
    const cardOf = treeCards(this.db, project.id)

    const result: WorktreeStatusDto[] = list.map((tree, index) => ({
      id: tree.id,
      name: tree.name,
      path: tree.path,
      branch: tree.branch,
      external: tree.id === null,
      head: tree.head,
      conversations: this.linkedConversations(tree.id, tree.path, paths),
      sizeBytes: null,
      ...cardOf.ofTree(tree),
      ...assessed[index]!,
    }))

    // Les plus urgents d'abord, puis les plus récemment actifs.
    const order = { missing: 0, unreadable: 1, dirty: 2, unmerged: 3, empty: 4, merged: 5 }
    result.sort(
      (a, b) =>
        order[a.state] - order[b.state] ||
        Math.max(b.lastEditAt ?? 0, b.lastCommitAt ?? 0) - Math.max(a.lastEditAt ?? 0, a.lastCommitAt ?? 0),
    )

    const checkedOut = new Set(entries.flatMap((entry) => (entry.branch ? [entry.branch] : [])))
    const [loose, baseHead] = await Promise.all([
      looseBranches(repo, base, checkedOut, landed).catch((err: unknown) => {
        serverLog().warn({ err }, 'worktrees : branches illisibles')
        return []
      }),
      base ? commitOf(repo, base) : null,
    ])

    // Les faits déjà lus resservent tant que ni la tête de la branche ni la base n'ont
    // bougé : en régime établi, la liste part complète.
    const known = this.knownFacts.get(project.id)
    const reusable = known && base && known.base === base && known.baseHead === baseHead ? known.byHead : new Map<string, BranchFacts>()
    const missing = base && baseHead ? loose.filter((branch) => !reusable.has(branch.head)) : []
    const value: WorktreeStatusListDto = {
      base,
      computedAt: Date.now(),
      fresh: true,
      worktrees: result,
      branches: loose.map((branch) => branchDto(branch, reusable.get(branch.head), cardOf.ofBranch(branch.name))),
      branchesPending: missing.length > 0,
      // Les tailles ne sont pas de ce calcul : `sized` les ajoute, depuis leur propre cache.
      rootSizeBytes: null,
      sizesPending: false,
    }
    if (!base || !baseHead || missing.length === 0) return { value, details: null }

    const details = async (): Promise<WorktreeStatusListDto> => {
      const read = await branchFacts(repo, base, missing).catch((err: unknown) => {
        serverLog().warn({ err }, 'worktrees : faits des branches illisibles')
        return new Map<string, BranchFacts>()
      })
      const byHead = new Map<string, BranchFacts>()
      for (const branch of loose) {
        const facts = reusable.get(branch.head) ?? read.get(branch.name)
        if (facts) byHead.set(branch.head, facts)
      }
      this.knownFacts.set(project.id, { base, baseHead, byHead })
      return { ...value, branches: loose.map((branch) => branchDto(branch, byHead.get(branch.head), cardOf.ofBranch(branch.name))), branchesPending: false }
    }
    return { value, details }
  }

  /**
   * Les chemins que les conversations du projet ont touchés, lus une fois par calcul
   * plutôt qu'une fois par arbre.
   */
  private touchedPaths(projectId: string): { id: string; path: string }[] {
    return this.db
      .select({ id: conversationPaths.conversationId, path: conversationPaths.path })
      .from(conversationPaths)
      .innerJoin(conversations, eq(conversations.id, conversationPaths.conversationId))
      .where(eq(conversations.projectId, projectId))
      .all()
  }

  /**
   * Les conversations tenues à un arbre : par leur cwd (`worktree_id`), ou parce
   * qu'elles y ont écrit (voir `conversation_paths`). Le premier lien l'emporte sur le
   * second pour une même conversation.
   */
  private linkedConversations(
    worktreeId: string | null,
    path: string,
    touched: { id: string; path: string }[],
  ): { id: string; link: WorktreeLink }[] {
    const linked = new Map<string, WorktreeLink>()

    if (worktreeId) {
      const direct = this.db
        .select({ id: conversations.id })
        .from(conversations)
        .where(eq(conversations.worktreeId, worktreeId))
        .all()
      for (const row of direct) linked.set(row.id, 'worktree')
    }

    const prefix = `${path}/`
    for (const row of touched) {
      if ((row.path === path || row.path.startsWith(prefix)) && !linked.has(row.id)) linked.set(row.id, 'edited')
    }

    return [...linked].map(([id, link]) => ({ id, link }))
  }
}

function branchDto(branch: LooseBranch, facts: BranchFacts | undefined, card: TreeCardFields): LooseBranchDto {
  return {
    ...card,
    name: branch.name,
    merged: branch.merged,
    remoteOnly: branch.remoteOnly,
    head: branch.head,
    subject: facts?.subject ?? null,
    lastCommitAt: facts?.lastCommitAt ?? null,
    ahead: facts?.ahead ?? null,
    behind: facts?.behind ?? null,
    recentCommits: facts?.recentCommits ?? [],
  }
}

async function mapLimited<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await fn(items[index]!)
    }
  })
  await Promise.all(workers)
  return results
}
