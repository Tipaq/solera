import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { eq as sqlEq, sql } from 'drizzle-orm'
import { cards, conversationPaths, conversations, openDatabase, projects, runMigrations, users, worktrees } from '@solera/db'
import { worktreeCleanupBodySchema } from '@solera/protocol'
import type { TerminalManager } from '../src/terminals/terminal-manager.js'
import { EventLog } from '../src/events/event-log.js'
import { touchedPaths } from '../src/events/touched-paths.js'
import { gitVersionAtLeast } from '../src/git/exec.js'
import { assessWorktree, branchFacts, defaultBase, listWorktrees, looseBranches, parseWorktreeList } from '../src/worktrees/assess.js'
import { backfillCommandPaths } from '../src/worktrees/backfill.js'
import { WorktreeCleanup } from '../src/worktrees/cleanup.js'
import { DiskUsage, measureDisk, walkSize } from '../src/worktrees/disk-usage.js'
import { createWorktree } from '../src/worktrees/create.js'
import { WorktreeStatusService } from '../src/worktrees/status-service.js'

/**
 * L'avancement des worktrees : chaque état d'un arbre sur un dépôt jetable.
 *
 * Même cloisonnement que `checkpoints.test.ts` : la configuration git de la machine
 * ne doit pas décider du résultat.
 */
const isolation = mkdtempSync(join(tmpdir(), 'solera-worktree-isolation-'))
writeFileSync(join(isolation, 'gitconfig'), '')
process.env.GIT_CONFIG_NOSYSTEM = '1'
process.env.GIT_CONFIG_GLOBAL = join(isolation, 'gitconfig')
for (const name of ['EMAIL', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) {
  delete process.env[name]
}
after(() => rmSync(isolation, { recursive: true, force: true }))

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function write(repo: string, file: string, content: string): void {
  mkdirSync(dirname(join(repo, file)), { recursive: true })
  writeFileSync(join(repo, file), content)
}

/** Un dépôt sur `main` avec un commit, et de quoi créer des worktrees à côté. */
function repository(t: TestContext): { repo: string; trees: string } {
  const dir = mkdtempSync(join(tmpdir(), 'solera-worktree-status-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const repo = join(dir, 'repo')
  mkdirSync(repo)
  git(repo, 'init', '-b', 'main')
  git(repo, 'config', 'user.name', 'Worktree test')
  git(repo, 'config', 'user.email', 'worktree@example.test')
  write(repo, 'README.md', 'base\n')
  write(repo, 'src/app.ts', 'export const app = 1\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-m', 'root')
  return { repo, trees: join(dir, 'trees') }
}

function addTree(repo: string, trees: string, branch: string): string {
  const path = join(trees, branch.replace(/\//g, '__'))
  git(repo, 'worktree', 'add', '-b', branch, path, 'main')
  return path
}

function commitAll(cwd: string, message: string): string {
  git(cwd, 'add', '-A')
  git(cwd, 'commit', '-m', message)
  return git(cwd, 'rev-parse', 'HEAD')
}

async function assess(repo: string, path: string, options: { legacyGit?: boolean } = {}) {
  const entry = (await listWorktrees(repo)).find((e) => e.path === path)
  assert.ok(entry, `arbre ${path} inconnu de git`)
  return assessWorktree(repo, 'main', entry, options)
}

test('les chemins Git Windows retrouvent le format des chemins enregistrés', () => {
  const raw = [
    'worktree C:/Users/André/projet', 'HEAD abc', 'branch refs/heads/main', '',
    'worktree C:/Users/André/Solera/worktrees/review-060', 'HEAD def', 'branch refs/heads/review-060', '', '',
  ].join('\0')
  const entries = parseWorktreeList(raw, 'win32')
  assert.equal(entries[1]?.path, String.raw`C:\Users\André\Solera\worktrees\review-060`)
  assert.equal(entries[1]?.branch, 'review-060')
  assert.equal(entries[1]?.prunable, false)
  assert.equal(entries[0]?.main, true)
  assert.equal(entries[1]?.main, false)
})

test('la liste Git conserve les chemins accentués et les caractères spéciaux', async (t) => {
  const { repo, trees } = repository(t)
  const path = join(trees, process.platform === 'win32' ? 'André travail' : 'André "travail"\nligne')
  git(repo, 'worktree', 'add', '-b', 'feat/accents', path, 'main')
  const entry = (await listWorktrees(repo)).find((tree) => tree.path === path)
  assert.ok(entry)
  assert.equal((await assessWorktree(repo, 'main', entry)).state, 'empty')
})

test('la base est la branche locale que désigne origin/HEAD, sinon main', async (t) => {
  const { repo } = repository(t)
  assert.equal(await defaultBase(repo), 'main')
  git(repo, 'branch', '-m', 'trunk')
  assert.equal(await defaultBase(repo), 'trunk')
  git(repo, 'update-ref', 'refs/remotes/origin/trunk', 'HEAD')
  git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk')
  assert.equal(await defaultBase(repo), 'trunk')
  git(repo, 'branch', '-m', 'elsewhere')
  assert.equal(await defaultBase(repo), 'origin/trunk')
})

test('non commité, non suivi, commité non fusionné, en conflit', async (t) => {
  const { repo, trees } = repository(t)

  const dirty = addTree(repo, trees, 'feat/dirty')
  write(dirty, 'src/app.ts', 'export const app = 2\n')
  let result = await assess(repo, dirty)
  assert.equal(result.state, 'dirty')
  assert.deepEqual([result.modified, result.untracked, result.ahead], [1, 0, 0])
  assert.ok(result.lastEditAt !== null)

  const untracked = addTree(repo, trees, 'feat/untracked')
  write(untracked, 'notes.md', 'todo\n')
  result = await assess(repo, untracked)
  assert.equal(result.state, 'dirty')
  assert.deepEqual([result.modified, result.untracked], [0, 1])

  const unmerged = addTree(repo, trees, 'feat/unmerged')
  write(unmerged, 'src/feature.ts', 'export const feature = true\n')
  commitAll(unmerged, 'feature')
  result = await assess(repo, unmerged)
  assert.equal(result.state, 'unmerged')
  assert.deepEqual([result.ahead, result.behind, result.conflicts], [1, 0, false])
  assert.ok(result.lastCommitAt !== null)

  // La base avance sur la même ligne : la fusion coincerait.
  write(repo, 'src/app.ts', 'export const app = 3\n')
  commitAll(repo, 'main moves')
  const conflicting = addTree(repo, trees, 'feat/conflict')
  git(conflicting, 'reset', '--hard', 'main~1')
  write(conflicting, 'src/app.ts', 'export const app = 4\n')
  commitAll(conflicting, 'conflicting')
  result = await assess(repo, conflicting)
  assert.equal(result.state, 'unmerged')
  assert.deepEqual([result.ahead, result.behind, result.conflicts], [1, 1, true])

  // Même chose sans commit : une modification locale sur une ligne que la base a changée.
  const stale = addTree(repo, trees, 'feat/stale')
  git(stale, 'reset', '--hard', 'main~1')
  write(stale, 'src/app.ts', 'export const app = 5\n')
  result = await assess(repo, stale)
  assert.deepEqual([result.state, result.conflicts, result.behind], ['dirty', true, 1])
})

test('fusionné par merge, par squash et par cherry-pick', async (t) => {
  const { repo, trees } = repository(t)

  const merged = addTree(repo, trees, 'feat/merged')
  write(merged, 'src/a.ts', 'a\n')
  commitAll(merged, 'a')
  git(repo, 'merge', '--no-ff', 'feat/merged', '-m', 'merge a')
  let result = await assess(repo, merged)
  assert.equal(result.state, 'merged')
  assert.equal(result.ahead, 0)

  const squashed = addTree(repo, trees, 'feat/squashed')
  write(squashed, 'src/b.ts', 'b\n')
  commitAll(squashed, 'b1')
  write(squashed, 'src/b.ts', 'b2\n')
  commitAll(squashed, 'b2')
  git(repo, 'merge', '--squash', 'feat/squashed')
  git(repo, 'commit', '-m', 'squash b')
  result = await assess(repo, squashed)
  assert.equal(result.state, 'merged')
  // L'ancestralité dirait « deux commits à fusionner » : c'est le piège évité.
  assert.equal(result.ahead, 2)

  const picked = addTree(repo, trees, 'feat/picked')
  write(picked, 'src/c.ts', 'c\n')
  const hash = commitAll(picked, 'c')
  // La base avance d'abord : sinon le cherry-pick recrée le même commit à l'identique.
  write(repo, 'README.md', 'base 2\n')
  commitAll(repo, 'main moves')
  git(repo, 'cherry-pick', hash)
  result = await assess(repo, picked)
  assert.equal(result.state, 'merged')
  assert.equal(result.ahead, 1)

  // Fusionné mais du travail a repris par-dessus : il redevient un chantier.
  write(picked, 'src/c.ts', 'c2\n')
  result = await assess(repo, picked)
  assert.equal(result.state, 'dirty')
})

test('du non commité et du non suivi que la base a déjà ne comptent pas', async (t) => {
  const { repo, trees } = repository(t)

  const tree = addTree(repo, trees, 'feat/copied')
  write(tree, 'src/app.ts', 'export const app = 2\n')
  write(tree, 'src/new.ts', 'new\n')
  // Le même contenu arrive dans la base par un autre chemin (copie à la main).
  write(repo, 'src/app.ts', 'export const app = 2\n')
  write(repo, 'src/new.ts', 'new\n')
  commitAll(repo, 'same content on main')

  const result = await assess(repo, tree)
  assert.equal(result.state, 'merged')
  assert.deepEqual([result.modified, result.untracked, result.behind], [1, 1, 1])

  // Un fichier non suivi de plus, inconnu de la base : de nouveau à garder.
  write(tree, 'src/other.ts', 'other\n')
  assert.equal((await assess(repo, tree)).state, 'dirty')
})

test('git antérieur à 2.40 : le non commité se juge par le stash entier, sans jamais conclure à tort', async (t) => {
  const { repo, trees } = repository(t)
  const legacy = { legacyGit: true }

  // Rien de commité, le non commité est déjà dans la base : fusionné.
  const copied = addTree(repo, trees, 'feat/copied')
  write(copied, 'src/app.ts', 'export const app = 2\n')
  write(repo, 'src/app.ts', 'export const app = 2\n')
  commitAll(repo, 'same content on main')
  assert.equal((await assess(repo, copied, legacy)).state, 'merged')

  // Du travail que la base n'a pas : à garder.
  write(copied, 'src/app.ts', 'export const app = 3\n')
  assert.equal((await assess(repo, copied, legacy)).state, 'dirty')

  // Commits fusionnés par squash, puis du non commité que la base a aussi : fusionné.
  const squashed = addTree(repo, trees, 'feat/squashed')
  write(squashed, 'src/s.ts', 's\n')
  commitAll(squashed, 's')
  write(squashed, 'README.md', 'base 2\n')
  git(repo, 'merge', '--squash', 'feat/squashed')
  write(repo, 'README.md', 'base 2\n')
  commitAll(repo, 'squash s with the readme')
  assert.equal((await assess(repo, squashed, legacy)).state, 'merged')
  assert.equal((await assess(repo, squashed)).state, 'merged', 'le chemin moderne dit pareil')

  // Commits pas encore fusionnés : le non commité ne se juge plus et compte comme à
  // garder, même déjà dans la base. C'est la limite de ce chemin, dans le sens prudent.
  const pending = addTree(repo, trees, 'feat/pending')
  // Parti d'avant le commit qui a apporté « base 2 » à la base.
  git(pending, 'reset', '-q', '--hard', 'main~1')
  write(pending, 'src/p.ts', 'p\n')
  commitAll(pending, 'p')
  write(pending, 'README.md', 'base 2\n')
  assert.equal((await assess(repo, pending, legacy)).state, 'dirty')
  if (await gitVersionAtLeast(2, 40)) {
    assert.equal((await assess(repo, pending)).state, 'unmerged', 'le chemin moderne sait que la modification est déjà dans la base')
  } else t.diagnostic('git antérieur à 2.40 : le chemin moderne n’est pas vérifié ici')
})

test('introuvable : dossier disparu, entrée prunable', async (t) => {
  const { repo, trees } = repository(t)
  const gone = addTree(repo, trees, 'feat/gone')
  rmSync(gone, { recursive: true, force: true })
  const entry = (await listWorktrees(repo)).find((e) => e.path === gone)
  assert.ok(entry?.prunable)
  assert.equal((await assessWorktree(repo, 'main', entry)).state, 'missing')
  assert.equal((await assessWorktree(repo, 'main', { path: join(trees, 'nowhere'), head: null, prunable: false })).state, 'missing')
})

test('les branches sans arbre : la base et les extraites exclues, fusionnée jugée sur le contenu', async (t) => {
  const { repo, trees } = repository(t)
  const tree = addTree(repo, trees, 'feat/extraite')
  write(tree, 'a.ts', 'a\n')
  commitAll(tree, 'a')

  // Ancêtre de main : fusionnée par fast-forward.
  git(repo, 'branch', 'ancetre', 'main')
  // Squashée dans main : hors de l'ancestralité, mais rien que main n'ait.
  git(repo, 'switch', '-c', 'squashee')
  write(repo, 'b.ts', 'b\n')
  commitAll(repo, 'b')
  git(repo, 'switch', 'main')
  write(repo, 'b.ts', 'b\n')
  commitAll(repo, 'b squash')
  // Du travail que main n'a pas.
  git(repo, 'switch', '-c', 'en-cours')
  write(repo, 'c.ts', 'c\n')
  commitAll(repo, 'c')
  git(repo, 'switch', 'main')

  const checkedOut = new Set((await listWorktrees(repo)).flatMap((entry) => (entry.branch ? [entry.branch] : [])))
  const branches = await looseBranches(repo, 'main', checkedOut)
  assert.deepEqual(
    branches.map((b) => `${b.name}:${b.merged}`).sort(),
    ['ancetre:true', 'en-cours:false', 'squashee:true'],
  )
})

test('la liste de git : arbre principal en tête, branche et HEAD détachée', async (t) => {
  const { repo, trees } = repository(t)
  addTree(repo, trees, 'feat/one')
  const detached = join(trees, 'detached')
  git(repo, 'worktree', 'add', '--detach', detached, 'main')
  const list = await listWorktrees(repo)
  assert.equal(list[0]?.path, repo)
  assert.equal(list[0]?.main, true)
  assert.equal(list[0]?.branch, 'main')
  assert.equal(list.find((e) => e.path === detached)?.branch, null)
  assert.equal(list.find((e) => e.path.endsWith('feat__one'))?.branch, 'feat/one')
  assert.deepEqual(await listWorktrees(trees), [])
})

test('les chemins révélés par un événement : éditions hors cwd, dossiers cités par Bash', () => {
  assert.deepEqual(touchedPaths({ type: 'file.edited', toolCallId: 't', path: 'src/a.ts', action: 'modified' }), [])
  assert.deepEqual(
    touchedPaths({ type: 'file.edited', toolCallId: 't', path: '/home/u/projects/x-feature/src/a.ts', action: 'modified' }),
    ['/home/u/projects/x-feature/src/a.ts'],
  )
  const bash = (command: string) =>
    touchedPaths({ type: 'tool.started', toolCallId: 't', name: 'Bash', input: { command }, parentToolCallId: null })
  assert.deepEqual(bash('cd /home/u/projects/x-feature && pnpm test'), ['/home/u/projects/x-feature'])
  assert.deepEqual(bash('git -C /home/u/projects/x-feature/ status'), ['/home/u/projects/x-feature'])
  assert.deepEqual(bash('git worktree add -b feat/x /home/u/projects/x-feature main'), ['/home/u/projects/x-feature'])
  assert.deepEqual(bash("cd '/home/u/my dir'; ls"), ['/home/u/my dir'])
  assert.deepEqual(bash('cd apps/web && ls /usr/bin'), [])
  assert.deepEqual(touchedPaths({ type: 'tool.started', toolCallId: 't', name: 'Read', input: { file_path: '/etc/hosts' }, parentToolCallId: null }), [])
})

test('le service réconcilie git et la base, et rattache les sessions', async (t) => {
  const { repo, trees } = repository(t)
  const dir = mkdtempSync(join(tmpdir(), 'solera-worktree-db-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { db, sqlite } = openDatabase(join(dir, 'test.sqlite'))
  runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
  t.after(() => sqlite.close())

  db.insert(users).values({ id: 'owner', username: 'owner', displayName: 'owner', passwordHash: '', createdAt: 1 }).run()
  const project = { id: 'project', name: 'project', workspacePath: repo, ownerId: 'owner', visibility: 'private' as const, createdAt: 1 }
  db.insert(projects).values(project).run()
  const projectRow = db.select().from(projects).where(sqlEq(projects.id, 'project')).get()!

  // Connu de Solera, avec une session rattachée par son cwd.
  const known = addTree(repo, trees, 'feat/known')
  db.insert(worktrees).values({ id: 'wt-known', projectId: 'project', name: 'feat/known', path: known, baseRef: 'HEAD', createdBy: 'owner', createdAt: 1 }).run()
  // Externe, créé au shell, où une session notée à la racine a écrit.
  const external = addTree(repo, trees, 'feat/external')
  // Fantôme : en base, sans dossier ni entrée git.
  db.insert(worktrees).values({ id: 'wt-ghost', projectId: 'project', name: 'feat/ghost', path: join(trees, 'ghost'), baseRef: 'HEAD', createdBy: 'owner', createdAt: 1 }).run()

  const conversation = (id: string, worktreeId: string | null) => ({
    id, projectId: 'project', userId: 'owner', title: id, agent: 'claude' as const, config: '{}', status: 'idle' as const,
    worktreeId, createdAt: 1, updatedAt: 1,
  })
  db.insert(conversations).values([conversation('c-direct', 'wt-known'), conversation('c-root', null), conversation('c-both', 'wt-known')]).run()

  const log = new EventLog(db)
  const service = new WorktreeStatusService(db, log)
  // Le journal alimente le rattachement « a écrit dans », y compris par une commande.
  log.append('c-root', { type: 'file.edited', toolCallId: 't1', path: join(external, 'src/x.ts'), action: 'created' })
  log.append('c-both', { type: 'tool.started', toolCallId: 't2', name: 'Bash', input: { command: `cd ${external} && ls` }, parentToolCallId: null })
  log.append('c-root', { type: 'file.edited', toolCallId: 't3', path: join(external, 'src/x.ts'), action: 'modified' })
  assert.equal(db.select().from(conversationPaths).all().length, 2)

  // Le rattrapage des commandes déjà journalisées ne tourne qu'une fois : une commande
  // insérée après coup n'est reprise qu'au premier passage.
  db.delete(conversationPaths).run()
  assert.equal(backfillCommandPaths(db), 1)
  assert.equal(db.select().from(conversationPaths).all().length, 1)
  assert.equal(backfillCommandPaths(db), 0)
  log.append('c-root', { type: 'file.edited', toolCallId: 't4', path: join(external, 'src/x.ts'), action: 'modified' })

  // Par lots d'une commande : le curseur passe d'une conversation à l'autre sans rien perdre.
  log.append('c-direct', { type: 'tool.started', toolCallId: 't5', name: 'Bash', input: { command: `git -C ${known} status` }, parentToolCallId: null })
  db.delete(conversationPaths).run()
  db.run(sql`DELETE FROM app_settings WHERE key = 'worktree_paths_backfill'`)
  assert.equal(backfillCommandPaths(db, 1), 2)
  assert.deepEqual(
    db.select({ id: conversationPaths.conversationId, path: conversationPaths.path }).from(conversationPaths).all()
      .map((row) => `${row.id}:${row.path}`).sort(),
    [`c-both:${external}`, `c-direct:${known}`],
  )
  log.append('c-root', { type: 'file.edited', toolCallId: 't6', path: join(external, 'src/x.ts'), action: 'modified' })

  const first = await service.get(projectRow)
  assert.equal(first.base, 'main')
  assert.equal(first.fresh, true)
  const byPath = new Map(first.worktrees.map((w) => [w.path, w]))
  assert.equal(byPath.size, 3)
  assert.ok(!byPath.has(repo), "l'arbre principal n'est pas un chantier")

  const knownTree = byPath.get(known)!
  // Créé, jamais commité ni touché : sans travail, et non fusionné.
  assert.deepEqual([knownTree.id, knownTree.external, knownTree.state, knownTree.name], ['wt-known', false, 'empty', 'feat/known'])
  assert.deepEqual(knownTree.conversations.map((c) => c.id).sort(), ['c-both', 'c-direct'])
  assert.ok(knownTree.conversations.every((c) => c.link === 'worktree'))

  const externalTree = byPath.get(external)!
  assert.deepEqual([externalTree.id, externalTree.external, externalTree.branch], [null, true, 'feat/external'])
  assert.deepEqual(externalTree.conversations.map((c) => `${c.id}:${c.link}`).sort(), ['c-both:edited', 'c-root:edited'])

  const ghost = byPath.get(join(trees, 'ghost'))!
  assert.deepEqual([ghost.id, ghost.state, ghost.name, ghost.external], ['wt-ghost', 'missing', 'feat/ghost', false])
  assert.equal(first.worktrees[0]?.id, 'wt-ghost', "l'introuvable passe en tête")
  assert.deepEqual(first.branches, [], 'toutes les branches sont extraites')

  // Resservi du cache tant que rien ne l'invalide ; un tour terminé le périme, et la
  // liste périmée est rendue tout de suite pendant que la suivante se calcule.
  write(known, 'src/app.ts', 'changed\n')
  assert.equal((await service.get(projectRow)).worktrees.find((w) => w.id === 'wt-known')?.state, 'empty')
  log.append('c-direct', { type: 'turn.completed', costUsd: 0, inputTokens: 0, outputTokens: 0, durationMs: 0 } as never)
  const stale = await service.get(projectRow)
  assert.equal(stale.fresh, false)
  await new Promise((done) => setTimeout(done, 300))
  const next = await service.get(projectRow)
  assert.equal(next.fresh, true)
  assert.equal(next.worktrees.find((w) => w.id === 'wt-known')?.state, 'dirty')
})

test('nettoyer : plan puis exécution, arbre connu et arbre externe, branche et sessions', async (t) => {
  const { repo, trees } = repository(t)
  const dir = mkdtempSync(join(tmpdir(), 'solera-worktree-clean-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { db, sqlite } = openDatabase(join(dir, 'test.sqlite'))
  runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
  t.after(() => sqlite.close())
  db.insert(users).values({ id: 'owner', username: 'owner', displayName: 'owner', passwordHash: '', createdAt: 1 }).run()
  db.insert(projects).values({ id: 'project', name: 'project', workspacePath: repo, ownerId: 'owner', visibility: 'private', createdAt: 1 }).run()
  const projectRow = db.select().from(projects).where(sqlEq(projects.id, 'project')).get()!
  db.insert(cards).values({ id: 'card', projectId: 'project', number: 7, title: 'Squash it', description: '', column: 'in_progress', position: 1, createdBy: 'owner', createdAt: 1, updatedAt: 1 } as never).run()

  const known = addTree(repo, trees, 'feat/known')
  write(known, 'src/k.ts', 'k\n')
  commitAll(known, 'k')
  git(repo, 'merge', '--squash', 'feat/known')
  git(repo, 'commit', '-m', 'squash k')
  db.insert(worktrees).values({ id: 'wt-known', projectId: 'project', name: 'feat/known', path: known, baseRef: 'HEAD', createdBy: 'owner', createdAt: 1 }).run()
  db.insert(conversations).values([
    { id: 'c1', projectId: 'project', userId: 'owner', title: 'one', agent: 'claude', config: '{}', status: 'idle', worktreeId: 'wt-known', cardId: 'card', createdAt: 1, updatedAt: 1 },
    { id: 'c2', projectId: 'project', userId: 'owner', title: 'two', agent: 'claude', config: '{}', status: 'idle', worktreeId: 'wt-known', archivedAt: 1, createdAt: 1, updatedAt: 1 },
    // Une session de la racine qui a cité l'arbre dans une commande : elle n'y vit pas.
    { id: 'c3', projectId: 'project', userId: 'owner', title: 'root', agent: 'claude', config: '{}', status: 'running', createdAt: 1, updatedAt: 1 },
    // Archivée, une session de la racine n'a plus de prochain message : la confirmation la tait.
    { id: 'c4', projectId: 'project', userId: 'owner', title: 'old root', agent: 'claude', config: '{}', status: 'idle', archivedAt: 1, createdAt: 1, updatedAt: 1 },
  ] as never).run()
  db.insert(conversationPaths).values([
    { conversationId: 'c3', path: known, lastTs: 1 },
    { conversationId: 'c4', path: join(known, 'src/k.ts'), lastTs: 1 },
  ]).run()
  const external = addTree(repo, trees, 'feat/external')
  write(external, 'notes.md', 'keep?\n')

  const log = new EventLog(db)
  const status = new WorktreeStatusService(db, log)
  const closed: string[] = []
  const terminals = { underCwd: () => [] as string[], close: (id: string) => closed.push(id) } as unknown as TerminalManager
  const dropped: string[] = []
  const released: string[] = []
  const cleanup = new WorktreeCleanup(db, join(dir, 'process-origins'), status, terminals, {
    dropCheckpoints: async (id) => { dropped.push(id) },
    releaseRunner: async (id) => { released.push(id); return true },
  })

  assert.equal(await cleanup.plan(projectRow, join(trees, 'nowhere')), null, 'un chemin hors du projet est refusé')
  assert.equal(await cleanup.plan(projectRow, repo), null, "l'arbre principal n'est pas un chantier")

  const plan = (await cleanup.plan(projectRow, known))!
  assert.deepEqual(
    [plan.state, plan.ahead, plan.branchDeletable, plan.conversations.map((c) => c.id), plan.card?.number],
    ['merged', 1, true, ['c1'], 7],
  )
  assert.equal(plan.unmergedCommits, false)
  // La session de la racine qui a écrit dans l'arbre tourne : elle y travaille peut-être,
  // le nettoyage l'attend aussi, sans pour autant l'archiver.
  assert.deepEqual(plan.busy.map((c) => c.id), ['c3'])
  // La confirmation la nomme : gardée, relancée sans l'arbre, et dite au travail.
  assert.deepEqual(plan.restarted, [{ id: 'c3', title: 'root', running: true }])
  await assert.rejects(cleanup.run(projectRow, { path: known, deleteBranch: true, stopServices: true }), /working in this worktree/)
  db.update(conversations).set({ status: 'idle' }).where(sqlEq(conversations.id, 'c3')).run()
  const idle = (await cleanup.plan(projectRow, known))!
  assert.deepEqual(idle.busy, [])
  assert.deepEqual(idle.restarted, [{ id: 'c3', title: 'root', running: false }])

  // Une session qui vit dans l'arbre et travaille : le nettoyage attend la fin de son tour.
  db.update(conversations).set({ status: 'running' }).where(sqlEq(conversations.id, 'c1')).run()
  assert.deepEqual((await cleanup.plan(projectRow, known))!.busy.map((c) => c.id), ['c1'])
  await assert.rejects(cleanup.run(projectRow, { path: known, deleteBranch: true, stopServices: true }), /working in this worktree/)
  assert.ok(existsSync(known))
  db.update(conversations).set({ status: 'idle' }).where(sqlEq(conversations.id, 'c1')).run()

  const result = (await cleanup.run(projectRow, { path: known, deleteBranch: true, stopServices: true }))!
  assert.deepEqual([result.removed, result.branchDeleted, result.archived], [true, true, 1])
  assert.deepEqual(dropped, ['c1', 'c2'])
  // Le CLI des sessions rangées est arrêté ; celui de la session de la racine, non.
  assert.deepEqual(released, ['c1', 'c2'])
  assert.ok(!(await listWorktrees(repo)).some((e) => e.path === known))
  assert.ok(!git(repo, 'branch', '--list', 'feat/known'))
  assert.ok(db.select().from(worktrees).where(sqlEq(worktrees.id, 'wt-known')).get()?.removedAt)
  assert.ok(db.select().from(conversations).where(sqlEq(conversations.id, 'c1')).get()?.archivedAt)
  assert.equal(db.select().from(conversations).where(sqlEq(conversations.id, 'c3')).get()?.archivedAt, null)
  assert.ok(!(await status.get(projectRow)).worktrees.some((w) => w.path === known))

  // Un arbre externe, non commité : le plan le dit, et il se nettoie en gardant la branche.
  const external2 = (await cleanup.plan(projectRow, external))!
  assert.deepEqual([external2.state, external2.untracked, external2.conversations, external2.restarted], ['dirty', 1, [], []])
  // Proposé au nettoyage comme fusionné, il a bougé depuis : la route refuse, rien ne part.
  await assert.rejects(
    cleanup.run(projectRow, worktreeCleanupBodySchema.parse({ path: external, requireStates: ['merged'] })),
    /changed since it was judged releasable/,
  )
  assert.ok(existsSync(external))
  const kept = (await cleanup.run(projectRow, { path: external, deleteBranch: false, stopServices: false }))!
  assert.deepEqual([kept.removed, kept.branchDeleted], [true, false])
  assert.equal(git(repo, 'branch', '--list', 'feat/external').trim(), 'feat/external')
  assert.ok(!existsSync(external))

  // Le dossier a déjà disparu : git garde l'entrée, le nettoyage la purge quand même.
  const gone = addTree(repo, trees, 'feat/gone')
  rmSync(gone, { recursive: true, force: true })
  const prunable = (await cleanup.run(projectRow, { path: gone, deleteBranch: true, stopServices: false }))!
  assert.deepEqual([prunable.removed, prunable.branchDeleted], [true, true])
  assert.deepEqual((await listWorktrees(repo)).map((e) => e.path), [repo])
})

test('nettoyer : un arbre que git refuse de retirer reste, et sa perte de commits se voit', async (t) => {
  const { repo, trees } = repository(t)
  const dir = mkdtempSync(join(tmpdir(), 'solera-worktree-locked-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { db, sqlite } = openDatabase(join(dir, 'test.sqlite'))
  runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
  t.after(() => sqlite.close())
  db.insert(users).values({ id: 'owner', username: 'owner', displayName: 'owner', passwordHash: '', createdAt: 1 }).run()
  db.insert(projects).values({ id: 'project', name: 'project', workspacePath: repo, ownerId: 'owner', visibility: 'private', createdAt: 1 }).run()
  const projectRow = db.select().from(projects).where(sqlEq(projects.id, 'project')).get()!
  const status = new WorktreeStatusService(db, new EventLog(db))
  const terminals = { underCwd: () => [] as string[], close: () => {} } as unknown as TerminalManager
  const cleanup = new WorktreeCleanup(db, join(dir, 'process-origins'), status, terminals, { dropCheckpoints: async () => {}, releaseRunner: async () => true })

  // Un commit que la base n'a pas, puis du non commité par-dessus : l'état dit « non
  // commité », mais le plan sait aussi que supprimer la branche perdrait le commit.
  const both = addTree(repo, trees, 'feat/both')
  write(both, 'src/kept.ts', 'kept\n')
  commitAll(both, 'kept')
  write(both, 'src/wip.ts', 'wip\n')
  const plan = (await cleanup.plan(projectRow, both))!
  assert.deepEqual([plan.state, plan.unmergedCommits, plan.ahead], ['dirty', true, 1])

  // Verrouillé : git refuse `remove --force`, et le dossier n'est pas effacé à la main.
  git(repo, 'worktree', 'lock', both)
  await assert.rejects(cleanup.run(projectRow, { path: both, deleteBranch: false, stopServices: false }), /refused to remove/)
  assert.ok(existsSync(join(both, 'src/wip.ts')))
  assert.equal(git(repo, 'branch', '--list', 'feat/both').trim().replace(/^[*+ ]+/, ''), 'feat/both')
})

test('un arbre illisible est marqué tel, sans faire échouer la liste', async (t) => {
  const { repo, trees } = repository(t)
  const dir = mkdtempSync(join(tmpdir(), 'solera-worktree-unreadable-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { db, sqlite } = openDatabase(join(dir, 'test.sqlite'))
  runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
  t.after(() => sqlite.close())
  db.insert(users).values({ id: 'owner', username: 'owner', displayName: 'owner', passwordHash: '', createdAt: 1 }).run()
  db.insert(projects).values({ id: 'project', name: 'project', workspacePath: repo, ownerId: 'owner', visibility: 'private', createdAt: 1 }).run()
  const projectRow = db.select().from(projects).where(sqlEq(projects.id, 'project')).get()!

  const healthy = addTree(repo, trees, 'feat/healthy')
  const broken = addTree(repo, trees, 'feat/broken')
  // Le fichier `.git` de l'arbre pointe vers un gitdir qui n'existe pas.
  writeFileSync(join(broken, '.git'), 'gitdir: /nowhere/at/all\n')

  const list = await new WorktreeStatusService(db, new EventLog(db)).get(projectRow)
  const states = Object.fromEntries(list.worktrees.map((w) => [w.name, w.state]))
  assert.equal(states['feat/broken'], 'unreadable')
  assert.equal(states['feat/healthy'], 'empty')
})

/**
 * Un dépôt avec son remote bare : `distante` et `distante-squashee` n'existent que sur
 * `origin`, `poussee` des deux côtés. Les dates des commits sont fixées, à la seconde.
 */
function withRemote(t: TestContext): { repo: string; trees: string; remote: string } {
  const { repo, trees } = repository(t)
  const remote = join(dirname(repo), 'remote.git')
  git(dirname(repo), 'init', '--bare', '-b', 'main', remote)
  git(repo, 'remote', 'add', 'origin', remote)

  const at = (seconds: number) => {
    process.env.GIT_COMMITTER_DATE = `${seconds} +0000`
    process.env.GIT_AUTHOR_DATE = `${seconds} +0000`
  }
  t.after(() => {
    delete process.env.GIT_COMMITTER_DATE
    delete process.env.GIT_AUTHOR_DATE
  })

  // Quatre commits propres, puis main avance de deux : ↑4 ↓2.
  git(repo, 'switch', '-q', '-c', 'en-cours')
  for (let i = 1; i <= 4; i += 1) {
    at(1_700_000_000 + i * 60)
    write(repo, `c${i}.ts`, `${i}\n`)
    commitAll(repo, `c${i}`)
  }
  git(repo, 'switch', '-q', 'main')
  at(1_700_000_600)
  write(repo, 'm1.ts', 'm1\n')
  commitAll(repo, 'm1')

  // Distante seule, du travail que main n'a pas.
  git(repo, 'switch', '-q', '-c', 'distante')
  at(1_700_001_000)
  write(repo, 'd.ts', 'd\n')
  commitAll(repo, 'd')
  // Distante seule, squashée dans main.
  git(repo, 'switch', '-q', 'main')
  git(repo, 'switch', '-q', '-c', 'distante-squashee')
  at(1_700_002_000)
  write(repo, 's.ts', 's\n')
  commitAll(repo, 's')
  git(repo, 'switch', '-q', 'main')
  at(1_700_003_000)
  write(repo, 's.ts', 's\n')
  commitAll(repo, 's squash')
  git(repo, 'branch', 'poussee', 'main')

  git(repo, 'push', '-q', 'origin', 'main', 'distante', 'distante-squashee', 'poussee')
  git(repo, 'remote', 'set-head', 'origin', 'main')
  git(repo, 'branch', '-q', '-D', 'distante', 'distante-squashee')
  delete process.env.GIT_COMMITTER_DATE
  delete process.env.GIT_AUTHOR_DATE
  return { repo, trees, remote }
}

test('les branches distantes seules : sans locale, HEAD et base exclues, fusion jugée comme les locales', async (t) => {
  const { repo } = withRemote(t)
  const branches = await looseBranches(repo, 'main', new Set(['main']))
  assert.deepEqual(
    branches.map((b) => `${b.name}:${b.remoteOnly ? 'distante' : 'locale'}:${b.merged}`).sort(),
    ['distante-squashee:distante:true', 'distante:distante:false', 'en-cours:locale:false', 'poussee:locale:true'],
  )
  const remote = branches.find((b) => b.name === 'distante')!
  assert.equal(remote.head, git(repo, 'rev-parse', 'origin/distante'))
})

const aheadBehind = await gitVersionAtLeast(2, 41)
for (const legacyGit of [false, true]) {
  const skip = !legacyGit && !aheadBehind && '`%(ahead-behind)` demande git 2.41'
  test(`les faits d'une branche sans arbre : date, avance, retard, trois derniers commits${legacyGit ? ' (git antérieur à 2.41)' : ''}`, { skip }, async (t) => {
    const { repo } = withRemote(t)
    const branches = await looseBranches(repo, 'main', new Set(['main']))
    const facts = await branchFacts(repo, 'main', branches, { legacyGit })

    const local = facts.get('en-cours')!
    assert.deepEqual(
      { at: local.lastCommitAt, ahead: local.ahead, behind: local.behind, subject: local.subject },
      { at: 1_700_000_240_000, ahead: 4, behind: 2, subject: 'c4' },
    )
    assert.deepEqual(local.recentCommits.map((c) => `${c.subject}@${c.ts}`), ['c4@1700000240000', 'c3@1700000180000', 'c2@1700000120000'])
    const head = git(repo, 'rev-parse', 'en-cours')
    assert.deepEqual([local.recentCommits[0]!.hash, local.recentCommits[0]!.shortHash], [head, git(repo, 'rev-parse', '--short', head)])

    const remote = facts.get('distante')!
    assert.deepEqual(
      { at: remote.lastCommitAt, ahead: remote.ahead, behind: remote.behind, commits: remote.recentCommits.map((c) => c.subject) },
      { at: 1_700_001_000_000, ahead: 1, behind: 1, commits: ['d'] },
    )
    // Fusionnée par fast-forward : rien en avance, aucun commit propre.
    const pushed = facts.get('poussee')!
    assert.deepEqual([pushed.ahead, pushed.behind, pushed.recentCommits], [0, 0, []])
  })
}

test("le service rend les branches sans attendre leurs faits, puis les complète ; ils survivent à un recalcul", async (t) => {
  const { repo } = withRemote(t)
  const dir = mkdtempSync(join(tmpdir(), 'solera-worktree-db-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { db, sqlite } = openDatabase(join(dir, 'test.sqlite'))
  runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
  t.after(() => sqlite.close())
  db.insert(users).values({ id: 'owner', username: 'owner', displayName: 'owner', passwordHash: '', createdAt: 1 }).run()
  db.insert(projects).values({ id: 'project', name: 'project', workspacePath: repo, ownerId: 'owner', visibility: 'private', createdAt: 1 }).run()
  const project = db.select().from(projects).where(sqlEq(projects.id, 'project')).get()!
  const service = new WorktreeStatusService(db, new EventLog(db))

  const first = await service.get(project)
  assert.equal(first.branchesPending, true, 'les faits se lisent après la liste')
  assert.ok(first.branches.every((b) => b.lastCommitAt === null && b.ahead === null && b.recentCommits.length === 0))
  assert.deepEqual(first.branches.filter((b) => b.remoteOnly).map((b) => b.name).sort(), ['distante', 'distante-squashee'])

  let list = first
  for (let i = 0; i < 50 && list.branchesPending; i += 1) {
    await new Promise((done) => setTimeout(done, 50))
    list = await service.get(project)
  }
  assert.equal(list.branchesPending, false)
  assert.equal(list.fresh, true)
  const local = list.branches.find((b) => b.name === 'en-cours')!
  assert.deepEqual([local.ahead, local.behind, local.lastCommitAt, local.subject, local.recentCommits.length], [4, 2, 1_700_000_240_000, 'c4', 3])

  // Un recalcul garde les faits des branches dont ni la tête ni la base n'ont bougé.
  service.forget(project.id)
  const again = await service.get(project)
  assert.equal(again.branchesPending, false)
  assert.equal(again.branches.find((b) => b.name === 'en-cours')?.ahead, 4)

  // La suppression en lot ne connaît que les locales : une distante ne se supprime pas.
  const judged = await service.looseBranches(project)
  assert.ok(judged.branches.every((b) => !b.remoteOnly))
})

test('la taille sur disque : du sous nice, ou le parcours des fichiers, voit les octets écrits', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'solera-disk-usage-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  write(dir, 'deep/blob.bin', 'x'.repeat(200_000))
  write(dir, 'small.txt', 'y')

  assert.ok((await measureDisk(dir))! >= 200_000)
  assert.ok((await walkSize(dir)) >= 200_000)
  assert.equal(await measureDisk(join(dir, 'nowhere')), null, 'un dossier absent ne se mesure pas')
})

test('la taille sur disque : mesurée en fond, une à la fois, gardée dix minutes, oubliée sur demande', async () => {
  let now = 1_000
  let running = 0
  let peak = 0
  const calls: string[] = []
  const sizes = new Map([['/a', 10], ['/b', 20]])
  let gate: Promise<void> = Promise.resolve()
  const disk = new DiskUsage({
    now: () => now,
    measure: async (path) => {
      calls.push(path)
      running++
      peak = Math.max(peak, running)
      await gate
      running--
      if (path === '/broken') throw new Error('du a échoué')
      return sizes.get(path) ?? null
    },
  })

  // Rien n'attend la mesure : la première lecture rend null et la met en file.
  assert.deepEqual(disk.read('/a'), { bytes: null, pending: true })
  assert.deepEqual(disk.read('/b'), { bytes: null, pending: true })
  assert.deepEqual(disk.read('/a'), { bytes: null, pending: true }, 'une seule mesure en file par chemin')
  await disk.idle()
  assert.deepEqual(calls, ['/a', '/b'])
  assert.equal(peak, 1, 'une mesure à la fois, la machine est partagée')
  assert.deepEqual(disk.read('/a'), { bytes: 10, pending: false })

  // Dans les dix minutes, resservie sans remesurer.
  now += 9 * 60_000
  assert.deepEqual(disk.read('/b'), { bytes: 20, pending: false })
  await disk.idle()
  assert.equal(calls.length, 2)

  // Au-delà, l'ancienne valeur reste servie le temps de la suivante.
  now += 2 * 60_000
  sizes.set('/b', 25)
  assert.deepEqual(disk.read('/b'), { bytes: 20, pending: false })
  await disk.idle()
  assert.deepEqual(disk.read('/b'), { bytes: 25, pending: false })

  // Une mesure en échec vaut null, sans que la liste attende pour toujours.
  disk.read('/broken')
  await disk.idle()
  assert.deepEqual(disk.read('/broken'), { bytes: null, pending: false })

  // Oubliée (un arbre nettoyé), la taille repart de rien ; une mesure en vol au moment
  // de l'oubli ne la ramène pas.
  let release!: () => void
  gate = new Promise((done) => { release = done })
  now += 11 * 60_000
  disk.read('/a')
  await new Promise((done) => setImmediate(done))
  disk.forget('/a')
  release()
  await disk.idle()
  assert.deepEqual(disk.read('/a'), { bytes: null, pending: true })
  await disk.idle()
  assert.deepEqual(disk.read('/a'), { bytes: 10, pending: false })
})

test('le service rend la liste sans attendre les tailles, puis la complète ; le nettoyage les oublie', async (t) => {
  const { repo, trees } = repository(t)
  const dir = mkdtempSync(join(tmpdir(), 'solera-worktree-size-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { db, sqlite } = openDatabase(join(dir, 'test.sqlite'))
  runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
  t.after(() => sqlite.close())
  db.insert(users).values({ id: 'owner', username: 'owner', displayName: 'owner', passwordHash: '', createdAt: 1 }).run()
  db.insert(projects).values({ id: 'project', name: 'project', workspacePath: repo, ownerId: 'owner', visibility: 'private', createdAt: 1 }).run()
  const projectRow = db.select().from(projects).where(sqlEq(projects.id, 'project')).get()!

  const heavy = addTree(repo, trees, 'feat/heavy')
  write(heavy, 'build/blob.bin', 'x'.repeat(300_000))
  addTree(repo, trees, 'feat/vanished')
  db.insert(worktrees).values({ id: 'wt-ghost', projectId: 'project', name: 'feat/ghost', path: join(trees, 'ghost'), baseRef: 'HEAD', createdBy: 'owner', createdAt: 1 }).run()

  const disk = new DiskUsage()
  const status = new WorktreeStatusService(db, new EventLog(db), undefined, disk)

  // Le calcul git ne demande aucune taille : seule la lecture pour l'affichage en lance.
  const bare = await status.get(projectRow)
  assert.deepEqual([bare.rootSizeBytes, bare.sizesPending], [null, false])
  assert.ok(bare.worktrees.every((w) => w.sizeBytes === null))
  await disk.idle()
  assert.equal(disk.read(heavy).pending, true, 'rien n\'a été mesuré')

  const first = await status.sized(projectRow)
  assert.equal(first.fresh, true)
  assert.equal(first.sizesPending, true)
  assert.equal(first.rootSizeBytes, null)
  assert.ok(first.worktrees.every((w) => w.sizeBytes === null))

  await disk.idle()
  const next = await status.sized(projectRow)
  const byName = new Map(next.worktrees.map((w) => [w.name, w]))
  assert.equal(next.fresh, true, 'une taille complétée ne périme pas la liste')
  assert.equal(next.sizesPending, false)
  assert.ok(byName.get('feat/heavy')!.sizeBytes! >= 300_000)
  assert.equal(byName.get('feat/ghost')!.sizeBytes, null, 'un arbre introuvable ne se mesure pas')
  assert.ok(next.rootSizeBytes! > 0)

  // Parti hors de Solera : la liste le voit introuvable, et sa taille est oubliée.
  const vanished = byName.get('feat/vanished')!.path
  assert.ok(disk.read(vanished).bytes! > 0)
  rmSync(vanished, { recursive: true, force: true })
  status.forget(projectRow.id)
  assert.equal((await status.sized(projectRow)).worktrees.find((w) => w.path === vanished)?.state, 'missing')
  assert.deepEqual(disk.read(vanished), { bytes: null, pending: true })

  const terminals = { underCwd: () => [] as string[], close: () => {} } as unknown as TerminalManager
  const cleanup = new WorktreeCleanup(db, join(dir, 'process-origins'), status, terminals, { dropCheckpoints: async () => {}, releaseRunner: async () => true })
  await cleanup.run(projectRow, { path: heavy, deleteBranch: false, stopServices: false })
  assert.deepEqual(disk.read(heavy), { bytes: null, pending: true }, 'un arbre nettoyé se remesure s\'il revient au même chemin')
  await disk.idle()
})

/** Une base migrée avec le propriétaire et le projet sur `repo`. */
function database(t: TestContext, repo: string) {
  const dir = mkdtempSync(join(tmpdir(), 'solera-worktree-card-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { db, sqlite } = openDatabase(join(dir, 'test.sqlite'))
  runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
  t.after(() => sqlite.close())
  db.insert(users).values({ id: 'owner', username: 'owner', displayName: 'owner', passwordHash: '', createdAt: 1 }).run()
  db.insert(projects).values([
    { id: 'project', name: 'project', workspacePath: repo, ownerId: 'owner', visibility: 'private', createdAt: 1 },
    { id: 'other', name: 'other', workspacePath: join(dir, 'other'), ownerId: 'owner', visibility: 'private', createdAt: 1 },
  ]).run()
  const card = (id: string, number: number, projectId = 'project') =>
    ({ id, projectId, number, title: `Carte ${number}`, description: '', column: 'in_progress', position: number, createdBy: 'owner', createdAt: 1, updatedAt: 1 }) as never
  db.insert(cards).values([card('k153', 153), card('k154', 154), card('k155', 155), card('k157', 157, 'other')]).run()
  return { db, dir, projectRow: db.select().from(projects).where(sqlEq(projects.id, 'project')).get()! }
}

test("la carte d'un arbre et d'une branche : session, création, nom", async (t) => {
  const { repo, trees } = repository(t)
  const { db, projectRow } = database(t, repo)

  const row = (id: string, name: string, path: string, cardId: string | null, removedAt: number | null = null) =>
    db.insert(worktrees).values({ id, projectId: 'project', name, path, baseRef: 'main', createdBy: 'owner', createdAt: 1, removedAt, cardId }).run()
  const session = (id: string, worktreeId: string, cardId: string | null, updatedAt: number) =>
    db.insert(conversations).values({ id, projectId: 'project', userId: 'owner', title: id, agent: 'claude', config: '{}', status: 'idle', worktreeId, cardId, createdAt: 1, updatedAt }).run()

  // La session la plus récente qui traite une carte l'emporte sur la carte de création
  // et sur le nom ; une session plus récente sans carte ne l'efface pas.
  row('wt-a', 'feat/153-a', addTree(repo, trees, 'feat/153-a'), 'k154')
  session('s-old', 'wt-a', 'k154', 1)
  session('s-new', 'wt-a', 'k155', 2)
  session('s-none', 'wt-a', null, 3)
  // Sans session : la carte donnée à la création, plutôt que le nom.
  row('wt-b', 'feat/153-b', addTree(repo, trees, 'feat/153-b'), 'k154')
  // Ni session ni carte de création : le numéro du nom, s'il désigne une carte du projet.
  addTree(repo, trees, 'feat/153-c')
  addTree(repo, trees, 'feat/999-d')
  addTree(repo, trees, 'fix/sans-numero')
  // Une carte de création effacée ne compte plus : on retombe sur le nom.
  row('wt-e', 'feat/155-e', addTree(repo, trees, 'feat/155-e'), 'k-effacee')

  // Les branches sans arbre suivent la même règle, par l'arbre retiré qui les portait.
  git(repo, 'branch', 'feat/155-loose', 'main')
  git(repo, 'branch', 'feat/old', 'main')
  row('wt-old', 'feat/old', join(trees, 'old'), 'k154', 5)
  git(repo, 'branch', 'feat/153-done', 'main')
  row('wt-done', 'feat/153-done', join(trees, 'done'), 'k154', 5)
  session('s-done', 'wt-done', 'k155', 4)
  // Le numéro d'une carte d'un autre projet ne désigne rien ici.
  git(repo, 'branch', 'feat/157-ailleurs', 'main')

  const service = new WorktreeStatusService(db, new EventLog(db))
  const first = await service.get(projectRow)
  assert.equal(first.branchesPending, true)
  // La liste que les faits des branches complètent garde leurs cartes.
  let list = first
  for (let i = 0; i < 50 && list.branchesPending; i += 1) {
    await new Promise((done) => setTimeout(done, 50))
    list = await service.get(projectRow)
  }
  assert.equal(list.branchesPending, false)
  assert.deepEqual(
    first.branches.map((b) => [b.name, b.card?.number ?? null, b.cardSource]),
    list.branches.map((b) => [b.name, b.card?.number ?? null, b.cardSource]),
  )
  const ofTree = Object.fromEntries(list.worktrees.map((w) => [w.name, [w.card?.number ?? null, w.cardSource]]))
  assert.deepEqual(ofTree, {
    'feat/153-a': [155, 'session'],
    'feat/153-b': [154, 'created'],
    'feat/153-c': [153, 'name'],
    'feat/999-d': [null, null],
    'fix/sans-numero': [null, null],
    'feat/155-e': [155, 'name'],
  })
  assert.deepEqual(list.worktrees.find((w) => w.name === 'feat/153-a')?.card, { id: 'k155', number: 155 })

  const ofBranch = Object.fromEntries(list.branches.map((b) => [b.name, [b.card?.number ?? null, b.cardSource]]))
  assert.deepEqual(ofBranch, {
    'feat/155-loose': [155, 'name'],
    'feat/old': [154, 'created'],
    'feat/153-done': [155, 'session'],
    'feat/157-ailleurs': [null, null],
  })
})

test("un arbre créé pour une carte la garde, si elle est du projet", async (t) => {
  const { repo } = repository(t)
  const { db, dir, projectRow } = database(t, repo)
  const ctx = { db, config: { paths: { worktrees: join(dir, 'worktrees') } } } as never

  const mine = await createWorktree(ctx, projectRow, 'owner', 'feat/153-mine', 'main', 'k153')
  assert.equal(mine.cardId, 'k153')
  const foreign = await createWorktree(ctx, projectRow, 'owner', 'feat/x', 'main', 'k157')
  assert.equal(foreign.cardId, null, "la carte d'un autre projet n'est pas retenue")
  const none = await createWorktree(ctx, projectRow, 'owner', 'feat/y', 'main', null)
  assert.equal(none.cardId, null)
  assert.equal(db.select().from(worktrees).where(sqlEq(worktrees.id, mine.id)).get()?.cardId, 'k153')
})
