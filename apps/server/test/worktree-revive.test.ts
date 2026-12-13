import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { eq } from 'drizzle-orm'
import {
  agentRequests,
  conversations,
  openDatabase,
  permissionRequests,
  sessionMessages,
  projects,
  runMigrations,
  users,
  worktrees,
  type ConversationRow,
} from '@solera/db'
import { DEFAULT_CLAUDE_CONFIG, type WorktreeStatusDto, type WorktreeStatusListDto } from '@solera/protocol'
import type { AgentRegistry } from '../src/agents/registry.js'
import type { Config } from '../src/config.js'
import { EventLog } from '../src/events/event-log.js'
import type { SecretStore } from '../src/secrets/store.js'
import { SessionManager } from '../src/sessions/session-manager.js'
import {
  RELEASE_GRACE_MS,
  gitOperation,
  keptIgnoredFiles,
  forgetRemoteReads,
  gitActivity,
  localKeepReasons,
  releasable,
  releaseCandidates,
  releaseSince,
  remoteAhead,
  stashesOf,
  type ReleaseGuards,
} from '../src/worktrees/release-merged.js'
import { SOLERA_WORKTREE_LOCK } from '../src/git.js'
import { continuedBranchName, reviveWorktree } from '../src/worktrees/revive.js'

/**
 * Un worktree retiré après sa fusion, recréé au même chemin pour la session qui y
 * vivait (carte #304), et le filtre qui décide quels arbres fusionnés partent.
 */

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
}
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim()

async function harness(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'solera-worktree-revive-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { db, sqlite } = openDatabase(join(dir, 'test.sqlite'))
  runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
  t.after(() => sqlite.close())

  const workspace = join(dir, 'project')
  await mkdir(workspace)
  git(workspace, 'init', '-q', '-b', 'main')
  await writeFile(join(workspace, 'README.md'), 'un\n')
  git(workspace, 'add', '.')
  git(workspace, 'commit', '-q', '-m', 'init')

  const worktreePath = join(dir, 'worktrees', 'project', 'feat__familles')
  git(workspace, 'worktree', 'add', '-q', worktreePath, '-b', 'feat/familles')
  await writeFile(join(worktreePath, 'familles.txt'), 'livré\n')
  git(worktreePath, 'add', '.')
  git(worktreePath, 'commit', '-q', '-m', 'familles')

  db.insert(users).values({ id: 'owner', username: 'owner', displayName: 'owner', passwordHash: '', createdAt: 1 }).run()
  db.insert(projects).values({ id: 'project', name: 'project', workspacePath: workspace, ownerId: 'owner', visibility: 'private', createdAt: 1 }).run()
  db.insert(worktrees).values({
    id: 'wt', projectId: 'project', name: 'feat/familles', path: worktreePath,
    baseRef: 'main', createdBy: 'owner', createdAt: 1, removedAt: null,
  }).run()
  db.insert(conversations).values({
    id: 'conv', projectId: 'project', worktreeId: 'wt', cardId: null, userId: 'owner', title: 'conv',
    titleSetByUser: false, agent: 'claude', agentSessionId: 'native', forkedFromId: null,
    handoffFromId: null, createdByTokenId: null, originLabel: null, scheduleId: null,
    config: JSON.stringify(DEFAULT_CLAUDE_CONFIG), status: 'idle',
    backgroundCount: 0, loopCount: 0, lastSeq: 0, lastNotableSeq: 0, turnCount: 0,
    journalBytes: 0, contextUsedTokens: null, contextMaxTokens: null, model: null,
    costUsd: 0, inputTokens: 0, outputTokens: 0, pinned: false, position: 0,
    archivedAt: null, createdAt: 1, updatedAt: 1,
  } as ConversationRow).run()

  const project = db.select().from(projects).where(eq(projects.id, 'project')).get()!
  const tree = () => db.select().from(worktrees).where(eq(worktrees.id, 'wt')).get()!

  /** Ce que fait le retrait d'un arbre fusionné : le dossier, la branche, la ligne marquée. */
  const release = (keepBranch = false) => {
    git(workspace, 'worktree', 'remove', '--force', worktreePath)
    if (!keepBranch) git(workspace, 'branch', '-D', 'feat/familles')
    db.update(worktrees).set({ removedAt: 2 }).where(eq(worktrees.id, 'wt')).run()
  }

  return { db, dir, workspace, worktreePath, project, tree, release }
}

test('la branche de suite prend un suffixe libre, et la suite d\'une suite repart du nom d\'origine', () => {
  assert.equal(continuedBranchName('feat/x', new Set()), 'feat/x-continued')
  assert.equal(continuedBranchName('feat/x', new Set(['feat/x-continued'])), 'feat/x-continued-2')
  assert.equal(continuedBranchName('feat/x-continued', new Set(['feat/x-continued'])), 'feat/x-continued-2')
  assert.equal(continuedBranchName('feat/x-continued-2', new Set(['feat/x-continued', 'feat/x-continued-2'])), 'feat/x-continued-3')
})

test('un arbre fusionné et retiré est recréé au même chemin, sur une branche de suite partie de la base', async (t) => {
  const h = await harness(t)
  git(h.workspace, 'merge', '-q', '--squash', 'feat/familles')
  git(h.workspace, 'commit', '-q', '-m', 'squash')
  h.release()

  const revived = await reviveWorktree(h.db, h.project, 'wt')

  assert.deepEqual(revived, {
    path: h.worktreePath, previousBranch: 'feat/familles', branch: 'feat/familles-continued', reusedBranch: false, base: 'main',
  })
  assert.equal(git(h.worktreePath, 'branch', '--show-current'), 'feat/familles-continued')
  assert.equal(git(h.worktreePath, 'rev-parse', 'HEAD'), git(h.workspace, 'rev-parse', 'main'))
  // Le travail livré est là, par la base.
  assert.ok(existsSync(join(h.worktreePath, 'familles.txt')))
  const row = h.tree()
  assert.equal(row.name, 'feat/familles-continued')
  assert.equal(row.removedAt, null)
  assert.ok(row.createdAt > 1)
  // Marqué recréé : resté vide, il repartira comme un arbre fusionné (#316).
  assert.equal(row.revivedAt, row.createdAt)
})

test('un dossier parti avec sa branche encore là reprend cette branche, telle quelle', async (t) => {
  const h = await harness(t)
  const head = git(h.worktreePath, 'rev-parse', 'HEAD')
  h.release(true)

  const revived = await reviveWorktree(h.db, h.project, 'wt')

  assert.equal(revived?.branch, 'feat/familles')
  assert.equal(revived?.reusedBranch, true)
  assert.equal(git(h.worktreePath, 'rev-parse', 'HEAD'), head)
  assert.equal(h.tree().name, 'feat/familles')
})

test('un dossier emporté par git, sans `removedAt`, est recréé aussi', async (t) => {
  const h = await harness(t)
  await rm(h.worktreePath, { recursive: true })
  git(h.workspace, 'worktree', 'prune')
  git(h.workspace, 'branch', '-D', 'feat/familles')

  const revived = await reviveWorktree(h.db, h.project, 'wt')
  assert.equal(revived?.branch, 'feat/familles-continued')
  assert.ok(existsSync(join(h.worktreePath, 'README.md')))
})

test('une ligne retirée qui porte déjà le nom de suite est gardée : la suite prend le suivant', async (t) => {
  const h = await harness(t)
  h.db.insert(worktrees).values({
    id: 'old', projectId: 'project', name: 'feat/familles-continued', path: join(h.dir, 'worktrees', 'project', 'vieux'),
    baseRef: 'main', createdBy: 'owner', createdAt: 1, removedAt: 3,
  }).run()
  h.release()

  const revived = await reviveWorktree(h.db, h.project, 'wt')
  assert.equal(revived?.branch, 'feat/familles-continued-2')
  assert.ok(h.db.select().from(worktrees).where(eq(worktrees.id, 'old')).get(), 'la ligne retirée reste')
})

test('un arbre bien présent n\'est pas touché', async (t) => {
  const h = await harness(t)
  assert.equal(await reviveWorktree(h.db, h.project, 'wt'), null)
  assert.equal(git(h.worktreePath, 'branch', '--show-current'), 'feat/familles')
})

test('le premier message d\'une session dont l\'arbre a été retiré le recrée, puis lance son CLI', async (t) => {
  const h = await harness(t)
  h.release()
  const conv = h.db.select().from(conversations).where(eq(conversations.id, 'conv')).get()!
  h.db.insert(conversations).values({ ...conv, id: 'neighbour', title: 'neighbour' }).run()

  const launched: string[] = []
  const registry = {
    adapter: (kind: string) => {
      launched.push(kind)
      throw new Error('tentative de lancement')
    },
  } as unknown as AgentRegistry
  const config = {
    paths: { threads: join(h.dir, 'threads') },
    limits: { maxConcurrentSessions: 1, sessionIdleTimeoutMin: 30 },
    retention: { autoArchiveDays: 0, autoArchiveSchedule: '0 4 * * *' },
    vault: { path: '' },
  } as unknown as Config
  const log = new EventLog(h.db)
  const sessions = new SessionManager(h.db, log, config, registry, {} as SecretStore, {} as never, {} as never)

  // Le refus de toujours (`working_directory_missing`) ne vient plus : c'est le lancement
  // qui est tenté, dans l'arbre recréé.
  await assert.rejects(sessions.sendMessage('conv', 'c1', 'et la suite ?'), /tentative de lancement|claude/)
  assert.ok(existsSync(join(h.worktreePath, 'README.md')))
  assert.equal(h.tree().removedAt, null)
  const recreated = log.read('conv', 0, 100).map((entry) => entry.event)
    .filter((event) => event.type === 'error' && event.code === 'worktree_recreated')
  assert.equal(recreated.length, 1)
  assert.match((recreated[0] as { message: string }).message, /feat\/familles-continued/)
  // La voisine du même arbre l'apprend aussi : elle trouvera le dossier présent.
  const neighbour = log.read('neighbour', 0, 100).map((entry) => entry.event)
    .filter((event) => event.type === 'error' && event.code === 'worktree_recreated')
  assert.equal(neighbour.length, 1)
})

test('le retrait ne prend que les arbres fusionnés, créés par Solera dans son dossier, assez vieux et au repos', async (t) => {
  const h = await harness(t)
  const root = join(h.dir, 'worktrees')
  const now = 10 * RELEASE_GRACE_MS
  h.db.update(worktrees).set({ createdAt: now - 2 * RELEASE_GRACE_MS }).where(eq(worktrees.id, 'wt')).run()

  const base: WorktreeStatusDto = {
    id: 'wt', name: 'feat/familles', path: h.worktreePath, branch: 'feat/familles', external: false,
    state: 'merged', ahead: 1, behind: 0, modified: 0, untracked: 0, conflicts: false, unmergedCommits: false,
    mergedPullRequest: null, head: null, lastCommitAt: null, lastEditAt: null,
    conversations: [{ id: 'conv', link: 'worktree' }], sizeBytes: null,
  } as WorktreeStatusDto
  const list = (tree: Partial<WorktreeStatusDto>, listBase: string | null = 'main') =>
    ({ base: listBase, computedAt: now, worktrees: [{ ...base, ...tree }] }) as WorktreeStatusListDto
  const pick = (tree: Partial<WorktreeStatusDto>, options: { since?: number; now?: number; listBase?: string | null } = {}) =>
    releasable(h.db, list(tree, options.listBase === undefined ? 'main' : options.listBase), {
      root, since: options.since ?? 0, now: options.now ?? now,
    }).length

  assert.equal(pick({}), 1)
  for (const state of ['dirty', 'unmerged', 'empty', 'missing', 'unreadable'] as const) assert.equal(pick({ state }), 0, state)
  assert.equal(pick({ external: true }), 0)
  assert.equal(pick({ id: null }), 0)
  assert.equal(pick({ branch: 'main' }), 0)
  assert.equal(pick({}, { listBase: null }), 0)
  assert.equal(pick({ path: join(h.dir, 'ailleurs', 'feat__familles') }), 0)
  // Le délai de grâce, et la mise en route.
  assert.equal(pick({}, { now: now - 2 * RELEASE_GRACE_MS + 1000 }), 0)
  assert.equal(pick({}, { since: now }), 0)
  // Une session qui travaille encore.
  h.db.update(conversations).set({ status: 'running' }).where(eq(conversations.id, 'conv')).run()
  assert.equal(pick({}), 0)
  h.db.update(conversations).set({ status: 'idle', archivedAt: 5 }).where(eq(conversations.id, 'conv')).run()
  assert.equal(pick({}), 1)
})

test('la date de mise en route est posée une fois, puis relue telle quelle', async (t) => {
  const h = await harness(t)
  assert.equal(releaseSince(h.db, 1000), 1000)
  assert.equal(releaseSince(h.db, 5000), 1000)
})

test('les fichiers ignorés gardent l\'arbre, sauf dans les dossiers qu\'un build recrée', async (t) => {
  const h = await harness(t)
  assert.deepEqual(await keptIgnoredFiles(h.worktreePath), [])
  await writeFile(join(h.worktreePath, '.gitignore'), '.env*\nnode_modules/\ndist/\n*.tsbuildinfo\n*.sqlite\n__pycache__/\nnotes/\n')
  await mkdir(join(h.worktreePath, 'node_modules', 'paquet'), { recursive: true })
  await writeFile(join(h.worktreePath, 'node_modules', 'paquet', '.env'), 'X=1\n')
  await mkdir(join(h.worktreePath, 'apps', 'web', 'dist'), { recursive: true })
  await writeFile(join(h.worktreePath, 'apps', 'web', 'dist', 'index.js'), '\n')
  await writeFile(join(h.worktreePath, 'apps', 'web', 'tsconfig.tsbuildinfo'), '{}\n')
  await mkdir(join(h.worktreePath, 'outil', '__pycache__'), { recursive: true })
  await writeFile(join(h.worktreePath, 'outil', '__pycache__', 'a.pyc'), '\n')
  assert.deepEqual(await keptIgnoredFiles(h.worktreePath), [])

  await writeFile(join(h.worktreePath, 'apps', 'web', '.env.local'), 'SECRET=1\n')
  await writeFile(join(h.worktreePath, 'local.sqlite'), '\n')
  await mkdir(join(h.worktreePath, 'notes'))
  await writeFile(join(h.worktreePath, 'notes', 'idées.md'), '\n')
  assert.deepEqual((await keptIgnoredFiles(h.worktreePath)).sort(), ['apps/web/.env.local', 'local.sqlite', 'notes/'])

  // Sous un dossier suivi qui porte le nom d'un dossier de build, un `.env` reste à garder.
  await mkdir(join(h.worktreePath, 'packages', 'build'), { recursive: true })
  await writeFile(join(h.worktreePath, 'packages', 'build', 'index.ts'), '\n')
  git(h.worktreePath, 'add', 'packages/build/index.ts')
  git(h.worktreePath, 'commit', '-q', '-m', 'build')
  await writeFile(join(h.worktreePath, 'packages', 'build', '.env'), 'SECRET=1\n')
  assert.ok((await keptIgnoredFiles(h.worktreePath)).includes('packages/build/.env'))
  assert.deepEqual(await keptIgnoredFiles(join(h.dir, 'absent')), ['?'])
})

test('les fichiers ignorés que le projet déclare générés ne gardent pas l\'arbre (#434)', async (t) => {
  const h = await harness(t)
  await writeFile(join(h.worktreePath, '.gitignore'), 'icones/\ncaptures/*.png\n')
  await mkdir(join(h.worktreePath, 'icones'))
  await writeFile(join(h.worktreePath, 'icones', 'ts.svg'), '<svg/>\n')
  await mkdir(join(h.worktreePath, 'captures'))
  await writeFile(join(h.worktreePath, 'captures', 'check-liste.png'), '\n')
  assert.deepEqual((await keptIgnoredFiles(h.worktreePath, 'main')).sort(), ['captures/check-liste.png', 'icones/'])

  // Déclaré sur la base après le départ de l'arbre : il vaut quand même.
  await writeFile(join(h.workspace, '.gitattributes'), 'icones linguist-generated\n')
  git(h.workspace, 'add', '.gitattributes')
  git(h.workspace, 'commit', '-q', '-m', 'générés')
  assert.deepEqual(await keptIgnoredFiles(h.worktreePath, 'main'), ['captures/check-liste.png'])
  assert.deepEqual((await keptIgnoredFiles(h.worktreePath)).sort(), ['captures/check-liste.png', 'icones/'], 'sans base, seul l\'arbre compte')

  // Déclaré dans l'arbre.
  await writeFile(join(h.worktreePath, '.gitattributes'), 'captures/*.png linguist-generated=true\n')
  assert.deepEqual(await keptIgnoredFiles(h.worktreePath, 'main'), [])
})

test('un arbre recréé et resté vide est retiré ; un arbre vide créé normalement ne l\'est pas', async (t) => {
  const h = await harness(t)
  const root = join(h.dir, 'worktrees')
  const now = 10 * RELEASE_GRACE_MS
  h.db.update(worktrees).set({ createdAt: now - 2 * RELEASE_GRACE_MS }).where(eq(worktrees.id, 'wt')).run()
  const list = { base: 'main', computedAt: now, worktrees: [candidate(h, { state: 'empty' })] } as WorktreeStatusListDto

  assert.equal(releasable(h.db, list, { root, since: 0, now }).length, 0)
  h.db.update(worktrees).set({ revivedAt: now - 2 * RELEASE_GRACE_MS }).where(eq(worktrees.id, 'wt')).run()
  assert.equal(releasable(h.db, list, { root, since: 0, now }).length, 1)
})

test('le délai de grâce court aussi depuis la dernière activité des sessions et des fichiers', async (t) => {
  const h = await harness(t)
  const root = join(h.dir, 'worktrees')
  const now = 10 * RELEASE_GRACE_MS
  h.db.update(worktrees).set({ createdAt: now - 2 * RELEASE_GRACE_MS }).where(eq(worktrees.id, 'wt')).run()
  const reasons = (tree: Partial<WorktreeStatusDto> = {}) =>
    releaseCandidates(h.db, { base: 'main', computedAt: now, worktrees: [candidate(h, tree)] } as WorktreeStatusListDto, { root, since: 0, now })[0]!.reasons

  assert.deepEqual(reasons(), [])
  assert.deepEqual(reasons({ lastEditAt: now - 1000 }), ['recent'])
  h.db.update(conversations).set({ updatedAt: now - 1000 }).where(eq(conversations.id, 'conv')).run()
  assert.deepEqual(reasons(), ['recent'])
  // Archivée, une session qui vient de bouger compte encore.
  h.db.update(conversations).set({ archivedAt: now - 500 }).where(eq(conversations.id, 'conv')).run()
  assert.deepEqual(reasons(), ['recent'])
})

test('un travail de fond, un message à remettre ou une demande en attente gardent l\'arbre', async (t) => {
  const h = await harness(t)
  const root = join(h.dir, 'worktrees')
  const now = 10 * RELEASE_GRACE_MS
  h.db.update(worktrees).set({ createdAt: now - 2 * RELEASE_GRACE_MS }).where(eq(worktrees.id, 'wt')).run()
  const reasons = () =>
    releaseCandidates(h.db, { base: 'main', computedAt: now, worktrees: [candidate(h)] } as WorktreeStatusListDto, { root, since: 0, now })[0]!.reasons

  h.db.update(conversations).set({ backgroundCount: 1 }).where(eq(conversations.id, 'conv')).run()
  assert.deepEqual(reasons(), ['background'])
  h.db.update(conversations).set({ backgroundCount: 0 }).where(eq(conversations.id, 'conv')).run()

  const message = { id: 'm', projectId: 'project', fromConversationId: 'autre', toConversationId: 'conv', kind: 'message' as const, body: 'tiens', replyTo: null, createdAt: 1, heldAt: 1, deliveredAt: null, deliveredVia: null }
  h.db.insert(sessionMessages).values(message).run()
  assert.deepEqual(reasons(), ['queued'])
  h.db.update(sessionMessages).set({ deliveredAt: 2, deliveredVia: 'discarded' }).run()
  // Un compte rendu attend un tour pour être remis : il ne retient rien.
  h.db.insert(sessionMessages).values({ ...message, id: 'o', kind: 'outcome' }).run()
  assert.deepEqual(reasons(), [])

  h.db.insert(permissionRequests).values({ id: 'p', conversationId: 'conv', seq: 1, toolName: 'Bash', input: '{}', status: 'pending', createdAt: 1 }).run()
  assert.deepEqual(reasons(), ['pending-requests'])
  h.db.update(permissionRequests).set({ status: 'denied' }).run()

  h.db.insert(agentRequests).values({ id: 'd', projectId: 'project', conversationId: 'conv', kind: 'request_decision', payload: '{}', createdAt: 1, settledAt: 2 }).run()
  assert.deepEqual(reasons(), ['pending-requests'])
  h.db.update(agentRequests).set({ resolvedAt: 3 }).run()
  assert.deepEqual(reasons(), [])
})

const idle: ReleaseGuards = { occupants: async () => ({ services: [], terminals: 0 }), queued: () => 0 }
/** Assez tard pour que les commits du harnais ne comptent plus comme une activité récente. */
const LATER = { now: Date.now() + 10 * RELEASE_GRACE_MS }

test('une opération git en cours dans l\'arbre le garde', async (t) => {
  const h = await harness(t)
  assert.equal(await gitOperation(h.worktreePath), null)
  git(h.worktreePath, 'bisect', 'start')
  assert.equal(await gitOperation(h.worktreePath), 'bisect')
  git(h.worktreePath, 'bisect', 'reset')

  // Un cherry-pick en conflit : le même fichier, deux contenus.
  git(h.workspace, 'checkout', '-q', '-b', 'autre')
  await writeFile(join(h.workspace, 'familles.txt'), 'autre chose\n')
  git(h.workspace, 'add', '.')
  git(h.workspace, 'commit', '-q', '-m', 'autre')
  const pick = git(h.workspace, 'rev-parse', 'HEAD')
  git(h.workspace, 'checkout', '-q', 'main')
  assert.throws(() => git(h.worktreePath, 'cherry-pick', pick))
  assert.equal(await gitOperation(h.worktreePath), 'cherry-pick')
  const { reasons } = await localKeepReasons(h.workspace, candidate(h), 'main', idle, LATER)
  assert.ok(reasons.includes('git-operation'))
  assert.equal(await gitOperation(join(h.dir, 'absent')), '?')
})

test('un stash fait sur la branche de l\'arbre le garde, pas celui d\'une autre branche', async (t) => {
  const h = await harness(t)
  assert.equal(await stashesOf(h.workspace, 'feat/familles'), 0)
  await writeFile(join(h.workspace, 'README.md'), 'autre\n')
  git(h.workspace, 'stash', 'push', '-q', '-m', 'sur main')
  assert.equal(await stashesOf(h.workspace, 'feat/familles'), 0)
  await writeFile(join(h.worktreePath, 'familles.txt'), 'en cours\n')
  git(h.worktreePath, 'stash', 'push', '-q')
  await writeFile(join(h.worktreePath, 'familles.txt'), 'encore\n')
  git(h.worktreePath, 'stash', 'push', '-q', '-m', 'à reprendre')
  assert.equal(await stashesOf(h.workspace, 'feat/familles'), 2)
  // `feat/familles-x` n'est pas `feat/familles`.
  assert.equal(await stashesOf(h.workspace, 'feat/famille'), 0)
  const { reasons } = await localKeepReasons(h.workspace, candidate(h), 'main', idle, LATER)
  assert.deepEqual(reasons, ['stash'])
})

test('une branche distante en avance, poussée d\'ailleurs, garde l\'arbre', async (t) => {
  const h = await harness(t)
  const origin = join(h.dir, 'origin.git')
  git(h.dir, 'init', '-q', '--bare', origin)
  git(h.workspace, 'remote', 'add', 'origin', origin)
  git(h.workspace, 'push', '-q', 'origin', 'main', 'feat/familles')
  forgetRemoteReads()
  assert.equal(await remoteAhead(h.workspace, 'feat/familles', 'main'), 0)
  // Sans branche distante, rien.
  assert.equal(await remoteAhead(h.workspace, 'feat/autre', 'main'), 0)

  const elsewhere = join(h.dir, 'ailleurs')
  git(h.dir, 'clone', '-q', '-b', 'feat/familles', origin, elsewhere)
  await writeFile(join(elsewhere, 'suite.txt'), 'poussé d\'ailleurs\n')
  git(elsewhere, 'add', '.')
  git(elsewhere, 'commit', '-q', '-m', 'ailleurs')
  git(elsewhere, 'push', '-q', 'origin', 'feat/familles')
  // La lecture est gardée dix minutes pour une même tête locale.
  assert.equal(await remoteAhead(h.workspace, 'feat/familles', 'main'), 0)
  forgetRemoteReads()
  // Lu au retrait par un fetch de la branche, sans attendre celui de quelqu'un.
  assert.equal(await remoteAhead(h.workspace, 'feat/familles', 'main'), 1)
  forgetRemoteReads()
  const { reasons } = await localKeepReasons(h.workspace, candidate(h), 'main', idle, LATER)
  assert.deepEqual(reasons, ['remote-ahead'])

  // Ce contenu arrivé dans la base par un squash : la branche distante n'apporte plus rien.
  git(h.workspace, 'fetch', '-q', 'origin')
  git(h.workspace, 'merge', '-q', '--squash', 'origin/feat/familles')
  git(h.workspace, 'commit', '-q', '-m', 'squash')
  forgetRemoteReads()
  assert.equal(await remoteAhead(h.workspace, 'feat/familles', 'main'), 0)
})

test('une branche distante supprimée ne compte plus, même si sa référence locale traîne', async (t) => {
  const h = await harness(t)
  const origin = join(h.dir, 'origin.git')
  git(h.dir, 'init', '-q', '--bare', origin)
  git(h.workspace, 'remote', 'add', 'origin', origin)
  git(h.workspace, 'push', '-q', 'origin', 'main', 'feat/familles')
  const elsewhere = join(h.dir, 'ailleurs')
  git(h.dir, 'clone', '-q', '-b', 'feat/familles', origin, elsewhere)
  await writeFile(join(elsewhere, 'relecture.txt'), 'correctif du relecteur\n')
  git(elsewhere, 'add', '.')
  git(elsewhere, 'commit', '-q', '-m', 'relecture')
  git(elsewhere, 'push', '-q', 'origin', 'feat/familles')
  git(h.workspace, 'fetch', '-q', 'origin')
  // `gh pr merge --delete-branch` : la branche part de la forge, la référence locale reste.
  git(origin, 'branch', '-D', 'feat/familles')
  forgetRemoteReads()
  assert.equal(await remoteAhead(h.workspace, 'feat/familles', 'main'), 0)
})

test('un commit ou un checkout récent dans l\'arbre compte comme une activité', async (t) => {
  const h = await harness(t)
  const activity = await gitActivity(h.worktreePath)
  assert.ok(Date.now() - activity < 60_000)
  const reasons = async (now: number) => (await localKeepReasons(h.workspace, candidate(h), 'main', idle, { now })).reasons
  assert.deepEqual(await reasons(activity + 1000), ['recent'])
  assert.deepEqual(await reasons(activity + 2 * RELEASE_GRACE_MS), [])
  // La date du dernier commit compte aussi, même quand le reflog est plus vieux.
  assert.deepEqual(
    (await localKeepReasons(h.workspace, candidate(h, { lastCommitAt: activity + 2 * RELEASE_GRACE_MS }), 'main', idle, { now: activity + 2 * RELEASE_GRACE_MS + 1000 })).reasons,
    ['recent'],
  )
})

test('un verrou posé par quelqu\'un garde l\'arbre, pas celui de Solera', async (t) => {
  const h = await harness(t)
  assert.deepEqual((await localKeepReasons(h.workspace, candidate(h), 'main', idle, LATER)).reasons, [])
  git(h.workspace, 'worktree', 'lock', '--reason', SOLERA_WORKTREE_LOCK, h.worktreePath)
  assert.deepEqual((await localKeepReasons(h.workspace, candidate(h), 'main', idle, LATER)).reasons, [])
  git(h.workspace, 'worktree', 'unlock', h.worktreePath)
  git(h.workspace, 'worktree', 'lock', '--reason', 'sur clé USB', h.worktreePath)
  const kept = await localKeepReasons(h.workspace, candidate(h), 'main', idle, LATER)
  assert.deepEqual(kept.reasons, ['locked'])
  assert.match(kept.details.join(), /sur clé USB/)
})

test('un service, un terminal ou un message en file gardent l\'arbre au lieu d\'être coupés', async (t) => {
  const h = await harness(t)
  const reasons = async (guards: Partial<ReleaseGuards>) =>
    (await localKeepReasons(h.workspace, candidate(h), 'main', { ...idle, ...guards }, LATER)).reasons
  assert.deepEqual(await reasons({ occupants: async () => ({ services: ['vite'], terminals: 0 }) }), ['services'])
  assert.deepEqual(await reasons({ occupants: async () => ({ services: [], terminals: 2 }) }), ['terminals'])
  assert.deepEqual(await reasons({ queued: (id) => (id === 'conv' ? 1 : 0) }), ['queued'])
})

/** L'arbre du harnais, tel que la liste des worktrees le décrit, fusionné. */
function candidate(h: { worktreePath: string }, tree: Partial<WorktreeStatusDto> = {}): WorktreeStatusDto {
  return {
    id: 'wt', name: 'feat/familles', path: h.worktreePath, branch: 'feat/familles', external: false,
    state: 'merged', ahead: 1, behind: 0, modified: 0, untracked: 0, conflicts: false, unmergedCommits: false,
    mergedPullRequest: null, head: null, lastCommitAt: null, lastEditAt: null,
    conversations: [{ id: 'conv', link: 'worktree' }], sizeBytes: null,
    ...tree,
  } as WorktreeStatusDto
}
