import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { SOLERA_WORKTREE_LOCK, finishInterruptedRemovals, removeWorktree, worktreeAdminDir } from '../src/git.js'
import { listWorktrees } from '../src/worktrees/assess.js'

/**
 * Un retrait de worktree coupé en route (#434).
 *
 * `git worktree remove` tué au bout du délai de 15 s laissait l'arbre à moitié effacé :
 * plus de sources, des restes de `node_modules`, et git qui le connaît encore. L'arbre
 * paraissait modifié et le retrait automatique le gardait pour toujours. Ce qu'on garde
 * ici : un retrait forcé coupé est fini sur place, et celui qu'un daemon arrêté a laissé
 * l'est au passage suivant.
 */

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' })
}

const exists = (path: string) => stat(path).then(() => true, () => false)

async function repoWithTree(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'solera-worktree-remove-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const repo = join(dir, 'repo')
  await mkdir(join(repo, 'apps'), { recursive: true })
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'user.name', 'Tim')
  git(repo, 'config', 'user.email', 'tim@example.test')
  await writeFile(join(repo, 'apps', 'a.txt'), 'a\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'Le premier')
  const tree = join(dir, 'worktrees', 'feat__arbre')
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/arbre', tree)
  await mkdir(join(tree, 'node_modules', 'paquet'), { recursive: true })
  await writeFile(join(tree, 'node_modules', 'paquet', 'index.js'), '\n')
  return { repo, tree }
}

test('un retrait forcé que git ne mène pas au bout est fini sur place', async (t) => {
  const { repo, tree } = await repoWithTree(t)

  // Un délai d'une milliseconde tue git avant qu'il ait fini : le cas du disque lent.
  await removeWorktree(repo, tree, true, { timeout: 1 })

  assert.equal(await exists(tree), false, 'le dossier est parti')
  assert.equal((await listWorktrees(repo)).some((entry) => entry.path === tree), false, 'git ne le connaît plus')
})

test('un git déclaré tué au délai alors qu’il a fini ne fait pas échouer le retrait', async (t) => {
  // Le délai tombe parfois après que git a retiré l'entrée (#719) : rare, d'où la boucle,
  // et des délais de quelques millisecondes pour balayer cette fenêtre.
  const { repo } = await repoWithTree(t)
  for (let i = 0; i < 60; i++) {
    const tree = join(repo, '..', 'worktrees', `boucle-${i}`)
    git(repo, 'worktree', 'add', '-q', '-b', `boucle/${i}`, tree)
    await removeWorktree(repo, tree, true, { timeout: 1 + (i % 6) })
    assert.equal(await exists(tree), false)
  }
  assert.equal((await listWorktrees(repo)).some((entry) => entry.path.includes('boucle-')), false)
})

test('un retrait interrompu par un daemon arrêté est fini au passage suivant', async (t) => {
  const { repo, tree } = await repoWithTree(t)
  const admin = await worktreeAdminDir(repo, tree)
  assert.ok(admin)
  // Ce que laisse un daemon tué en route : le marqueur, les sources effacées, les
  // `node_modules` entamés, et l'entrée de git.
  await writeFile(join(admin, 'solera-removing'), '')
  await rm(join(tree, 'apps'), { recursive: true })
  await rm(join(tree, '.git'))

  assert.deepEqual(await finishInterruptedRemovals(repo), [tree])
  assert.equal(await exists(tree), false)
  assert.equal((await listWorktrees(repo)).some((entry) => entry.path === tree), false)
  assert.deepEqual(await finishInterruptedRemovals(repo), [], 'rien à refaire')
})

test('un arbre sans marqueur n’est jamais touché, même à moitié vide', async (t) => {
  const { repo, tree } = await repoWithTree(t)
  await rm(join(tree, 'apps'), { recursive: true })

  assert.deepEqual(await finishInterruptedRemovals(repo), [])
  assert.equal(await exists(join(tree, 'node_modules')), true)
})

test('un retrait que git refuse ne laisse pas de marqueur', async (t) => {
  const { repo, tree } = await repoWithTree(t)
  git(repo, 'worktree', 'lock', '--reason', 'à moi', tree)

  await assert.rejects(removeWorktree(repo, tree, true))
  assert.deepEqual(await finishInterruptedRemovals(repo), [], 'le verrou d’une personne garde l’arbre')
  assert.equal(await exists(join(tree, 'apps', 'a.txt')), true)
})

test('un git coupé ne finit pas le retrait d’un arbre qu’une personne a verrouillé', async (t) => {
  const { repo, tree } = await repoWithTree(t)
  git(repo, 'worktree', 'lock', '--reason', 'à moi', tree)

  // Coupé au délai ou refusé par git : dans les deux cas, rien n'est effacé.
  await assert.rejects(removeWorktree(repo, tree, true, { timeout: 1 }))
  assert.equal(await exists(join(tree, 'apps', 'a.txt')), true)
  assert.equal(await exists(join(tree, 'node_modules', 'paquet', 'index.js')), true)
})

test('un marqueur resté sur un arbre verrouillé par une personne ne le fait pas effacer', async (t) => {
  const { repo, tree } = await repoWithTree(t)
  const admin = await worktreeAdminDir(repo, tree)
  assert.ok(admin)
  // Le daemon est mort entre le marqueur et git, puis une personne a verrouillé l'arbre.
  await writeFile(join(admin, 'solera-removing'), '')
  git(repo, 'worktree', 'lock', '--reason', 'à moi', tree)

  assert.deepEqual(await finishInterruptedRemovals(repo), [])
  assert.equal(await exists(join(tree, 'apps', 'a.txt')), true)
})

test('le verrou de Solera ne retient pas un retrait interrompu', async (t) => {
  const { repo, tree } = await repoWithTree(t)
  const admin = await worktreeAdminDir(repo, tree)
  assert.ok(admin)
  await writeFile(join(admin, 'solera-removing'), '')
  git(repo, 'worktree', 'lock', '--reason', SOLERA_WORKTREE_LOCK, tree)

  assert.deepEqual(await finishInterruptedRemovals(repo), [tree])
  assert.equal(await exists(tree), false)
})

test('un worktree verrouillé par Solera dont le dossier a disparu se retire encore', async (t) => {
  const { repo, tree } = await repoWithTree(t)
  const admin = await worktreeAdminDir(repo, tree)
  assert.ok(admin)
  git(repo, 'worktree', 'lock', '--reason', SOLERA_WORKTREE_LOCK, tree)
  await rm(tree, { recursive: true, force: true })

  await removeWorktree(repo, tree, true)
  assert.equal(await exists(admin), false)
  assert.doesNotMatch(git(repo, 'worktree', 'list'), /feat__arbre/)
})

test('le verrou posé par une personne reste', async (t) => {
  const { repo, tree } = await repoWithTree(t)
  git(repo, 'worktree', 'lock', '--reason', 'sur une clé USB', tree)

  await assert.rejects(removeWorktree(repo, tree, true), /locked/)
  assert.equal(await exists(tree), true)
  assert.match(git(repo, 'worktree', 'list'), /feat__arbre.*locked/)
})
