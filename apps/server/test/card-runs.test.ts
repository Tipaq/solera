import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import Fastify from 'fastify'
import { eq } from 'drizzle-orm'
import {
  cardBlocks,
  cardNotes,
  cardReviews,
  cards,
  conversations,
  cardRunCards,
  cardRuns as cardRunsTable,
  openDatabase,
  projects,
  runMigrations,
  users,
  worktrees,
} from '@solera/db'
import {
  DEFAULT_CLAUDE_CONFIG,
  launchCardRunCardBodySchema,
  startCardRunBodySchema,
  updateCardRunBodySchema,
  type AgentConfig,
  type CardColumn,
  type ConversationStatus,
  type CardRunDto,
  isConfined,
} from '@solera/protocol'
import type { AgentRegistry } from '../src/agents/registry.js'
import { ENGINES, type EngineId } from '../src/environments/engines.js'
import type { Config } from '../src/config.js'
import { conflict, HttpError, registerErrorHandler } from '../src/http/errors.js'
import { registerCardRunRoutes } from '../src/http/routes/card-runs.js'
import { deriveStatus, layerCards, LAUNCH_GRACE_MS, type CardFacts } from '../src/card-runs/graph.js'
import { CardRuns, type CardRunNotifier } from '../src/card-runs/card-runs.js'
import type { SessionManager } from '../src/sessions/session-manager.js'
import { Environments } from '../src/environments/environments.js'

/**
 * Lancer un jalon (#72) : le serveur fait partir les enfants d'une carte parente dans
 * l'ordre de leurs liens « bloque », avec une concurrence bornée.
 *
 * Le dépôt est un vrai git avec une forge locale, parce que chaque carte part d'une
 * branche du jalon poussée sur la forge ; les sessions sont simulées.
 */

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
  }).trim()

/**
 * Le jalon #10 et ses enfants :
 *
 *   #11 ──▶ #12 ──▶ #14
 *   #13
 *   #15
 */
async function harness(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'solera-cardRuns-'))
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

  const { db, sqlite } = openDatabase(join(dir, 'test.sqlite'))
  runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
  t.after(() => sqlite.close())

  db.insert(users).values({ id: 'owner', username: 'owner', displayName: 'Tim', passwordHash: '', createdAt: 1 }).run()
  db.insert(projects)
    .values({ id: 'project', name: 'Nimbus', workspacePath: repo, ownerId: 'owner', visibility: 'private', createdAt: 1 })
    .run()
  const ids = new Map<number, string>()
  const addCard = (number: number, extra: Partial<typeof cards.$inferInsert> = {}) => {
    const id = `00000000-0000-4000-8000-0000000000${number}`
    ids.set(number, id)
    db.insert(cards)
      .values({
        id, projectId: 'project', number, title: `Carte ${number}`, description: '', column: 'todo', position: number,
        createdBy: 'owner', createdAt: 1, updatedAt: 1, acceptedAt: 1, ...extra,
      })
      .run()
    return id
  }
  const parentId = addCard(10, { title: 'Jalon vite', column: 'todo' })
  for (const n of [11, 12, 13, 14, 15]) addCard(n, { parentId })
  const block = (source: number, target: number) =>
    db.insert(cardBlocks).values({ sourceId: ids.get(source)!, targetId: ids.get(target)!, createdAt: 1 }).run()
  block(11, 12)
  block(12, 14)

  const sent: Array<{ id: string; text: string }> = []
  const bus = new EventEmitter()
  const environments = new Environments(db)
  const sessions = {
    statusBus: bus,
    sendMessage: async (id: string, _client: string, text: string) => {
      sent.push({ id, text })
    },
    // La création d'un fil résout les défauts du CLI (#120) : rien à résoudre ici.
    resolveDefaults: async (config: AgentConfig) => config,
    // La session prend l'environnement du projet, l'hôte ici.
    environments,
  } as unknown as SessionManager
  const registry = { adapter: () => ({ resolveDefaults: async (config: unknown) => config }) } as unknown as AgentRegistry
  const ctx = { db, config: { paths: { worktrees: join(dir, 'worktrees') } } as unknown as Config }
  const pushed: Array<{ title: string; body: string }> = []
  const notifier: CardRunNotifier = {
    dispatch: async (_user, notification) => {
      pushed.push({ title: notification.push.title, body: notification.push.body })
    },
  }
  const cardRuns = new CardRuns(ctx, sessions, registry, notifier)

  const card = (n: number) => db.select().from(cards).where(eq(cards.id, ids.get(n)!)).get()!
  const parent = () => card(10)
  const project = () => db.select().from(projects).where(eq(projects.id, 'project')).get()!
  const launch = (body: object = {}) => cardRuns.launch(parent(), project(), 'owner', startCardRunBodySchema.parse(body))
  const status = () => {
    const run = cardRuns.latestRun(parentId)!
    return Object.fromEntries(cardRuns.read(run).cards.map((entry) => [entry.number, entry.status]))
  }
  const sessionOf = (n: number) =>
    db.select().from(conversations).where(eq(conversations.cardId, ids.get(n)!)).all().at(-1)
  const setSession = (n: number, value: ConversationStatus) =>
    db.update(conversations).set({ status: value }).where(eq(conversations.id, sessionOf(n)!.id)).run()
  const setColumn = (n: number, column: CardColumn) =>
    db.update(cards).set({ column }).where(eq(cards.id, ids.get(n)!)).run()
  const notes = () => db.select().from(cardNotes).where(eq(cardNotes.cardId, parentId)).all().map((note) => note.body)

  const byHand = (n: number, body: object = {}) =>
    cardRuns.launchByHand(parent(), project(), 'owner', ids.get(n)!, launchCardRunCardBodySchema.parse(body))
  const openSession = (n: number, id: string) => {
    const now = Date.now()
    db.insert(conversations)
      .values({
        id, projectId: 'project', userId: 'owner', title: 'À la main', agent: 'claude', cardId: ids.get(n)!,
        config: JSON.stringify(DEFAULT_CLAUDE_CONFIG), status: 'running', createdAt: now, updatedAt: now,
      })
      .run()
  }

  return {
    db, repo, origin, ids, parentId, addCard, block, sent, pushed, cardRuns, environments, registry, card, parent, project, launch, byHand,
    status, sessionOf, setSession, setColumn, notes, openSession,
  }
}

test('jalon : les étages du graphe, et un cycle mis à part', () => {
  const { layers, cycle } = layerCards(
    ['a', 'b', 'c', 'd', 'x', 'y'],
    [
      { sourceId: 'a', targetId: 'b' },
      { sourceId: 'b', targetId: 'd' },
      { sourceId: 'c', targetId: 'd' },
      { sourceId: 'x', targetId: 'y' },
      { sourceId: 'y', targetId: 'x' },
      // Un bloqueur hors du jalon ne change pas l'étage.
      { sourceId: 'dehors', targetId: 'c' },
    ],
  )
  assert.deepEqual(Object.fromEntries(layers), { a: 0, c: 0, b: 1, d: 2 })
  assert.deepEqual(cycle, ['x', 'y'])
})

test('jalon : l’état d’une carte se déduit de sa session et de sa revue', () => {
  const now = 1_000_000
  const base: CardFacts = {
    column: 'in_progress', toClarify: false, launch: 'launched', launchedAt: now - LAUNCH_GRACE_MS * 2,
    blocked: false, session: { status: 'running' }, review: null,
  }
  const of = (facts: Partial<CardFacts>) => deriveStatus({ ...base, ...facts }, now)
  assert.deepEqual(of({}), { status: 'working', blockReason: null })
  assert.equal(of({ launch: 'queued', blocked: true }).status, 'waiting')
  assert.equal(of({ launch: 'queued' }).status, 'queued')
  assert.equal(of({ column: 'done' }).status, 'done')
  assert.equal(of({ toClarify: true }).blockReason, 'to_clarify')
  assert.equal(of({ session: { status: 'error' } }).blockReason, 'error')
  assert.equal(of({ session: { status: 'awaiting_input' }, review: 'reviewing' }).blockReason, 'awaiting_input')
  assert.equal(of({ session: { status: 'idle' }, review: 'reviewing' }).status, 'reviewing')
  assert.equal(of({ session: { status: 'idle' }, review: 'to_merge' }).status, 'merging')
  assert.equal(of({ session: { status: 'idle' }, review: 'escalated' }).blockReason, 'escalated')
  assert.equal(of({ session: { status: 'idle' }, review: 'merge_failed' }).blockReason, 'merge_failed')
  assert.equal(of({ session: { status: 'interrupted' }, review: 'changes' }).blockReason, 'interrupted')
  // Au repos sans PR : bloquée, sauf juste après le lancement.
  assert.equal(of({ session: { status: 'idle' } }).blockReason, 'idle')
  assert.equal(of({ session: { status: 'idle' }, launchedAt: now - 1000 }).status, 'working')
  assert.equal(of({ session: null }).blockReason, 'idle')
})

test('jalon : l’aperçu dit ce qui part, ce qui attend et ce qui est écarté', async (t) => {
  const { db, cardRuns, parent, addCard, parentId } = await harness(t)
  addCard(16, { parentId, acceptedAt: null })
  addCard(17, { parentId, column: 'done' })
  addCard(18, { parentId })
  addCard(19, { parentId: (await Promise.resolve(db.select().from(cards).where(eq(cards.number, 18)).get()!)).id })

  const plan = cardRuns.plan(parent())
  const by = Object.fromEntries(plan.cards.map((entry) => [entry.number, entry]))
  assert.equal(by[11]!.status, 'ready')
  assert.equal(by[11]!.layer, 0)
  assert.equal(by[12]!.status, 'waiting')
  assert.deepEqual(by[12]!.blockedBy.map((b) => b.number), [11])
  assert.equal(by[14]!.layer, 2)
  assert.equal(by[16]!.excludedReason, 'not_accepted')
  assert.equal(by[17]!.excludedReason, 'closed')
  assert.equal(by[18]!.status, 'ready', 'une enfant qui a des sous-cartes part avec sa session')
  assert.equal(by[18]!.excludedReason, null)
  assert.deepEqual(plan.cycle, [])
  assert.equal(plan.branch, 'parent/10-jalon-vite')
  assert.equal(by[19], undefined, 'une petite-fille ne part pas avec le jalon')
})

test('jalon : un cycle de blocages refuse le lancement', async (t) => {
  const { launch, block, cardRuns, parent } = await harness(t)
  block(14, 11)
  assert.deepEqual(cardRuns.plan(parent()).cycle, [11, 12, 14])
  await assert.rejects(launch(), (err: unknown) => err instanceof HttpError && err.code === 'card_run_cycle')
})

test('jalon : les cartes prêtes partent dans la limite de la concurrence, depuis la branche du jalon', async (t) => {
  const { db, repo, origin, launch, cardRuns, status, sent, sessionOf, card, notes } = await harness(t)

  await launch({ concurrency: 2 })
  await cardRuns.sweep()

  assert.deepEqual(status(), { 11: 'working', 13: 'working', 15: 'queued', 12: 'waiting', 14: 'waiting' })
  assert.equal(sent.length, 2)
  assert.match(sent[0]!.text, /Prends en charge la carte #11/)
  assert.match(sent[0]!.text, /étape de la carte #10 « Jalon vite »/)
  assert.equal(card(11).column, 'in_progress')

  // La branche du jalon est poussée, et l'arbre de la carte en part, sur sa propre branche.
  assert.ok(git(origin, 'rev-parse', '--verify', 'refs/heads/parent/10-jalon-vite'))
  const session = sessionOf(11)!
  const tree = db.select().from(worktrees).where(eq(worktrees.id, session.worktreeId!)).get()!
  assert.equal(tree.name, 'feat/11-carte-11')
  assert.equal(tree.baseRef, 'parent/10-jalon-vite')
  assert.equal(git(repo, 'rev-parse', 'feat/11-carte-11'), git(repo, 'rev-parse', 'parent/10-jalon-vite'))
  assert.match(notes()[0]!, /Pilotage lancé : 5 étape\(s\), 2 session\(s\)/)

  // Un second tour ne relance rien.
  await cardRuns.sweep()
  assert.equal(sent.length, 2)
  await assert.rejects(launch(), (err: unknown) => err instanceof HttpError && err.code === 'card_run_running')
})

test('jalon : une carte bloquée libère sa place et n’arrête que celles qui en dépendent', async (t) => {
  const { launch, cardRuns, status, sent, setSession, pushed, notes } = await harness(t)
  await launch({ concurrency: 2 })
  await cardRuns.sweep()

  setSession(11, 'error')
  await cardRuns.sweep()
  assert.deepEqual(status(), { 11: 'blocked', 13: 'working', 15: 'working', 12: 'waiting', 14: 'waiting' })
  assert.equal(sent.length, 3)
  assert.equal(pushed.length, 1)
  assert.match(pushed[0]!.title, /étape #11 bloquée/)
  assert.ok(notes().some((note) => /Carte #11 bloquée : sa session est en erreur\. #12, #14 l'attend/.test(note)))

  // Prévenu une seule fois pour la même raison.
  await cardRuns.sweep()
  assert.equal(pushed.length, 1)

  // Reprise : elle redemande une place, et ne passe pas devant celles déjà lancées.
  setSession(11, 'running')
  await cardRuns.sweep()
  assert.equal(status()[11], 'working')
})

test('jalon : une carte terminée débloque la suivante, qui part de la branche du jalon', async (t) => {
  const { launch, cardRuns, status, setColumn, sessionOf, db } = await harness(t)
  await launch({ concurrency: 2 })
  await cardRuns.sweep()
  assert.deepEqual(status(), { 11: 'working', 13: 'working', 15: 'queued', 12: 'waiting', 14: 'waiting' })

  // #11 terminée libère sa place et débloque #12 ; #15, d'un étage plus bas, passe d'abord.
  setColumn(11, 'done')
  await cardRuns.sweep()
  assert.deepEqual(status(), { 11: 'done', 13: 'working', 15: 'working', 12: 'queued', 14: 'waiting' })
  setColumn(13, 'done')
  await cardRuns.sweep()
  assert.equal(status()[12], 'working')
  const tree = db.select().from(worktrees).where(eq(worktrees.id, sessionOf(12)!.worktreeId!)).get()!
  assert.equal(tree.baseRef, 'parent/10-jalon-vite')
})

test('jalon : une étape terminée par la session mère ne se lance pas (#451)', async (t) => {
  const { launch, cardRuns, status, setColumn, sessionOf, sent } = await harness(t)
  await launch({ concurrency: 3 })
  // Terminée sans session avant le premier tour : la file ne la lance pas, et sa place va
  // à la suivante.
  setColumn(13, 'done')
  await cardRuns.sweep()
  assert.equal(status()[13], 'done')
  assert.equal(sessionOf(13), undefined)
  assert.deepEqual(sent.map((message) => /#(\d+)/.exec(message.text)?.[1]).sort(), ['11', '15'])
})

test('jalon : une étape qui a déjà sa session ne se relance pas, une passée en cours à la main si (#468)', async (t) => {
  const { launch, cardRuns, status, setColumn, sessionOf, sent, openSession } = await harness(t)
  await launch({ concurrency: 3 })
  // Une personne passe #15 en cours depuis le board, sans session : elle part quand même.
  setColumn(15, 'in_progress')
  // Une session se rattache à #13 pendant le lancement de #11, dans le même tour.
  const push = sent.push.bind(sent)
  sent.push = (...items) => {
    if (/#11\b/.test(items[0]?.text ?? '')) openSession(13, 'hand')
    return push(...items)
  }
  await cardRuns.sweep()
  assert.deepEqual(sent.map((message) => /#(\d+)/.exec(message.text)?.[1]).sort(), ['11', '15'])
  assert.equal(sessionOf(13)?.id, 'hand')
  // Le tour suivant l'adopte, sans en ouvrir une seconde.
  await cardRuns.sweep()
  assert.equal(status()[13], 'working')
  assert.equal(sent.length, 2)
})

test('jalon : une revue au plafond bloque sans notification de plus', async (t) => {
  const { db, launch, cardRuns, status, sessionOf, pushed, ids, setSession } = await harness(t)
  await launch({ concurrency: 1 })
  await cardRuns.sweep()
  setSession(11, 'idle')
  db.insert(cardReviews)
    .values({
      id: 'r', projectId: 'project', cardId: ids.get(11)!, authorConversationId: sessionOf(11)!.id, prNumber: 1,
      prUrl: 'u', branch: 'feat/11-carte-11', base: 'parent/10-jalon-vite', headSha: 'x', state: 'reviewing',
      createdAt: 1, updatedAt: 1,
    })
    .run()
  await cardRuns.sweep()
  assert.equal(status()[11], 'reviewing')
  db.update(cardReviews).set({ state: 'escalated' }).run()
  await cardRuns.sweep()
  assert.equal(status()[11], 'blocked')
  assert.equal(pushed.length, 0, 'la décision du plafond a déjà prévenu')
  assert.equal(status()[13], 'working')
})

test('jalon : pause, reprise, arrêt', async (t) => {
  const { launch, cardRuns, status, sent, parentId, setColumn } = await harness(t)
  await launch({ concurrency: 1 })
  await cardRuns.sweep()
  const run = cardRuns.latestRun(parentId)!
  const [active] = cardRuns.activeRuns('project').map((entry) => cardRuns.read(entry))
  assert.equal(active?.cardNumber, 10, 'le bandeau nomme la parente')
  assert.equal(active?.cardTitle, 'Jalon vite')
  await cardRuns.update(run, 'owner', { state: 'paused' })
  assert.equal(cardRuns.activeRuns('project').length, 1, 'un jalon en pause reste lancé')
  setColumn(11, 'done')
  await cardRuns.sweep()
  assert.equal(sent.length, 1, 'rien ne part en pause')
  assert.equal(status()[12], 'queued')

  await cardRuns.update(cardRuns.latestRun(parentId)!, 'owner', { state: 'running' })
  await cardRuns.sweep()
  assert.equal(sent.length, 2)

  const stopped = await cardRuns.update(cardRuns.latestRun(parentId)!, 'owner', { state: 'stopped' })
  assert.equal(stopped.state, 'stopped')
  assert.equal(cardRuns.activeRuns('project').length, 0, 'un jalon arrêté n’a plus de bandeau')
  setColumn(12, 'done')
  await cardRuns.sweep()
  assert.equal(sent.length, 2, 'un jalon arrêté ne lance plus rien')
  await assert.rejects(cardRuns.update(cardRuns.latestRun(parentId)!, 'owner', { state: 'running' }), /ended/)
})

test('jalon : une carte déjà au travail est suivie sans être relancée, et le jalon se termine', async (t) => {
  const { db, launch, cardRuns, status, sent, ids, setColumn, parentId, notes } = await harness(t)
  const now = Date.now()
  db.insert(conversations)
    .values({
      id: 'deja', projectId: 'project', userId: 'owner', title: 'À la main', agent: 'claude', cardId: ids.get(13)!,
      config: JSON.stringify(DEFAULT_CLAUDE_CONFIG), status: 'running', createdAt: now, updatedAt: now,
    })
    .run()
  assert.equal(cardRuns.plan((await Promise.resolve(db.select().from(cards).where(eq(cards.id, parentId)).get()!))).cards.find((c) => c.number === 13)!.status, 'running')

  await launch({ concurrency: 2 })
  await cardRuns.sweep()
  assert.equal(status()[13], 'working')
  assert.equal(status()[11], 'working')
  assert.equal(sent.length, 1, 'seule #11 est lancée : #13 occupe déjà une place')

  for (const n of [11, 12, 13, 14, 15]) setColumn(n, 'done')
  await cardRuns.sweep()
  const run = db.select().from(cardRunsTable).get()!
  assert.equal(run.state, 'finished')
  assert.ok(run.endedAt)
  assert.ok(notes().some((note) => note.startsWith('Pilotage terminé')))
  assert.equal(db.select().from(cardRunCards).all().length, 5)
})

test('jalon : une enfant ajoutée après le lancement entre dans la file', async (t) => {
  const { launch, cardRuns, status, addCard, parentId } = await harness(t)
  await launch({ concurrency: 1 })
  await cardRuns.sweep()
  addCard(20, { parentId })
  await cardRuns.sweep()
  assert.equal(status()[20], 'queued')
})

// --- à la main, bascule de mode, confinement, lancement d'une carte (#186) -----------

const refused = (code: string) => (err: unknown) => err instanceof HttpError && err.code === code

test('jalon à la main : le tour ne lance rien, adopte une session ouverte ailleurs, et termine', async (t) => {
  const { launch, cardRuns, status, sent, openSession, setColumn, parentId, notes, db } = await harness(t)
  const run = await launch({ mode: 'manual' })
  assert.equal(run.mode, 'manual')
  await cardRuns.sweep()
  assert.equal(sent.length, 0, 'à la main, le pilotage ne lance rien')
  assert.deepEqual(status(), { 11: 'queued', 13: 'queued', 15: 'queued', 12: 'waiting', 14: 'waiting' })
  assert.match(notes()[0]!, /Pilotage lancé à la main/)

  openSession(13, 'ouverte')
  await cardRuns.sweep()
  assert.equal(status()[13], 'working', 'une session ouverte depuis le board est adoptée')
  assert.equal(cardRuns.read(cardRuns.latestRun(parentId)!).cards.find((c) => c.number === 13)!.conversationId, 'ouverte')

  for (const n of [11, 12, 13, 14, 15]) setColumn(n, 'done')
  await cardRuns.sweep()
  assert.equal(db.select().from(cardRunsTable).get()!.state, 'finished')
  assert.equal(sent.length, 0)
})

test('jalon : la bascule à la main ↔ autonome en cours de route', async (t) => {
  const { launch, cardRuns, status, sent, parentId, setColumn, notes } = await harness(t)
  await launch({ mode: 'manual', concurrency: 1 })
  await cardRuns.sweep()
  assert.equal(sent.length, 0)

  const auto = await cardRuns.update(cardRuns.latestRun(parentId)!, 'owner', { mode: 'auto' })
  assert.equal(auto.mode, 'auto')
  await cardRuns.sweep()
  assert.equal(sent.length, 1, 'passé en autonome, le tour reprend les lancements')
  assert.equal(status()[11], 'working')
  assert.ok(notes().some((note) => /^Pilotage passé en autonome/.test(note)))

  const manual = await cardRuns.update(cardRuns.latestRun(parentId)!, 'owner', { mode: 'manual' })
  assert.equal(manual.mode, 'manual')
  setColumn(11, 'done')
  await cardRuns.sweep()
  assert.equal(sent.length, 1, 'repassé à la main, plus aucun lancement')
  assert.equal(status()[13], 'queued')
  assert.ok(notes().some((note) => /^Pilotage repassé à la main/.test(note)))

  // Le même mode ne laisse pas de note.
  const before = notes().length
  await cardRuns.update(cardRuns.latestRun(parentId)!, 'owner', { mode: 'manual' })
  assert.equal(notes().length, before)
})

test('jalon : le confinement se change en cours de route, revérifié, pour les prochains lancements', async (t) => {
  const { launch, cardRuns, parentId, environments, notes, sessionOf, setColumn } = await harness(t)
  await launch({ concurrency: 1 })
  await cardRuns.sweep()
  assert.equal(sessionOf(11)!.profile, 'open')

  // Un confinement que ce serveur ne sait pas donner est refusé, et rien ne change.
  const available = environments.assertAvailable.bind(environments)
  environments.assertAvailable = async (_projectId, environment) => {
    if (isConfined(environment)) throw conflict('confinement_platform', 'No confinement here.')
    return engine('process')
  }
  await assert.rejects(cardRuns.update(cardRuns.latestRun(parentId)!, 'owner', { confined: true }), refused('confinement_platform'))
  assert.equal(cardRuns.latestRun(parentId)!.confined, null)

  environments.assertAvailable = async () => engine('bwrap')
  const confined = await cardRuns.update(cardRuns.latestRun(parentId)!, 'owner', { confined: true })
  assert.equal(confined.confined, true)
  assert.ok(notes().some((note) => /^Les prochaines sessions du pilotage seront confinées/.test(note)))
  setColumn(11, 'done')
  await cardRuns.sweep()
  assert.equal(sessionOf(13)!.profile, 'workspace', 'la carte suivante part confinée')

  // null rend le réglage du projet.
  const reset = await cardRuns.update(cardRuns.latestRun(parentId)!, 'owner', { confined: null })
  assert.equal(reset.confined, null)
  assert.ok(notes().some((note) => /paramètre du projet/.test(note)))
  environments.assertAvailable = available

  // Omis, le confinement ne bouge pas.
  await cardRuns.update(cardRuns.latestRun(parentId)!, 'owner', { concurrency: 2 })
  assert.equal(cardRuns.latestRun(parentId)!.confined, null)
})

test('lancer une carte à la main ouvre un pilotage à la main, et la carte livre dans la branche du jalon', async (t) => {
  const { db, byHand, cardRuns, status, sent, sessionOf, card, notes, parentId } = await harness(t)
  const run = await byHand(13)
  assert.equal(run.mode, 'manual')
  assert.equal(run.state, 'running')
  assert.equal(sent.length, 1)
  assert.match(sent[0]!.text, /Prends en charge la carte #13/)
  assert.equal(card(13).column, 'in_progress')
  const tree = db.select().from(worktrees).where(eq(worktrees.id, sessionOf(13)!.worktreeId!)).get()!
  assert.equal(tree.baseRef, 'parent/10-jalon-vite')
  assert.equal(status()[13], 'working')
  assert.ok(notes().some((note) => /^Carte #13 lancée à la main/.test(note)))

  // Le tour suivant ne lance rien d'autre : le pilotage est à la main.
  await cardRuns.sweep()
  assert.equal(sent.length, 1)

  // Une deuxième carte rejoint le même pilotage.
  const again = await byHand(11)
  assert.equal(again.id, run.id)
  assert.equal(sent.length, 2)
  assert.equal(cardRuns.activeRuns('project').length, 1)
  assert.equal(cardRuns.latestRun(parentId)!.id, run.id)
})

test('lancer une carte à la main dans un jalon autonome passe outre la concurrence', async (t) => {
  const { byHand, launch, cardRuns, status, sent } = await harness(t)
  const run = await launch({ concurrency: 1 })
  await cardRuns.sweep()
  assert.equal(sent.length, 1)
  assert.equal(status()[13], 'queued')
  const after = await byHand(13)
  assert.equal(after.id, run.id)
  assert.equal(after.mode, 'auto', 'le mode du pilotage ne change pas')
  assert.equal(sent.length, 2)
  assert.equal(status()[13], 'working')
})

test('lancer une carte à la main : le confinement demandé vaut pour le pilotage créé', async (t) => {
  const { byHand, environments, cardRuns, parentId } = await harness(t)
  const seen: boolean[] = []
  environments.assertAvailable = async (_projectId, environment) => {
    seen.push(isConfined(environment))
    if (isConfined(environment)) throw conflict('confinement_platform', 'No confinement here.')
    return engine('process')
  }
  await assert.rejects(byHand(11, { confined: true }), refused('confinement_platform'))
  assert.equal(cardRuns.latestRun(parentId), null, 'refusé, aucun pilotage n’est créé')
  assert.deepEqual(seen, [true])
})

test('lancer une carte à la main : refusé si elle n’est pas prête', async (t) => {
  const { db, byHand, addCard, parentId, openSession, setColumn, block, launch, cardRuns, sent } = await harness(t)
  addCard(16, { parentId, acceptedAt: null })
  addCard(17, { parentId: null })
  addCard(18, { parentId })
  addCard(19, { parentId: db.select().from(cards).where(eq(cards.number, 18)).get()!.id })

  await assert.rejects(byHand(12), refused('card_run_card_not_ready'), 'un bloqueur ouvert')
  await assert.rejects(byHand(16), refused('card_run_card_not_ready'), 'pas acceptée')
  await assert.rejects(byHand(17), refused('card_run_card_not_ready'), 'hors du jalon')
  await assert.rejects(byHand(19), refused('card_run_card_not_ready'), 'une petite-fille')
  setColumn(15, 'done')
  await assert.rejects(byHand(15), refused('card_run_card_not_ready'), 'close')
  // Un cycle refuse comme le lancement du jalon, même pour une carte qui n'y est pas prise.
  block(14, 11)
  await assert.rejects(byHand(13), refused('card_run_cycle'))
  db.delete(cardBlocks).where(eq(cardBlocks.sourceId, db.select().from(cards).where(eq(cards.number, 14)).get()!.id)).run()

  openSession(13, 'deja')
  await assert.rejects(byHand(13), refused('card_run_card_running'), 'une session vivante')
  assert.equal(cardRuns.latestRun(parentId), null, 'aucun refus ne crée de pilotage')

  // Un pilotage arrêté n'empêche pas d'en ouvrir un nouveau, à la main.
  await launch({ mode: 'manual' })
  await cardRuns.update(cardRuns.latestRun(parentId)!, 'owner', { state: 'stopped' })
  const fresh = await byHand(11)
  assert.equal(fresh.mode, 'manual')
  assert.equal(fresh.state, 'running')
  assert.equal(sent.length, 1)
})

test('routes : lancer une carte à la main, basculer le mode et le confinement', async (t) => {
  const { db, ids, cardRuns, parentId, sent, environments } = await harness(t)
  const app = Fastify()
  registerErrorHandler(app)
  app.addHook('onRequest', async (request) => {
    request.user = db.select().from(users).where(eq(users.id, 'owner')).get()
  })
  registerCardRunRoutes(app, { db } as never, cardRuns)
  t.after(() => app.close())

  const launched = await app.inject({ method: 'POST', url: `/api/cards/${parentId}/run/cards/${ids.get(11)}/launch`, payload: {} })
  assert.equal(launched.statusCode, 200, launched.body)
  assert.equal(launched.json<CardRunDto>().mode, 'manual')
  assert.equal(sent.length, 1)

  const notReady = await app.inject({ method: 'POST', url: `/api/cards/${parentId}/run/cards/${ids.get(12)}/launch`, payload: {} })
  assert.equal(notReady.statusCode, 409)
  assert.equal(notReady.json<{ error: { code: string } }>().error.code, 'card_run_card_not_ready')

  environments.assertAvailable = async () => engine('bwrap')
  const patched = await app.inject({ method: 'PATCH', url: `/api/cards/${parentId}/run`, payload: { mode: 'auto', confined: false } })
  assert.equal(patched.statusCode, 200, patched.body)
  assert.equal(patched.json<CardRunDto>().mode, 'auto')
  assert.equal(patched.json<CardRunDto>().confined, false)
  // Le tour relancé par la bascule doit finir avant qu'on efface le dépôt.
  await cardRuns.sweep()
})

test('protocole : le mode par défaut est autonome, et les corps acceptent mode et confinement', () => {
  assert.equal(startCardRunBodySchema.parse({}).mode, 'auto')
  assert.equal(startCardRunBodySchema.parse({ mode: 'manual' }).mode, 'manual')
  assert.throws(() => startCardRunBodySchema.parse({ mode: 'other' }))
  assert.deepEqual(updateCardRunBodySchema.parse({ mode: 'manual', confined: null }), { mode: 'manual', confined: null })
  assert.equal('confined' in updateCardRunBodySchema.parse({}), false, 'omis, le confinement ne change pas')
  assert.deepEqual(launchCardRunCardBodySchema.parse({}), { confined: null })
})

test('lancer une carte à la main : en pause aussi, au nom de qui lance, et un échec se dit', async (t) => {
  const { db, registry, launch, cardRuns, parentId, ids, parent, project, sessionOf, status, byHand, notes } = await harness(t)
  db.insert(users).values({ id: 'other', username: 'other', displayName: 'Léa', passwordHash: '', createdAt: 1 }).run()
  await launch({ mode: 'manual' })
  await cardRuns.update(cardRuns.latestRun(parentId)!, 'owner', { state: 'paused' })

  // La pause arrête les lancements du serveur, pas le geste d'une personne.
  const run = await cardRuns.launchByHand(parent(), project(), 'other', ids.get(13)!, launchCardRunCardBodySchema.parse({}))
  assert.equal(run.state, 'paused')
  assert.equal(status()[13], 'working')
  assert.equal(sessionOf(13)!.userId, 'other', 'la session est à qui la lance')

  // Un CLI qui ne répond pas : la carte est en échec, et la route le dit.
  registry.adapter = () => ({ resolveDefaults: async () => { throw new Error('CLI absent') } }) as never
  await assert.rejects(byHand(11), (err: unknown) => refused('card_run_card_launch_failed')(err) && (err as HttpError).params?.error === 'CLI absent')
  assert.equal(status()[11], 'failed')
  assert.ok(!notes().some((note) => /^Carte #11 lancée à la main/.test(note)))
})

test('lancer une carte à la main : refusé hors d’un dépôt git', async (t) => {
  const { db, byHand, cardRuns, parentId } = await harness(t)
  const plain = await mkdtemp(join(tmpdir(), 'solera-not-git-'))
  t.after(() => rm(plain, { recursive: true, force: true }))
  db.update(projects).set({ workspacePath: plain }).run()
  await assert.rejects(byHand(11), refused('not_a_repository'))
  assert.equal(cardRuns.latestRun(parentId), null)
})

test('jalon : passer en autonome pendant une pause ne lance rien avant la reprise', async (t) => {
  const { launch, cardRuns, parentId, sent, notes } = await harness(t)
  await launch({ mode: 'manual' })
  await cardRuns.update(cardRuns.latestRun(parentId)!, 'owner', { state: 'paused' })
  await cardRuns.update(cardRuns.latestRun(parentId)!, 'owner', { mode: 'auto' })
  await cardRuns.sweep()
  assert.equal(sent.length, 0)
  assert.ok(notes().some((note) => note === 'Pilotage passé en autonome : les lancements reprendront avec lui.'))
  await cardRuns.update(cardRuns.latestRun(parentId)!, 'owner', { state: 'running' })
  await cardRuns.sweep()
  assert.equal(sent.length, 3)
})

/** Un moteur du manifeste, pour un `assertAvailable` remplacé. */
function engine(id: EngineId) {
  return ENGINES.find((candidate) => candidate.id === id)!
}
