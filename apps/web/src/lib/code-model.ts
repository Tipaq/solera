import type {
  AgentKind,
  ConversationStatus,
  CardDto,
  GitSummaryDto,
  ProjectPullRequestListDto,
  PullRequestBadgeState,
  TreeCardFields,
  TreeCardSource,
  WorktreeKeepReason,
  WorktreeState,
  WorktreeStatusListDto,
} from '@solera/protocol'
import type { LiveState } from './session-state'

/**
 * Le modèle « Code » d'un projet : ses arbres (la racine et les worktrees), ce que chacun
 * attend de toi (son verdict), les branches qu'aucun arbre n'a extraites, et ce qui
 * rattache une ligne du fil à un arbre. L'Aperçu, Travail et le portefeuille le lisent.
 *
 * Pur, et sans texte : les raisons sont des identifiants que l'interface traduit
 * (`code.reason.*`). `lib/code-data.ts` l'alimente des requêtes ; les tests le lisent seul.
 *
 * Ce que le serveur ne dit pas encore (taille d'un arbre), ou pas encore lu (la date,
 * l'avance et les commits d'une branche, le temps de `branchesPending`), vaut `null` ou
 * vide : rien n'est simulé, et l'interface tait ce qu'elle ne sait pas plutôt que
 * d'inventer.
 */

const DAY = 86_400_000

/** Au-delà, un arbre ou une branche sans activité est soupçonné d'abandon. */
export const STALE_DAYS = 14

/* ------------------------------------------------------------------ les arbres */

/** Ce qu'on vient lire d'un arbre : faut-il y toucher, et que perdrait-on. */
export type TreeVerdict =
  | 'root'
  | 'waiting'
  | 'active'
  | 'review'
  | 'merged-dirty'
  | 'stale'
  | 'wip'
  | 'empty'
  | 'clean'
  | 'missing'

/** L'ordre d'affichage, et celui des pastilles de T-10.2. */
export const VERDICT_ORDER: TreeVerdict[] = ['root', 'waiting', 'active', 'review', 'merged-dirty', 'stale', 'wip', 'empty', 'clean', 'missing']

/** Une session vivante d'un arbre. */
export interface TreeSession {
  id: string
  title: string
  agent: AgentKind
  tone: LiveState
  /** Son statut, pour le mot d'une session interrompue. */
  status?: ConversationStatus
}

/**
 * La carte d'un arbre ou d'une branche, telle que le serveur la rend (#168). `source` dit
 * d'où elle vient : `name`, déduite du nom de la branche, s'affiche comme telle.
 */
export interface CodeCard {
  id: string
  number: number
  title: string
  milestone: { id: string; number: number; title: string } | null
  source: TreeCardSource
}

/** La PR d'une branche. `url` nul : une PR fusionnée que seul le statut de l'arbre connaît. */
export interface CodePr {
  number: number
  url: string | null
  state: PullRequestBadgeState
}

export interface TreeFields {
  /** Le chemin, ou `root` : stable d'une lecture à l'autre, et porté par l'adresse. */
  key: string
  root: boolean
  /** Null pour la racine et les arbres créés au shell : rien à nettoyer par Solera. */
  id: string | null
  name: string
  /** La branche extraite ; pour la racine, celle du dossier du projet, pas la base. */
  branch: string | null
  path: string
  external: boolean
  state: WorktreeState | 'root'
  /** Les sessions vivantes. */
  sessions: TreeSession[]
  /** La plus récente de toutes ses sessions, vivante ou non. */
  anySessionId: string | null
  card: CodeCard | null
  pr: CodePr | null
  ahead: number
  behind: number
  uncommitted: number
  conflicts: boolean
  unmergedCommits: boolean
  /** Null tant que le serveur ne l'a pas mesurée : la mesure se fait en fond (#166). */
  sizeBytes: number | null
  lastUsedAt: number | null
  /** Ce qui retient le retrait automatique d'un arbre fusionné, ou recréé et resté vide (#316) ; absent s'il n'y a rien. */
  keptBecause?: WorktreeKeepReason[]
}

/** Pourquoi l'arbre est encore là : une phrase de `code.reason.*`, et son compte. */
export interface VerdictReason {
  id:
    | 'root'
    | 'rootDirty'
    | 'missing'
    | 'unreadable'
    | 'waiting'
    | 'active'
    | 'mergedDirty'
    | 'clean'
    | 'review'
    | 'draft'
    | 'stale'
    | 'empty'
    | 'wip'
  /** Fichiers non commités, ou jours sans activité. */
  count?: number
}

export interface TreeRow extends TreeFields {
  verdict: TreeVerdict
  reason: VerdictReason
}

const merged = (row: TreeFields) => row.state === 'merged' || row.pr?.state === 'merged'

/** Le verdict d'un arbre : le plus urgent l'emporte, dans l'ordre de T-10.1. */
export function verdictOf(row: TreeFields, now: number): { verdict: TreeVerdict; reason: VerdictReason } {
  if (row.root) {
    return { verdict: 'root', reason: row.uncommitted > 0 ? { id: 'rootDirty', count: row.uncommitted } : { id: 'root' } }
  }
  if (row.state === 'missing' || row.state === 'unreadable') {
    return { verdict: 'missing', reason: { id: row.state } }
  }
  if (row.sessions.some((session) => session.tone !== 'working')) return { verdict: 'waiting', reason: { id: 'waiting' } }
  if (row.sessions.length > 0) return { verdict: 'active', reason: { id: 'active' } }
  if (merged(row)) {
    return row.uncommitted > 0
      ? { verdict: 'merged-dirty', reason: { id: 'mergedDirty', count: row.uncommitted } }
      : { verdict: 'clean', reason: { id: 'clean' } }
  }
  if (row.pr) return { verdict: 'review', reason: { id: row.pr.state === 'draft' ? 'draft' : 'review' } }
  const idle = row.lastUsedAt === null ? null : now - row.lastUsedAt
  if (idle !== null && idle > STALE_DAYS * DAY) {
    return { verdict: 'stale', reason: { id: 'stale', count: Math.round(idle / DAY) } }
  }
  if (row.state === 'empty') return { verdict: 'empty', reason: { id: 'empty' } }
  return { verdict: 'wip', reason: { id: 'wip' } }
}

export function sortTrees(trees: TreeRow[]): TreeRow[] {
  return [...trees].sort(
    (a, b) => VERDICT_ORDER.indexOf(a.verdict) - VERDICT_ORDER.indexOf(b.verdict) || (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0),
  )
}

/* ------------------------------------------------------------------ l'assemblage */

/** Une session du projet, telle que l'assemblage en a besoin. */
export interface CodeSession {
  id: string
  title: string
  agent: AgentKind
  worktreeId: string | null
  /** Null : au repos. */
  tone: LiveState | null
  status?: ConversationStatus
  /** Sa dernière écriture. */
  at: number
}

export interface CodeData {
  base: string | null
  trees: TreeRow[]
  branches: WorktreeStatusListDto['branches']
  /** Faux : la forge n'a pas répondu, aucune PR n'est montrée. */
  forge: boolean
}

export interface CodeSources {
  project: { workspacePath: string; git: Pick<GitSummaryDto, 'branch' | 'changedFiles'> | null }
  statuses: WorktreeStatusListDto | undefined
  pullRequests: ProjectPullRequestListDto | undefined
  cards: CardDto[]
  sessions: CodeSession[]
  now: number
}

/**
 * La carte que le serveur a rendue, complétée de son titre et de son jalon. Une carte que
 * la liste ne connaît pas encore n'est pas montrée, plutôt que montrée sans titre.
 */
function cardResolver(cards: CardDto[]) {
  const byId = new Map(cards.map((card) => [card.id, card]))
  return ({ card: ref, cardSource }: TreeCardFields): CodeCard | null => {
    const card = ref ? byId.get(ref.id) : undefined
    if (!card || !cardSource) return null
    const parent = card.parent ? byId.get(card.parent.id) : undefined
    return {
      id: card.id,
      number: card.number,
      title: card.title,
      milestone: parent ? { id: parent.id, number: parent.number, title: parent.title } : null,
      source: cardSource,
    }
  }
}

// Le même que `pullRequestFor` (`lib/pull-requests.ts`), qui vit à côté des requêtes et
// ne se charge pas hors navigateur : le modèle reste lisible par les tests.
function pullRequestOf(list: ProjectPullRequestListDto | undefined, branch: string | null) {
  if (!list?.available || !branch) return null
  return list.pullRequests.find((pr) => pr.branch === branch) ?? null
}

const latest = (values: (number | null)[]) =>
  values.reduce<number | null>((max, at) => (at !== null && (max === null || at > max) ? at : max), null)

/** Les arbres d'un projet, jugés et triés, à partir de ce que les requêtes rendent. */
export function codeDataOf({ project, statuses, pullRequests, cards, sessions, now }: CodeSources): CodeData {
  const cardOf = cardResolver(cards)

  const sessionsOf = (worktreeId: string | null) => {
    const mine = sessions.filter((entry) => entry.worktreeId === worktreeId).sort((a, b) => b.at - a.at)
    return {
      live: mine.flatMap((entry) => (entry.tone ? [{ id: entry.id, title: entry.title, agent: entry.agent, tone: entry.tone, status: entry.status }] : [])),
      latestId: mine[0]?.id ?? null,
      lastAt: mine[0]?.at ?? null,
    }
  }

  const trees: TreeRow[] = []
  const addTree = (fields: TreeFields) => trees.push({ ...fields, ...verdictOf(fields, now) })

  if (project.git) {
    const root = sessionsOf(null)
    addTree({
      key: 'root',
      root: true,
      id: null,
      name: project.git.branch,
      branch: project.git.branch,
      path: project.workspacePath,
      external: false,
      state: 'root',
      sessions: root.live,
      anySessionId: root.latestId,
      card: null,
      pr: null,
      ahead: 0,
      behind: 0,
      uncommitted: project.git.changedFiles,
      conflicts: false,
      unmergedCommits: false,
      sizeBytes: statuses?.rootSizeBytes ?? null,
      lastUsedAt: root.lastAt,
    })
  }

  for (const tree of statuses?.worktrees ?? []) {
    const mine = tree.id ? sessionsOf(tree.id) : { live: [], latestId: null, lastAt: null }
    const pr = pullRequestOf(pullRequests, tree.branch)
    addTree({
      key: tree.path,
      root: false,
      id: tree.id,
      name: tree.name,
      branch: tree.branch,
      path: tree.path,
      external: tree.external,
      state: tree.state,
      sessions: mine.live,
      anySessionId: mine.latestId,
      card: cardOf(tree),
      pr: pr
        ? { number: pr.number, url: pr.url, state: pr.state }
        : tree.mergedPullRequest !== null
          ? { number: tree.mergedPullRequest, url: null, state: 'merged' }
          : null,
      ahead: tree.ahead,
      behind: tree.behind,
      uncommitted: tree.modified + tree.untracked,
      conflicts: tree.conflicts,
      unmergedCommits: tree.unmergedCommits,
      sizeBytes: tree.sizeBytes,
      keptBecause: tree.keptBecause,
      lastUsedAt: latest([mine.lastAt, tree.lastCommitAt, tree.lastEditAt]),
    })
  }

  return {
    base: statuses?.base ?? null,
    trees: sortTrees(trees),
    branches: statuses?.branches ?? [],
    forge: pullRequests?.available ?? false,
  }
}
