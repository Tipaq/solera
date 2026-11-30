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
  conversations,
  openDatabase,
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
import { RELEASE_GRACE_MS, localSecrets, releasable, releaseSince } from '../src/worktrees/release-merged.js'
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

test('un `.env` ignoré garde l\'arbre ; ceux des dossiers ignorés entiers ne comptent pas', async (t) => {
  const h = await harness(t)
  assert.deepEqual(await localSecrets(h.worktreePath), [])
  await writeFile(join(h.worktreePath, '.gitignore'), '.env*\nnode_modules/\n')
  await mkdir(join(h.worktreePath, 'node_modules', 'paquet'), { recursive: true })
  await writeFile(join(h.worktreePath, 'node_modules', 'paquet', '.env'), 'X=1\n')
  assert.deepEqual(await localSecrets(h.worktreePath), [])
  await mkdir(join(h.worktreePath, 'apps', 'web'), { recursive: true })
  await writeFile(join(h.worktreePath, 'apps', 'web', '.env.local'), 'SECRET=1\n')
  assert.deepEqual(await localSecrets(h.worktreePath), ['apps/web/.env.local'])
  assert.deepEqual(await localSecrets(join(h.dir, 'absent')), ['?'])
})
