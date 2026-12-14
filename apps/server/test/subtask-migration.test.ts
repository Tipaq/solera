import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { asc, eq } from 'drizzle-orm'
import { appSettings, cardNotes, cardRefs, cards, openDatabase, projects, runMigrations, users, type Db } from '@solera/db'
import type { CardColumn } from '@solera/protocol'
import { migrateSubtasksToCards } from '../src/cards/subtask-migration.js'

/**
 * Les cases `- [ ]` des descriptions deviennent des sous-cartes (#450), une fois, sur une
 * vraie base migrée.
 */
async function database(t: TestContext): Promise<{ db: Db; sqlite: ReturnType<typeof openDatabase>['sqlite']; card: (description: string, extra?: Partial<typeof cards.$inferInsert>) => string }> {
  const dir = await mkdtemp(join(tmpdir(), 'solera-subtask-migration-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { db, sqlite } = openDatabase(join(dir, 'test.sqlite'))
  runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
  t.after(() => sqlite.close())
  db.insert(users).values({ id: 'owner', username: 'owner', displayName: 'owner', passwordHash: '', createdAt: 1 }).run()
  db.insert(projects).values({ id: 'project', name: 'Test', workspacePath: dir, ownerId: 'owner', visibility: 'private', createdAt: 1 }).run()
  let next = 1
  const card = (description: string, extra: Partial<typeof cards.$inferInsert> = {}) => {
    const id = randomUUID()
    const number = next++
    db.insert(cards)
      .values({ id, projectId: 'project', number, title: `Carte ${number}`, description, column: 'in_progress', position: number, createdBy: 'owner', acceptedAt: 1, createdAt: 1, updatedAt: 1, ...extra })
      .run()
    return id
  }
  return { db, sqlite, card }
}

function childrenOf(db: Db, parentId: string): Array<{ number: number; title: string; column: CardColumn; description: string }> {
  return db
    .select({ number: cards.number, title: cards.title, column: cards.column, description: cards.description })
    .from(cards)
    .where(eq(cards.parentId, parentId))
    .orderBy(asc(cards.number))
    .all()
}

function descriptionOf(db: Db, id: string): string {
  return db.select({ description: cards.description }).from(cards).where(eq(cards.id, id)).get()!.description
}

test('une case cochée devient une sous-carte terminée, une case vide une sous-carte à faire, et la section vide part', async (t) => {
  const { db, card } = await database(t)
  const id = card('Le but.\n\n## Sous-tâches\n\n- [x] Écrire la migration\n- [ ] Retirer les routes\n')

  const report = migrateSubtasksToCards(db)

  assert.deepEqual(report, { cards: 1, created: 2, attached: 0, kept: 0, skipped: 0, failed: [] })
  assert.deepEqual(childrenOf(db, id), [
    { number: 2, title: 'Écrire la migration', column: 'done', description: '' },
    { number: 3, title: 'Retirer les routes', column: 'todo', description: '' },
  ])
  assert.equal(descriptionOf(db, id), 'Le but.')
  // La colonne de la mère n'est pas recalculée : la migration n'est le geste de personne.
  assert.equal(db.select({ column: cards.column }).from(cards).where(eq(cards.id, id)).get()?.column, 'in_progress')
  const notes = db.select({ body: cardNotes.body, userId: cardNotes.userId, conversationId: cardNotes.conversationId }).from(cardNotes).where(eq(cardNotes.cardId, id)).all()
  assert.equal(notes.length, 1)
  assert.match(notes[0]!.body, /#2, #3/)
  assert.equal(notes[0]!.userId, null)
  assert.equal(notes[0]!.conversationId, null)
})

test('une case déjà promue rattache sa carte à la carte d’origine', async (t) => {
  const { db, card } = await database(t)
  const parent = card('Le jalon.')
  const origin = card('À faire :\n- [ ] #3 Une grosse étape\n- [ ] Une petite\n\nLa suite du texte.', { parentId: parent })
  const promoted = card('', { parentId: parent })

  const report = migrateSubtasksToCards(db)

  assert.deepEqual(report, { cards: 1, created: 1, attached: 1, kept: 0, skipped: 0, failed: [] })
  assert.equal(db.select({ parentId: cards.parentId }).from(cards).where(eq(cards.id, promoted)).get()?.parentId, origin)
  assert.deepEqual(
    childrenOf(db, origin).map((child) => child.title),
    ['Carte 3', 'Une petite'],
  )
  assert.equal(descriptionOf(db, origin), 'À faire :\n\nLa suite du texte.')
})

test('une case promue vers une ancêtre ou une carte disparue reste en simple puce', async (t) => {
  const { db, card } = await database(t)
  const parent = card('')
  const origin = card('- [ ] #1 La parente\n- [ ] #99 Disparue', { parentId: parent })

  assert.deepEqual(migrateSubtasksToCards(db), { cards: 1, created: 0, attached: 0, kept: 2, skipped: 0, failed: [] })

  assert.equal(db.select({ parentId: cards.parentId }).from(cards).where(eq(cards.id, parent)).get()?.parentId, null)
  assert.equal(descriptionOf(db, origin), '- #1 La parente\n- #99 Disparue')
  assert.deepEqual(childrenOf(db, origin), [])
})

test('une carte promue rangée depuis sous une autre parente y reste, et la note de la mère le dit', async (t) => {
  const { db, card } = await database(t)
  const elsewhere = card('Ailleurs.')
  const origin = card('- [ ] #3 Partie ailleurs\n- [ ] #4 Sans parente')
  const moved = card('', { parentId: elsewhere })
  const loose = card('')

  assert.deepEqual(migrateSubtasksToCards(db), { cards: 1, created: 0, attached: 1, kept: 1, skipped: 0, failed: [] })

  assert.equal(db.select({ parentId: cards.parentId }).from(cards).where(eq(cards.id, moved)).get()?.parentId, elsewhere)
  assert.equal(db.select({ parentId: cards.parentId }).from(cards).where(eq(cards.id, loose)).get()?.parentId, origin)
  assert.equal(descriptionOf(db, origin), '- #3 Partie ailleurs')
  const [note] = db.select({ body: cardNotes.body }).from(cardNotes).where(eq(cardNotes.cardId, origin)).all()
  assert.match(note!.body, /rattachée\(s\) ici : #4/)
  assert.match(note!.body, /laissée\(s\) en puce, carte disparue ou rangée ailleurs : #3/)
})

test('une carte terminée ou abandonnée garde ses cases, une ouverte migre', async (t) => {
  const { db, card } = await database(t)
  const closedDescription = 'Le but.\n\n## Sous-tâches\n\n- [x] Fait\n- [ ] Jamais fait\n'
  const done = card(closedDescription, { column: 'done' })
  const abandoned = card('- [ ] Laissé', { column: 'abandoned' })
  const open = card('- [ ] À faire', { column: 'to_clarify' })
  card('Sans case.', { column: 'done' })

  assert.deepEqual(migrateSubtasksToCards(db), { cards: 1, created: 1, attached: 0, kept: 0, skipped: 2, failed: [] })

  assert.equal(descriptionOf(db, done), closedDescription)
  assert.equal(descriptionOf(db, abandoned), '- [ ] Laissé')
  assert.deepEqual(childrenOf(db, done), [])
  assert.deepEqual(childrenOf(db, abandoned), [])
  assert.equal(db.select().from(cardNotes).where(eq(cardNotes.cardId, done)).all().length, 0)
  assert.equal(db.select().from(cardNotes).where(eq(cardNotes.cardId, abandoned)).all().length, 0)
  assert.deepEqual(
    childrenOf(db, open).map((child) => [child.title, child.column]),
    [['À faire', 'todo']],
  )
  // Rejouée, elle ne touche plus rien : le rapport marqué fait foi.
  assert.equal(migrateSubtasksToCards(db), null)
  assert.equal(descriptionOf(db, done), closedDescription)
})

test('les cases d’un bloc de code restent, et un libellé trop long passe en description', async (t) => {
  const { db, card } = await database(t)
  const long = `Voir #1 ${'x'.repeat(250)}`
  const id = card(`Exemple :\n\n\`\`\`md\n- [ ] pas une tâche\n\`\`\`\n\n- [ ] ${long}`)

  migrateSubtasksToCards(db)

  assert.equal(descriptionOf(db, id), 'Exemple :\n\n```md\n- [ ] pas une tâche\n```')
  const [child] = childrenOf(db, id)
  assert.equal(child?.title.length, 200)
  assert.ok(child?.title.endsWith('…'))
  assert.equal(child?.description, long)
  // La référence du libellé suit la sous-carte qui le porte désormais.
  const childId = db.select({ id: cards.id }).from(cards).where(eq(cards.number, child!.number)).get()!.id
  assert.equal(db.select().from(cardRefs).where(eq(cardRefs.sourceId, childId)).all().length, 1)
})

test('la migration ne se joue qu’une fois : une case écrite après reste du markdown', async (t) => {
  const { db, card } = await database(t)
  card('- [ ] Une étape')
  assert.deepEqual(migrateSubtasksToCards(db), { cards: 1, created: 1, attached: 0, kept: 0, skipped: 0, failed: [] })
  assert.ok(db.select().from(appSettings).where(eq(appSettings.key, 'subtasks_to_cards')).get())

  const later = card('- [ ] Écrite à la main', { number: 10 })
  assert.equal(migrateSubtasksToCards(db), null)
  assert.equal(descriptionOf(db, later), '- [ ] Écrite à la main')
})

test('une carte qui lève ne bloque ni les autres ni le démarrage, et la migration sera retentée', async (t) => {
  const { db, sqlite, card } = await database(t)
  const broken = card('- [ ] Boum')
  const fine = card('- [ ] Une étape')
  // Une écriture qui lève au milieu de la transaction d'une carte.
  sqlite.exec("CREATE TRIGGER boom BEFORE INSERT ON cards WHEN NEW.title = 'Boum' BEGIN SELECT RAISE(ABORT, 'boum'); END")

  const report = migrateSubtasksToCards(db)

  assert.equal(report?.cards, 1)
  assert.deepEqual(report?.failed.map((failure) => failure.cardId), [broken])
  // La carte qui a levé est restée intacte, l'autre a migré.
  assert.equal(descriptionOf(db, broken), '- [ ] Boum')
  assert.deepEqual(childrenOf(db, broken), [])
  assert.deepEqual(childrenOf(db, fine).map((child) => child.title), ['Une étape'])
  // Pas de repère : le démarrage suivant la retente, et elle passe une fois la cause levée.
  assert.equal(db.select().from(appSettings).where(eq(appSettings.key, 'subtasks_to_cards')).get(), undefined)
  sqlite.exec('DROP TRIGGER boom')
  assert.deepEqual(migrateSubtasksToCards(db), { cards: 1, created: 1, attached: 0, kept: 0, skipped: 0, failed: [] })
  assert.deepEqual(childrenOf(db, broken).map((child) => child.title), ['Boum'])
  assert.equal(migrateSubtasksToCards(db), null)
})
