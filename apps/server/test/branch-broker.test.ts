import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { eq } from 'drizzle-orm'
import { agentRequests, cardReviews, cards, pushApprovals, conversationPaths, conversations, openDatabase, projects, runMigrations, users, worktrees } from '@solera/db'
import { DEFAULT_CLAUDE_CONFIG, MAX_DECISION_CONTEXT_CHARS } from '@solera/protocol'
import type { Config } from '../src/config.js'
import { Decisions } from '../src/decisions/decisions.js'
import { EventLog } from '../src/events/event-log.js'
import { BranchBroker, CI_PUSH_OPTIONS } from '../src/reviews/branch-broker.js'
import { ForgeError, type Forge } from '../src/reviews/forge.js'
import { Refusal } from '../src/sessions/refusal.js'

/**
 * Le broker de push (#417) : le serveur pousse la branche de la session, jamais en force,
 * et ouvre sa PR. Un vrai git et une forge locale (un dépôt nu) : c'est elle qui refuse
 * ce qui n'avance pas en avance rapide.
 */

const BRANCH = 'feat/7-monter-vite'

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
  }).trim()

async function harness(t: TestContext, { parent = false }: { parent?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'solera-broker-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const repo = join(dir, 'repo')
  git(dir, 'init', '-q', '-b', 'main', repo)
  await writeFile(join(repo, 'a.txt'), 'un\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'départ')
  const origin = join(dir, 'origin.git')
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin)
  git(repo, 'remote', 'add', 'origin', origin)
  git(repo, 'push', '-q', 'origin', 'main')
  git(repo, 'fetch', '-q', 'origin')

  // L'arbre de la session, comme Solera le crée.
  const tree = join(dir, 'tree')
  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, tree, 'main')
  const commit = async (text: string) => {
    await writeFile(join(tree, 'a.txt'), text)
    git(tree, 'commit', '-qam', text)
    return git(tree, 'rev-parse', 'HEAD')
  }

  const { db, sqlite } = openDatabase(join(dir, 'test.sqlite'))
  runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
  t.after(() => sqlite.close())
  db.insert(users).values({ id: 'owner', username: 'owner', displayName: 'Tim', passwordHash: '', createdAt: 1 }).run()
  db.insert(projects)
    .values({ id: 'project', name: 'Nimbus', workspacePath: repo, ownerId: 'owner', visibility: 'private', createdAt: 1 })
    .run()
  db.insert(worktrees)
    .values({ id: 'tree', projectId: 'project', name: BRANCH, path: tree, baseRef: 'main', createdBy: 'owner', createdAt: 1 })
    .run()
  if (parent) {
    db.insert(cards)
      .values({
        id: 'parent', projectId: 'project', number: 6, title: 'Jalon vite', description: '', column: 'in_progress',
        position: 0, createdBy: 'owner', createdAt: 1, updatedAt: 1,
      })
      .run()
  }
  db.insert(cards)
    .values({
      id: 'card', projectId: 'project', number: 7, title: 'Monter vite', description: '', column: 'in_progress',
      position: 1, createdBy: 'owner', createdAt: 1, updatedAt: 1, parentId: parent ? 'parent' : null,
    })
    .run()
  for (const [id, worktreeId] of [['author', 'tree'], ['root', null]] as const) {
    db.insert(conversations)
      .values({
        id, projectId: 'project', userId: 'owner', title: id, agent: 'claude', cardId: 'card', worktreeId,
        config: JSON.stringify(DEFAULT_CLAUDE_CONFIG), status: 'idle', createdAt: 1, updatedAt: 1,
      })
      .run()
  }

  const opened: Array<{ head: string; base: string; title: string; body: string }> = []
  const forge: Forge = {
    readPullRequest: async () => {
      throw new ForgeError('no pull requests found')
    },
    mergePullRequest: async () => {},
    createPullRequest: async (_cwd, input) => {
      opened.push(input)
      return { number: 42, url: 'https://github.com/t/nimbus/pull/42' }
    },
  }
  const decisions = new Decisions({ db, config: { mcp: { decisions: true } } as unknown as Config }, new EventLog(db), new EventEmitter(), { dispatch: async () => {} })
  const broker = new BranchBroker(db, forge, undefined, () => decisions)
  const project = db.select().from(projects).get()!
  const session = (id: string) => db.select().from(conversations).all().find((row) => row.id === id)!
  const push = (id = 'author', payload: Record<string, unknown> = {}) => broker.push(session(id), project, payload)
  const open = (payload: Record<string, unknown>, id = 'author') => broker.openPullRequest(session(id), project, payload)
  const remote = (ref: string) => {
    try {
      return git(origin, 'rev-parse', '--verify', '-q', ref)
    } catch {
      return null
    }
  }
  return { db, dir, repo, origin, tree, commit, push, open, opened, remote, decisions }
}

test('broker : pousse la branche de l’arbre de la session, et le suivi local avec', async (t) => {
  const { repo, commit, push, remote } = await harness(t)
  const head = await commit('deux\n')

  assert.match(await push(), /poussée sur la forge/)
  assert.equal(remote(BRANCH), head)
  assert.equal(git(repo, 'rev-parse', `refs/remotes/origin/${BRANCH}`), head, 'origin/<branche> suit, pour que l’agent le voie')
  assert.match(await push(), /déjà à jour/)
})

test('broker : jamais en force ; le refus ramène la version distante', async (t) => {
  const { dir, origin, repo, tree, commit, push, remote } = await harness(t)
  await commit('deux\n')
  await push()

  // Quelqu'un d'autre avance la branche sur la forge.
  const other = join(dir, 'other')
  git(dir, 'clone', '-q', '-b', BRANCH, origin, other)
  await writeFile(join(other, 'b.txt'), 'ailleurs\n')
  git(other, 'add', '.')
  git(other, 'commit', '-qm', 'ailleurs')
  git(other, 'push', '-q', 'origin', BRANCH)
  const theirs = git(other, 'rev-parse', 'HEAD')

  // L'agent réécrit son commit : pousser écraserait celui d'à côté.
  await writeFile(join(tree, 'a.txt'), 'réécrit\n')
  git(tree, 'commit', '-q', '--amend', '-am', 'réécrit')
  await assert.rejects(push(), (err: Error) => err instanceof Refusal && /jamais en force/.test(err.message) && /git rebase origin\//.test(err.message))
  assert.equal(remote(BRANCH), theirs, 'la forge garde ses commits')
  assert.equal(git(repo, 'rev-parse', `refs/remotes/origin/${BRANCH}`), theirs, 'ramenée pour être intégrée')

  // Intégrée, elle repart en avance rapide.
  git(tree, 'merge', '-q', '--no-edit', '-X', 'ours', `origin/${BRANCH}`)
  assert.match(await push(), /poussée/)
  assert.equal(git(origin, 'merge-base', '--is-ancestor', theirs, BRANCH), '')
})

test('broker : ni la racine du projet, ni une branche de carte parente, ni une PR au vert', async (t) => {
  const { db, tree, commit, push } = await harness(t, { parent: true })
  await commit('deux\n')

  await assert.rejects(push('root'), /pas de worktree Solera/)
  await assert.rejects(push('author', { branch: 'main' }), /n'est la branche d'aucun de tes arbres/)

  db.insert(cardReviews)
    .values({
      id: 'review', projectId: 'project', cardId: 'card', authorConversationId: 'author', prNumber: 42, prUrl: '',
      branch: BRANCH, base: 'main', headSha: 'x', round: 1, maxRounds: 3, state: 'to_merge', createdAt: 1, updatedAt: 1,
    })
    .run()
  await assert.rejects(push(), /au vert/)
  db.delete(cardReviews).run()

  // L'arbre extrait la branche d'une carte parente : elle est au serveur seul.
  db.update(cards).set({ branch: 'parent/6-jalon-vite' }).run()
  db.update(worktrees).set({ name: 'parent/6-jalon-vite' }).run()
  git(tree, 'checkout', '-qb', 'parent/6-jalon-vite')
  await assert.rejects(push(), /branche de la carte #/)
})

test('broker : les hooks du dépôt ne tournent pas avec les identifiants du serveur', async (t) => {
  const { dir, repo, commit, push, remote } = await harness(t)
  const witness = join(dir, 'hook-ran')
  const hook = join(repo, '.git', 'hooks', 'pre-push')
  await writeFile(hook, `#!/bin/sh\ntouch '${witness}'\n`)
  await chmod(hook, 0o755)
  const head = await commit('deux\n')

  await push()
  assert.equal(remote(BRANCH), head)
  assert.equal(existsSync(witness), false)
})

test('broker : la PR s’ouvre une fois poussée, vers la branche de la parente', async (t) => {
  const { commit, push, open, opened } = await harness(t, { parent: true })
  await commit('deux\n')

  await assert.rejects(open({ title: 'Monter vite' }), /pas encore sur la forge/)
  await push()
  await commit('trois\n')
  await assert.rejects(open({ title: 'Monter vite' }), /pousse avec push_branch/)
  await push()
  await assert.rejects(open({ title: 'Monter vite', base: 'main' }), /vise `parent\/6-jalon-vite`/)
  await assert.rejects(open({}), /`title` est requis/)

  const text = await open({ title: 'Monter vite', body: 'Corps' })
  assert.match(text, /PR #42 ouverte/)
  assert.match(text, /request_review avec 42/)
  assert.deepEqual(opened, [{ head: BRANCH, base: 'parent/6-jalon-vite', title: 'Monter vite', body: 'Corps' }])
})

test('broker : sans parente, la PR vise la branche par défaut de la forge', async (t) => {
  const { commit, push, open, opened } = await harness(t)
  await commit('deux\n')
  await push()
  await open({ title: 'Monter vite' })
  assert.equal(opened[0]!.base, 'main')
})

test('broker : la branche vient de la base, pas du HEAD que l’agent écrit', async (t) => {
  const { db, dir, repo, tree, commit, push, open, remote } = await harness(t)
  // L'arbre d'une autre session, sur sa propre branche.
  const theirs = join(dir, 'theirs')
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/8-autre', theirs, 'main')
  db.insert(worktrees)
    .values({ id: 'theirs', projectId: 'project', name: 'feat/8-autre', path: theirs, baseRef: 'main', createdBy: 'owner', createdAt: 1 })
    .run()
  db.insert(conversations)
    .values({
      id: 'other', projectId: 'project', userId: 'owner', title: 'other', agent: 'claude', worktreeId: 'theirs',
      config: JSON.stringify(DEFAULT_CLAUDE_CONFIG), status: 'idle', createdAt: 1, updatedAt: 1,
    })
    .run()
  // L'agent a écrit dans cet arbre : il ne devient pas le sien pour autant.
  db.insert(conversationPaths).values({ conversationId: 'author', path: join(theirs, 'a.txt'), lastTs: 1 }).run()
  await assert.rejects(push('author', { branch: 'feat/8-autre' }), /n'est la branche d'aucun de tes arbres/)

  // Il pointe le HEAD de son arbre sur la branche de l'autre, et y commite.
  git(tree, 'symbolic-ref', 'HEAD', 'refs/heads/feat/8-autre')
  await commit('détourné\n')
  await assert.rejects(push(), /n'y pousse que `feat\/7-monter-vite`/)
  await assert.rejects(open({ title: 'x' }), /n'y pousse que `feat\/7-monter-vite`/)
  assert.equal(remote('feat/8-autre'), null)
})

test('broker : la branche par défaut se lit sur la forge, pas dans origin/HEAD', async (t) => {
  const { db, repo, origin, tree, commit, push } = await harness(t)
  // La forge tient `develop` pour sa branche par défaut ; l'agent fait croire `main` en local.
  git(repo, 'push', '-q', 'origin', 'main:refs/heads/develop')
  git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/develop')
  git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
  db.update(worktrees).set({ name: 'develop' }).run()
  git(tree, 'checkout', '-q', '-b', 'develop', '--no-track', 'origin/develop')
  await commit('sur develop\n')
  await assert.rejects(push(), /branche par défaut du dépôt/)
})

/** Un commit qui touche la CI de l'arbre. */
async function touchWorkflow(tree: string, text: string): Promise<string> {
  await mkdir(join(tree, '.github', 'workflows'), { recursive: true })
  await writeFile(join(tree, '.github', 'workflows', 'ci.yml'), text)
  git(tree, 'add', '.')
  git(tree, 'commit', '-qm', 'ci')
  return git(tree, 'rev-parse', 'HEAD')
}

test('broker : un push qui touche la CI attend l’accord, lié au commit exact', async (t) => {
  const { db, tree, commit, push, remote, decisions } = await harness(t)
  await commit('deux\n')
  await push()
  const before = remote(BRANCH)
  const head = await touchWorkflow(tree, 'on: push\n')

  assert.match(await push(), /Rien n'est poussé.*`\.github\/workflows\/ci\.yml`.*l'accord de l'utilisateur/s)
  assert.equal(remote(BRANCH), before, 'rien n’est parti')
  const approval = db.select().from(pushApprovals).get()!
  assert.equal(approval.headSha, head)
  const decision = db.select().from(agentRequests).where(eq(agentRequests.id, approval.decisionId)).get()!
  assert.equal(decision.kind, 'request_decision')
  assert.match(decision.payload, /on: push/, 'la décision montre le diff de la CI')
  assert.match(await push(), /attend toujours/)
  assert.equal(db.select().from(pushApprovals).all().length, 1, 'une seule demande par commit')

  await decisions.answer('owner', approval.decisionId, { option: CI_PUSH_OPTIONS.push, text: '' })
  assert.match(await push(), /poussée/)
  assert.equal(remote(BRANCH), head)

  // Un nouveau commit de CI redemande ; un commit sans CI part seul.
  await touchWorkflow(tree, 'on: pull_request\n')
  assert.match(await push(), /Rien n'est poussé/)
  assert.equal(db.select().from(pushApprovals).all().length, 2)
})

test('broker : un refus tient pour ce commit, et la décision de l’agent ne vaut pas accord', async (t) => {
  const { db, tree, push, remote, decisions } = await harness(t)
  await touchWorkflow(tree, 'on: push\n')
  await push()
  const approval = db.select().from(pushApprovals).get()!
  await decisions.answer('owner', approval.decisionId, { option: CI_PUSH_OPTIONS.refuse, text: '' })
  await assert.rejects(push(), /a refusé ce push/)
  assert.equal(remote(BRANCH), null)

  // Une décision « Pousser » que l'agent aurait déposée lui-même n'est liée à aucun commit.
  db.insert(agentRequests)
    .values({
      id: 'forged', projectId: 'project', conversationId: 'author', kind: 'request_decision', createdAt: 1, resolvedAt: 2,
      payload: JSON.stringify({ question: 'Pousser ?', options: [CI_PUSH_OPTIONS.push] }),
      answer: JSON.stringify({ by: 'user', option: CI_PUSH_OPTIONS.push }),
    })
    .run()
  await assert.rejects(push(), /a refusé ce push/)
})

test('broker : une CI déjà sur la forge ne redemande rien', async (t) => {
  const { repo, tree, commit, push, remote } = await harness(t)
  // La CI est sur main ; la branche de la session n'y touche pas.
  await mkdir(join(repo, '.github', 'workflows'), { recursive: true })
  await writeFile(join(repo, '.github', 'workflows', 'ci.yml'), 'on: push\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'ci sur main')
  git(repo, 'push', '-q', 'origin', 'main')
  git(tree, 'merge', '-q', '--ff-only', 'main')
  const head = await commit('deux\n')
  assert.match(await push(), /poussée/)
  assert.equal(remote(BRANCH), head)
})

test('broker : beaucoup de fichiers de CI et un long nom tiennent dans la décision', async (t) => {
  const { db, tree, push } = await harness(t)
  // Des noms longs et un diff bien au-delà du plafond.
  await mkdir(join(tree, '.github', 'workflows'), { recursive: true })
  for (let i = 0; i < 120; i++) {
    await writeFile(join(tree, '.github', 'workflows', `${'w'.repeat(180)}-${i}.yml`), `on: push # ${'x'.repeat(200)}\n`)
  }
  git(tree, 'add', '.')
  git(tree, 'commit', '-qm', 'ci')
  const head = git(tree, 'rev-parse', 'HEAD')

  assert.match(await push(), /Rien n'est poussé.*et 115 autres/s)
  const approval = db.select().from(pushApprovals).get()!
  const payload = JSON.parse(db.select().from(agentRequests).where(eq(agentRequests.id, approval.decisionId)).get()!.payload) as { context: string }
  assert.ok(payload.context.length <= MAX_DECISION_CONTEXT_CHARS, `${payload.context.length} caractères`)
  assert.match(payload.context, /… et 90 autres/)
  assert.match(payload.context, new RegExp(`git -C .* diff [0-9a-f]{40}\\.\\.\\.${head} -- \\.github/workflows/ \\.github/actions/`), 'tronqué, il dit où relire toute la CI du push')
})

test('broker : une autre décision en attente, le push dit qu’il attend', async (t) => {
  const { db, tree, push } = await harness(t)
  db.insert(agentRequests)
    .values({
      id: 'other', projectId: 'project', conversationId: 'author', kind: 'request_decision', createdAt: 1, settledAt: 1,
      payload: JSON.stringify({ question: 'Quelle couleur ?', context: '', options: [] }),
    })
    .run()
  await touchWorkflow(tree, 'on: push\n')
  await assert.rejects(push(), (err: Error) => err instanceof Refusal && /Rien n'est poussé/.test(err.message) && /Quelle couleur/.test(err.message) && /rappelle push_branch/.test(err.message))
  assert.equal(db.select().from(pushApprovals).all().length, 0)
  assert.equal(db.select().from(agentRequests).all().length, 1, 'rien ne reste de la demande refusée')
})

test('broker : une réponse en texte libre ne tranche rien, le push redemande', async (t) => {
  const { db, tree, push, remote, decisions } = await harness(t)
  await touchWorkflow(tree, 'on: push\n')
  await push()
  const first = db.select().from(pushApprovals).get()!
  await decisions.answer('owner', first.decisionId, { option: null, text: 'Montre-moi le diff complet' })
  assert.match(await push(), /sans choisir.*Montre-moi le diff complet.*redemande/s)
  assert.equal(remote(BRANCH), null)
  const second = db.select().from(pushApprovals).all().find((row) => row.decisionId !== first.decisionId)!
  await decisions.answer('owner', second.decisionId, { option: CI_PUSH_OPTIONS.push, text: '' })
  assert.match(await push(), /poussée/)
})
