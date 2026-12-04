import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import Fastify from 'fastify'
import { and, asc, eq } from 'drizzle-orm'
import {
  agentRequests,
  cardBlocks,
  cardMoves,
  cardNotes,
  cards,
  events,
  conversations,
  openDatabase,
  projects,
  runMigrations,
  users,
} from '@solera/db'
import { DEFAULT_CLAUDE_CONFIG } from '@solera/protocol'
import type { AgentRegistry } from '../src/agents/registry.js'
import type { AttachmentStore } from '../src/attachments/store.js'
import type { Config } from '../src/config.js'
import { EventLog } from '../src/events/event-log.js'
import { registerErrorHandler } from '../src/http/errors.js'
import { registerConversationRoutes } from '../src/http/routes/conversations.js'
import type { SessionManager } from '../src/sessions/session-manager.js'
import { AgentRequests } from '../src/sessions/agent-requests.js'
import type { WebhookService } from '../src/webhooks/service.js'

/**
 * Le rangement de carte par un agent, de la proposition au `card_moves` écrit.
 *
 * Testé de bout en bout parce que c'est un chemin qui traverse trois endroits — le
 * daemon qui valide et dépose, le journal qui porte la demande, la route qui applique —
 * et qu'aucun des trois n'est vrai sans les autres. Le quatrième chemin qui écrit
 * `card_moves` est ici : l'en-tête de cette table dit qu'un seul oublié la fait mentir.
 */
async function harness(t: TestContext, as: 'owner' | 'other' = 'owner') {
  const dir = await mkdtemp(join(tmpdir(), 'solera-card-filing-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { db, sqlite } = openDatabase(join(dir, 'test.sqlite'))
  runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
  t.after(() => sqlite.close())

  for (const id of ['owner', 'other']) {
    db.insert(users).values({ id, username: id, displayName: id, passwordHash: '', createdAt: 1 }).run()
  }
  // Partagé : « other » voit le fil et peut donc appeler la route, mais ne possède pas le
  // board. C'est le cas que le contrôle de propriétaire de projet existe pour refuser.
  db.insert(projects)
    .values({ id: 'project', name: 'Test', workspacePath: dir, ownerId: 'owner', visibility: 'shared', createdAt: 1 })
    .run()
  db.insert(conversations)
    .values({
      id: 'session', projectId: 'project', userId: 'owner', title: 'Session', agent: 'claude',
      // Configuration complète : `parseAgentConfig` valide strictement, une forme
      // partielle lèverait une erreur Zod que le daemon rendrait comme un refus.
      config: JSON.stringify({ ...DEFAULT_CLAUDE_CONFIG, cardFiling: true }), status: 'running',
      createdAt: 1, updatedAt: 1,
    })
    .run()

  let next = 1
  const card = (title: string, column: 'todo' | 'in_progress' | 'review' | 'done' | 'abandoned') => {
    const id = randomUUID()
    const number = next++
    db.insert(cards)
      .values({
        id, projectId: 'project', number, title, description: '', column,
        position: number, createdBy: 'owner', createdAt: 1, updatedAt: 1,
      })
      .run()
    return { id, number }
  }

  const log = new EventLog(db)
  const ctx = { db, config: { mcp: { cardFiling: true } } as unknown as Config }
  const sessions = { statusBus: new EventEmitter() } as unknown as SessionManager
  const requests = new AgentRequests(ctx, sessions, {} as AgentRegistry, log)

  const app = Fastify()
  app.addHook('preHandler', async (request) => {
    request.user = db.select().from(users).where(eq(users.id, as)).get()
  })
  registerErrorHandler(app)
  registerConversationRoutes(
    app, ctx, log, sessions,
    {} as AgentRegistry, {} as AttachmentStore, {} as WebhookService,
  )
  t.after(() => app.close())

  /**
   * L'appel de l'outil, traité tout de suite. La demande attend un clic : sa ligne est
   * écrite, et c'est son id que la route décide. Deux appels peuvent tomber dans la même
   * milliseconde : on retrouve la ligne née de l'appel plutôt que la plus récente.
   */
  const propose = async (moves: Record<string, unknown>[]) => {
    const ids = () => db.select({ id: agentRequests.id }).from(agentRequests)
      .where(and(eq(agentRequests.conversationId, 'session'), eq(agentRequests.kind, 'request_card_change'))).all().map((r) => r.id)
    const before = new Set(ids())
    const outcome = await requests.perform({ conversationId: 'session', projectId: 'project', userId: null }, 'request_card_change', { changes: moves })
    const id = ids().find((candidate) => !before.has(candidate))!
    return { id, ...outcome, row: db.select().from(agentRequests).where(eq(agentRequests.id, id)).get()! }
  }

  const decide = (requestId: string, decision: 'accepted' | 'refused') =>
    app.inject({
      method: 'POST',
      url: `/api/conversations/session/card-filings/${requestId}`,
      payload: { decision },
    })

  const moves = () => db.select().from(cardMoves).orderBy(asc(cardMoves.movedAt), asc(cardMoves.id)).all()
  const columnOf = (id: string) => db.select({ column: cards.column }).from(cards).where(eq(cards.id, id)).get()?.column

  return { db, log, card, propose, decide, moves, columnOf }
}

test('une demande portant plusieurs cartes s’applique en une transaction, une ligne card_moves par carte', async (t) => {
  const { card, propose, decide, moves, columnOf } = await harness(t)
  const done = card('PR fusionnée et publiée', 'in_progress')
  const dropped = card('La grille outil × portée', 'todo')
  const late = card('Restée à faire alors qu’une session y travaille', 'todo')

  const { id, isError, text } = await propose([
    { card: done.number, column: 'done', reason: 'Fusionnée dans main et publiée.' },
    { card: dropped.number, column: 'abandoned', reason: 'Le grill a arrêté quatre familles fixes.' },
    { card: late.number, column: 'in_progress', reason: 'Deux sessions y travaillent depuis ce matin.' },
  ])
  assert.equal(isError, false, text)
  // Déposée, pas appliquée : rien n'a bougé avant le clic, et c'est tout le motif.
  assert.deepEqual(moves(), [])
  assert.equal(columnOf(done.id), 'in_progress')

  const response = await decide(id, 'accepted')
  assert.equal(response.statusCode, 200, response.body)

  // Une ligne par carte, et toutes au même instant : c'est la marque de la transaction
  // unique. Un lot à moitié écrit ferait raconter au Journal des mouvements qui n'ont
  // pas tous eu lieu.
  const written = moves()
  assert.equal(written.length, 3)
  assert.equal(new Set(written.map((move) => move.movedAt)).size, 1)
  assert.deepEqual(
    written.map((move) => [move.fromColumn, move.toColumn]).sort(),
    [['in_progress', 'done'], ['todo', 'abandoned'], ['todo', 'in_progress']].sort(),
  )
  // L'userId est celui qui a cliqué, jamais la session qui a proposé : le mouvement est
  // attribué à la personne, et c'est le fond de la décision.
  assert.deepEqual([...new Set(written.map((move) => move.userId))], ['owner'])

  assert.equal(columnOf(done.id), 'done')
  assert.equal(columnOf(dropped.id), 'abandoned')
  assert.equal(columnOf(late.id), 'in_progress')

  // `abandoned` est permise comme le reste : le tabou visait l'acte, pas la proposition.
  assert.ok(written.some((move) => move.toColumn === 'abandoned'))
})

test('une seconde demande de la même conversation est refusée tant que la première attend', async (t) => {
  const { card, propose, decide, moves } = await harness(t)
  const first = card('Première', 'todo')
  const second = card('Seconde', 'todo')

  const one = await propose([{ card: first.number, column: 'done', reason: 'Finie hier.' }])
  assert.equal(one.isError, false, one.text)

  const two = await propose([{ card: second.number, column: 'done', reason: 'Finie aussi.' }])
  assert.equal(two.isError, true)
  assert.match(two.text, /déjà une proposition de changement de carte en attente/)

  // Et la demande refusée d'entrée ne tient pas la place : `resolved_at` est posé, sinon
  // la conversation ne pourrait plus jamais rien proposer.
  assert.notEqual(two.row.resolvedAt, null)

  // La première répondue, la place se libère.
  assert.equal((await decide(one.id, 'refused')).statusCode, 200)
  assert.deepEqual(moves(), [])
  const three = await propose([{ card: second.number, column: 'done', reason: 'Finie aussi.' }])
  assert.equal(three.isError, false, three.text)
})

test('une raison manquante est refusée, et c’est le seul champ qu’on refuse sans regarder la carte', async (t) => {
  const { card, propose } = await harness(t)
  const one = card('Une carte', 'todo')

  const blank = await propose([{ card: one.number, column: 'done', reason: '   ' }])
  assert.equal(blank.isError, true)
  assert.match(blank.text, /reason` est requis/)

  // Et la même carte deux fois : deux mouvements contradictoires dans la transaction,
  // dont l'utilisateur ne saurait pas lequel il accorde.
  const twice = await propose([
    { card: one.number, column: 'done', reason: 'Finie.' },
    { card: one.number, column: 'abandoned', reason: 'Ou pas.' },
  ])
  assert.equal(twice.isError, true)
  assert.match(twice.text, /apparaît deux fois/)
})

test('seul le propriétaire du projet range le board, pas celui du fil', async (t) => {
  const { card, propose, decide, moves } = await harness(t, 'other')
  const one = card('Une carte', 'todo')
  const { id } = await propose([{ card: one.number, column: 'done', reason: 'Finie hier.' }])

  // « other » voit le fil — le projet est partagé — et peut donc appeler la route. C'est
  // le board qu'on range, et il ne lui appartient pas.
  const refused = await decide(id, 'accepted')
  assert.equal(refused.statusCode, 403, refused.body)
  assert.equal(refused.json().error.code, 'card_filing_forbidden')
  assert.deepEqual(moves(), [])

  // Et le droit passe avant l'existence : un `requestId` inventé rend le même 403, sinon
  // un membre non propriétaire distinguerait une demande qui existe d'une qui n'existe
  // pas.
  const unknown = await decide('00000000-0000-4000-8000-000000000000', 'accepted')
  assert.equal(unknown.statusCode, 403, unknown.body)
  assert.equal(unknown.json().error.code, 'card_filing_forbidden')
})

test('revérifié au clic : toute carte qui a bougé depuis le dépôt sort du lot', async (t) => {
  const { db, card, propose, decide, moves, columnOf } = await harness(t)
  const arrived = card('Rangée à la main là où on la voulait', 'todo')
  const elsewhere = card('Rangée à la main ailleurs', 'todo')
  const still = card('Toujours là', 'todo')
  const { id } = await propose([
    { card: arrived.number, column: 'done', reason: 'Finie hier.' },
    { card: elsewhere.number, column: 'done', reason: 'Finie aussi.' },
    { card: still.number, column: 'review', reason: 'À relire.' },
  ])

  // Entre le dépôt et le clic, une personne range les deux premières elle-même : l'une
  // là où l'agent la voulait, l'autre dans une *troisième* colonne.
  db.update(cards).set({ column: 'done' }).where(eq(cards.id, arrived.id)).run()
  db.update(cards).set({ column: 'abandoned' }).where(eq(cards.id, elsewhere.id)).run()

  assert.equal((await decide(id, 'accepted')).statusCode, 200)

  // Le test porte sur la colonne de départ, pas sur la colonne visée : sans ça, la
  // seconde carte serait poussée vers `done` et le clic défairait un choix humain plus
  // récent que la proposition. C'est ce que la famille existe pour empêcher.
  const written = moves()
  assert.equal(written.length, 1)
  assert.equal(written[0]!.cardId, still.id)
  assert.equal(written[0]!.fromColumn, 'todo')
  assert.equal(columnOf(elsewhere.id), 'abandoned')
  assert.equal(columnOf(arrived.id), 'done')
})

test('toutes les cartes déplacées depuis le dépôt : la demande se résout sans rien faire', async (t) => {
  const { db, card, propose, decide, moves } = await harness(t)
  const one = card('Une carte', 'todo')
  const { id } = await propose([{ card: one.number, column: 'done', reason: 'Finie hier.' }])
  db.update(cards).set({ column: 'review' }).where(eq(cards.id, one.id)).run()

  const stale = await decide(id, 'accepted')
  assert.equal(stale.statusCode, 400, stale.body)
  assert.equal(stale.json().error.code, 'card_filing_stale')
  assert.deepEqual(moves(), [])

  // L'écriture est conservée malgré le 400 : la demande ne doit pas continuer d'occuper
  // la place de l'unique demande en attente de la conversation.
  const next = await propose([{ card: one.number, column: 'done', reason: 'Toujours finie.' }])
  assert.equal(next.isError, false, next.text)
})

test('la famille refusée refuse la demande, la base restant l’autorité', async (t) => {
  const { db, card, propose } = await harness(t)
  const one = card('Une carte', 'todo')

  // Le catalogue ne liste pas l'outil dans ce cas, mais le traitement de la demande
  // revérifie la configuration de la conversation : la liste n'est pas une barrière.
  db.update(conversations)
    .set({ config: JSON.stringify({ ...DEFAULT_CLAUDE_CONFIG, cardFiling: false }) })
    .where(eq(conversations.id, 'session'))
    .run()

  const refused = await propose([{ card: one.number, column: 'done', reason: 'Finie hier.' }])
  assert.equal(refused.isError, true)
  assert.match(refused.text, /est interdit à cette conversation/)
})

/** Le dernier `card_filing.resolved` du fil, tel que l'interface le relira. */
function resolved(db: ReturnType<typeof openDatabase>['db']) {
  const rows = db.select().from(events).where(eq(events.type, 'card_filing.resolved')).all()
  return JSON.parse(rows.at(-1)!.payload) as { decision: string; moved: unknown[]; applied?: number[] }
}

test('au-delà de la colonne : parente, échéance et blocages se proposent, et s’appliquent au clic (#66)', async (t) => {
  const { db, card, propose, decide, moves } = await harness(t)
  const milestone = card('Le jalon', 'todo')
  const step = card('Une étape', 'todo')
  const next = card('La suite', 'todo')
  const freed = card('Bloquée pour rien', 'todo')
  db.insert(cardBlocks).values({ sourceId: next.id, targetId: freed.id, createdBy: 'owner', createdAt: 1 }).run()

  const { id, isError, text } = await propose([
    { card: step.number, parent: milestone.number, due: '2026-11-15', blocks: [next.number], reason: 'Le jalon la liste dans son tableau.' },
    { card: next.number, unblocks: [freed.number], reason: 'La dépendance a été levée par #2.' },
  ])
  assert.equal(isError, false, text)
  assert.match(text, /sous #1, échéance .*, bloque #3/)

  // Rien ne change avant le clic.
  const before = db.select().from(cards).where(eq(cards.id, step.id)).get()!
  assert.equal(before.parentId, null)
  assert.equal(before.dueAt, null)

  assert.equal((await decide(id, 'accepted')).statusCode, 200)
  const after = db.select().from(cards).where(eq(cards.id, step.id)).get()!
  assert.equal(after.parentId, milestone.id)
  assert.equal(after.dueAt, new Date(2026, 10, 15).getTime())
  const links = db.select().from(cardBlocks).all()
  assert.deepEqual(
    links.map((link) => [link.sourceId, link.targetId, link.createdBy]),
    [[step.id, next.id, 'owner']],
  )
  // Aucune colonne demandée, aucun mouvement inventé ; mais les deux cartes sont dites
  // appliquées.
  assert.deepEqual(moves(), [])
  assert.deepEqual(resolved(db).applied, [step.number, next.number])
})

test('au clic, une carte dont l’échéance ou la parente a changé depuis le dépôt sort du lot', async (t) => {
  const { db, card, propose, decide } = await harness(t)
  const milestone = card('Le jalon', 'todo')
  const dated = card('Datée à la main entre-temps', 'todo')
  const kept = card('Inchangée', 'todo')
  const { id } = await propose([
    { card: dated.number, due: '2026-12-01', reason: 'Le jalon tombe le 1er.' },
    { card: kept.number, parent: milestone.number, reason: 'Une étape du jalon.' },
  ])

  const chosen = new Date(2026, 10, 20).getTime()
  db.update(cards).set({ dueAt: chosen }).where(eq(cards.id, dated.id)).run()

  assert.equal((await decide(id, 'accepted')).statusCode, 200)
  assert.equal(db.select().from(cards).where(eq(cards.id, dated.id)).get()?.dueAt, chosen)
  assert.equal(db.select().from(cards).where(eq(cards.id, kept.id)).get()?.parentId, milestone.id)
  assert.deepEqual(resolved(db).applied, [kept.number])
})

test('au dépôt : une ligne sans changement, une boucle de parentes ou un lien déjà posé sont refusés', async (t) => {
  const { db, card, propose } = await harness(t)
  const top = card('En haut', 'todo')
  const below = card('En dessous', 'todo')
  db.update(cards).set({ parentId: top.id }).where(eq(cards.id, below.id)).run()
  db.insert(cardBlocks).values({ sourceId: top.id, targetId: below.id, createdBy: 'owner', createdAt: 1 }).run()

  const empty = await propose([{ card: top.number, reason: 'Pour voir.' }])
  assert.match(empty.text, /Rien à changer pour #1/)

  const loop = await propose([{ card: top.number, parent: below.number, reason: 'À l’envers.' }])
  assert.match(loop.text, /ne peut pas devenir la parente/)

  const twice = await propose([{ card: top.number, blocks: [below.number], reason: 'Encore.' }])
  assert.match(twice.text, /bloque déjà/)

  const reverse = await propose([{ card: below.number, blocks: [top.number], reason: 'Dans l’autre sens.' }])
  assert.match(reverse.text, /se bloqueraient/)

  // 0 détache, et une échéance vide s'enlève : les sentinelles des schémas d'outils.
  const detach = await propose([{ card: below.number, parent: 0, reason: 'Elle vit seule.' }])
  assert.equal(detach.isError, false, detach.text)
  assert.match(detach.text, /détachée de sa parente/)
})

// --- add_subtasks (#185) ----------------------------------------------------------------

/** La description d'une carte, telle que la base la porte. */
function descriptionOf(db: ReturnType<typeof openDatabase>['db'], id: string) {
  return db.select({ description: cards.description }).from(cards).where(eq(cards.id, id)).get()?.description
}

test('add_subtasks : déposées sans rien écrire, ajoutées en fin de liste au clic, au nom de la personne', async (t) => {
  const { db, card, propose, decide, moves } = await harness(t)
  const target = card('La page du jalon', 'in_progress')
  db.update(cards).set({ description: 'Le besoin.\n\n- [x] L’en-tête\n- [ ] La bande' }).where(eq(cards.id, target.id)).run()

  const { id, isError, text } = await propose([
    { card: target.number, add_subtasks: ['  Le bouton   « Ajouter »  ', 'Le tiroir'], reason: 'L’ajout parle de l’en-tête du jalon.' },
  ])
  assert.equal(isError, false, text)
  assert.match(text, /ajouter 2 sous-tâches/)
  // Rien n'est écrit avant le clic.
  assert.equal(descriptionOf(db, target.id), 'Le besoin.\n\n- [x] L’en-tête\n- [ ] La bande')

  // L'événement porte les libellés nettoyés : c'est ce que le bloc du fil montre.
  const requested = db.select().from(events).where(eq(events.type, 'card_filing.requested')).all().at(-1)!
  const line = (JSON.parse(requested.payload) as { cards: { addSubtasks?: string[] }[] }).cards[0]!
  assert.deepEqual(line.addSubtasks, ['Le bouton « Ajouter »', 'Le tiroir'])

  assert.equal((await decide(id, 'accepted')).statusCode, 200)
  assert.equal(
    descriptionOf(db, target.id),
    'Le besoin.\n\n- [x] L’en-tête\n- [ ] La bande\n- [ ] Le bouton « Ajouter »\n- [ ] Le tiroir',
  )
  // Aucune colonne demandée : aucun mouvement, mais la carte est dite appliquée.
  assert.deepEqual(moves(), [])
  assert.deepEqual(resolved(db).applied, [target.number])

  // Une note le dit sur la carte, au nom de qui a cliqué, et rattachée au fil qui l'a proposé.
  const notes = db.select().from(cardNotes).where(eq(cardNotes.cardId, target.id)).all()
  assert.equal(notes.length, 1)
  assert.equal(notes[0]!.userId, 'owner')
  assert.equal(notes[0]!.conversationId, 'session')
  assert.match(notes[0]!.body, /« Le bouton « Ajouter » », « Le tiroir »/)
})

test('add_subtasks : refusé « Laisser tel quel », la description ne bouge pas', async (t) => {
  const { db, card, propose, decide } = await harness(t)
  const target = card('Une carte', 'todo')
  const { id } = await propose([{ card: target.number, add_subtasks: ['Un pas'], reason: 'Il en parle.' }])
  assert.equal((await decide(id, 'refused')).statusCode, 200)
  assert.equal(descriptionOf(db, target.id), '')
  assert.equal(resolved(db).decision, 'refused')
})

test('add_subtasks : bornes et doublons refusés au dépôt', async (t) => {
  const { db, card, propose } = await harness(t)
  const target = card('Une carte', 'todo')
  db.update(cards).set({ description: '- [ ] Déjà là' }).where(eq(cards.id, target.id)).run()

  const notList = await propose([{ card: target.number, add_subtasks: 'Un pas', reason: 'r' }])
  assert.match(notList.text, /`add_subtasks` est une liste de libellés/)

  const many = await propose([{ card: target.number, add_subtasks: Array.from({ length: 31 }, (_, i) => `Pas ${i}`), reason: 'r' }])
  assert.match(many.text, /30 au plus/)

  const long = await propose([{ card: target.number, add_subtasks: ['x'.repeat(301)], reason: 'r' }])
  assert.match(long.text, /300 caractères au plus/)

  const blank = await propose([{ card: target.number, add_subtasks: ['   '], reason: 'r' }])
  assert.match(blank.text, /Rien à changer pour #1/)

  const known = await propose([{ card: target.number, add_subtasks: ['Déjà là'], reason: 'r' }])
  assert.match(known.text, /« Déjà là » est déjà une sous-tâche de #1/)

  const twice = await propose([{ card: target.number, add_subtasks: ['Neuf', 'Neuf'], reason: 'r' }])
  assert.match(twice.text, /« Neuf » apparaît deux fois/)

  const closed = card('Close', 'done')
  const onClosed = await propose([{ card: closed.number, add_subtasks: ['Neuf'], reason: 'r' }])
  assert.match(onClosed.text, /#2 est en « terminé »/)
  // Rouverte dans la même demande, elle peut en recevoir.
  const reopened = await propose([{ card: closed.number, column: 'todo', add_subtasks: ['Neuf'], reason: 'r' }])
  assert.equal(reopened.isError, false, reopened.text)
})

test('add_subtasks : au clic, une sous-tâche ajoutée entre-temps n’est pas doublée ; plus rien à ajouter, la carte sort du lot', async (t) => {
  const { db, card, propose, decide } = await harness(t)
  const partly = card('En partie ajoutée à la main', 'todo')
  const fully = card('Ajoutée à la main', 'todo')
  const { id } = await propose([
    { card: partly.number, add_subtasks: ['Un', 'Deux'], reason: 'r' },
    { card: fully.number, add_subtasks: ['Trois'], reason: 'r' },
  ])
  db.update(cards).set({ description: 'Texte\n\n- [ ] Un' }).where(eq(cards.id, partly.id)).run()
  db.update(cards).set({ description: '- [x] Trois' }).where(eq(cards.id, fully.id)).run()

  assert.equal((await decide(id, 'accepted')).statusCode, 200)
  // Ajoutée sous ce que la personne a écrit entre-temps, et non sur le texte du dépôt.
  assert.equal(descriptionOf(db, partly.id), 'Texte\n\n- [ ] Un\n- [ ] Deux')
  assert.equal(descriptionOf(db, fully.id), '- [x] Trois')
  assert.deepEqual(resolved(db).applied, [partly.number])
})

test('add_subtasks : avec une colonne, les deux s’appliquent ensemble', async (t) => {
  const { db, card, propose, decide, columnOf } = await harness(t)
  const target = card('Terminée trop tôt', 'done')
  const { id } = await propose([{ card: target.number, column: 'todo', add_subtasks: ['Le reste'], reason: 'Il manque un pas.' }])
  assert.equal((await decide(id, 'accepted')).statusCode, 200)
  assert.equal(columnOf(target.id), 'todo')
  assert.match(descriptionOf(db, target.id) ?? '', /- \[ \] Le reste/)
})
