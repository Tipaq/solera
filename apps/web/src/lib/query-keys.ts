import type { AgentKind } from '@solera/protocol'

/** Un segment de clé : un identifiant, ou rien tant qu'il n'est pas connu. */
type Part = string | null | undefined

/** Les familles que la vue Git lit pour une portée ; les clés de `queryKeys.git` en partent. */
const GIT_OVERVIEW = ['git-graph', 'git-refs', 'git-state', 'git-stashes']
const GIT_READS = [...GIT_OVERVIEW, 'git-conflicts', 'git-rebase-plan', 'git-file-history', 'git-blame']

/**
 * Les clés du cache de react-query, en un seul endroit.
 *
 * Une clé lue ici et invalidée là doit s'écrire pareil des deux côtés : écrite à la main,
 * une coquille ne casse rien à la compilation, elle laisse juste un écran sur une donnée
 * périmée. Chaque famille a donc sa racine (`all`), que l'on invalide pour toutes ses
 * variantes, et ses clés précises, qui commencent toujours par la racine.
 *
 * Les clés propres à un seul module, jamais invalidées d'ailleurs (les comptes d'un CLI,
 * les jetons d'API…), restent à côté de leur requête.
 */
export const queryKeys = {
  me: ['auth', 'me'],
  instance: ['system', 'instance'],
  userSettings: ['user-settings'],

  projects: {
    all: ['projects'],
    /** Les projets archivés, sous `projects` : ce qui invalide la liste les relit aussi. */
    archived: ['projects', 'archived'],
    environments: (projectId: Part) => ['projects', projectId, 'environments'],
    devcontainer: (projectId: Part) => ['projects', projectId, 'devcontainer'],
    prototypes: (projectId: Part) => ['projects', projectId, 'prototypes'],
  },
  clone: (id: Part) => ['clone', id],

  conversations: {
    all: ['conversations'],
    /** `null` : les fils libres. */
    ofProject: (projectId: Part) => ['conversations', projectId],
    /** Tous les fils visibles, tous projets confondus. */
    everywhere: ['conversations', 'all'],
  },
  conversation: {
    all: ['conversation'],
    one: (id: Part) => ['conversation', id],
    handoff: (id: Part) => ['conversation', id, 'handoff'],
  },
  /** Sans projet, la clé de tous : un fil dont on ignore le projet les fait tous relire. */
  projectBackground: (projectId?: Part) =>
    projectId ? ['project-background', projectId] : ['project-background'],
  teammates: (conversationId?: Part) => (conversationId ? ['teammates', conversationId] : ['teammates']),
  gitHead: (conversationId: Part) => ['git-head', conversationId],
  toolOutput: (conversationId: Part, toolCallId: Part) => ['tool-output', conversationId, toolCallId],
  eventBody: (conversationId: Part, seq?: number, field?: Part, block?: number) =>
    ['event-body', conversationId, seq, field, block],
  checkpointDiff: (conversationId: Part, key: Part, path: Part) =>
    ['checkpoint-diff', conversationId, key, path],
  prompts: {
    all: ['prompts'],
    /** `path` est l'adresse lue ; `signature`, l'état des fils qui la fait relire. */
    at: (path: Part, signature: Part) => ['prompts', path, signature],
  },

  cards: {
    all: ['cards'],
    ofProject: (projectId: Part) => ['cards', projectId],
  },
  cardNotes: (cardId: Part) => ['card-notes', cardId],
  cardAttachments: (cardId: Part) => ['card-attachments', cardId],
  cardRefinement: (cardId: Part) => ['card-refinement', cardId],
  cardIssueComments: (cardId: Part) => ['card-issue-comments', cardId],
  cardMentions: (projectId: Part, query: Part) => ['card-mentions', projectId, query],
  cardSearch: (query: Part) => ['card-search', query],

  worktrees: (projectId: Part) => ['worktrees', projectId],
  worktreeStatus: {
    all: ['worktree-status'],
    ofProject: (projectId: Part) => ['worktree-status', projectId],
  },
  branches: {
    all: ['branches'],
    ofProject: (projectId: Part) => ['branches', projectId],
  },
  pullRequests: {
    all: ['pull-requests'],
    ofProject: (projectId: Part) => ['pull-requests', projectId],
  },
  claudeSessions: (projectId: Part) => ['claude-sessions', projectId],
  projectCommands: (projectId: Part, agent: AgentKind, worktreeId: Part) =>
    ['project-commands', projectId, agent, worktreeId],
  files: (projectId: Part, worktreeId: Part, query: Part) =>
    ['files', projectId, worktreeId, query],

  /** L'arborescence d'un espace de travail, et la recherche de noms dedans. */
  tree: {
    all: ['tree'],
    ofScope: (scope: Part) => ['tree', scope],
    dir: (scope: Part, path: Part) => ['tree', scope, path],
  },
  treeSearch: {
    ofScope: (scope: Part) => ['tree-search', scope],
    query: (scope: Part, query: Part) => ['tree-search', scope, query],
  },
  contentSearch: (scope: Part, criteria: unknown) => ['content-search', scope, criteria],
  fs: {
    all: ['fs'],
    listing: (path: Part, showHidden: boolean) => ['fs', path, showHidden],
  },

  git: {
    state: (scope: Part) => ['git-state', scope],
    graph: (scope: Part, search: Part) => ['git-graph', scope, search],
    refs: (scope: Part) => ['git-refs', scope],
    commit: (scope: Part, hash: Part) => ['git-commit', scope, hash],
    commitTurn: (scope: Part, hash: Part) => ['git-commit-turn', scope, hash],
    stashes: (scope: Part) => ['git-stashes', scope],
    conflicts: (scope: Part) => ['git-conflicts', scope],
    rebasePlan: (scope: Part, onto: Part) => ['git-rebase-plan', scope, onto],
    fileHistory: (scope: Part, path: Part) => ['git-file-history', scope, path],
    blame: (scope: Part, path: Part) => ['git-blame', scope, path],
    /** Ce que l'en-tête de la vue lit dès l'ouverture : graphe, références, état, remises. */
    overview: (scope: Part) => GIT_OVERVIEW.map((family) => [family, scope]),
    /** Toutes les lectures de la vue : un geste les périme ensemble. */
    reads: (scope: Part) => GIT_READS.map((family) => [family, scope]),
    /** Les mêmes, pour toutes les portées : un geste qui touche le disque sans dire lequel. */
    allReads: GIT_READS.map((family) => [family]),
  },
  gitRepos: {
    all: ['git-repos'],
    search: (host: Part, query: Part) => ['git-repos', host, query],
  },

  services: {
    all: ['services'],
    environmentLog: (id: Part) => ['services', 'environment-log', id],
  },
  schedules: ['schedules'],
  actions: {
    all: ['actions'],
    runs: (actionId: Part) => ['actions', actionId, 'runs'],
    suggestions: (projectId: Part) => ['actions', 'suggestions', projectId],
  },
  terminals: (projectId: Part) => ['terminals', projectId],
  /** Sous leur propre racine : une invalidation des fils ne doit pas relancer leur relevé. */
  ports: (owner: 'project' | 'conversation', id: Part) => ['ports', owner, id],

  awaiting: ['awaiting'],
  decisions: ['decisions'],
  decision: {
    all: ['decision'],
    one: (id: Part) => ['decision', id],
  },
  awaitingRequest: (id: Part) => ['awaiting-request', id],

  agents: {
    availability: ['agents', 'availability'],
    auth: ['agents', 'auth'],
    models: (agent: AgentKind) => ['agents', agent, 'models'],
  },
  usage: {
    all: ['usage'],
    peek: ['usage', 'peek'],
    of: (agent: AgentKind, account: Part) => ['usage', agent, account],
  },
  skillLibrary: ['skill-library'],

  journal: (scope: Part, days: number) => ['journal', scope, days],
  search: (query: Part) => ['search', query],
  palette: {
    catalog: ['palette', 'catalog'],
    files: (query: Part, conversationId: Part) => ['palette', 'files', query, conversationId],
    content: (query: Part, scope: Part, conversationId: Part, projectId: Part) => ['palette', 'content', query, scope, conversationId, projectId],
  },
  webPage: {
    ofUrl: (url: Part) => ['web-page', url],
    view: (url: Part, frame: boolean) => ['web-page', url, frame ? 'frame' : 'reader'],
  },
  artifactText: (id: Part) => ['artifact-text', id],
  mermaid: (code: Part) => ['mermaid', code],
  pushTest: (id: Part) => ['push-test', id],
}
