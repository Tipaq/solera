import assert from 'node:assert/strict'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { eq } from 'drizzle-orm'
import { artifacts, cardNotes, cards, conversations, instructions, projectImages, projects, sessionMessages, sessionWatches, users } from '@solera/db'
import { harness, sameCall, sameCatalog } from './mcp-side-by-side.js'
import { sessionScope } from './session-mcp-support.js'

/**
 * Les écritures directes portées dans le serveur (#362, ADR 0004) : SOLERA.md, la
 * mémoire, l'image du projet et les artefacts rendent ce que rendait l'ancien `.mjs`, et
 * laissent la base ou le disque dans le même état.
 */

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])

test('écritures directes : le même catalogue, mémoire comprise et en fil libre', async (t) => {
  const h = await harness(t)
  h.conversation('author')
  h.conversation('free', { projectId: null })
  const memoryDir = join(h.dir, 'memory')

  const project = await sameCatalog(h.session(sessionScope({ projectId: 'project', conversationId: 'author', memoryDir })))
  assert.ok(project.includes('write_memory') && project.includes('delete_memory'))
  // Les descriptions d'un fil libre parlent de « tes fils libres », et SOLERA.md n'y a pas de `scope`.
  const free = await sameCatalog(h.session(sessionScope({ conversationId: 'free', memoryDir })))
  assert.ok(free.includes('write_memory') && free.includes('edit_instructions'))
  assert.ok(!free.includes('set_project_image'))
})

test('edit_instructions et write_instructions : mêmes réponses, même ligne écrite', async (t) => {
  const h = await harness(t)
  h.conversation('author')
  h.conversation('free', { projectId: null })
  const author = h.session(sessionScope({ projectId: 'project', conversationId: 'author' }))
  const free = h.session(sessionScope({ conversationId: 'free' }))

  const set = (content: string) => () => {
    h.db.delete(instructions).run()
    if (content) {
      h.db.insert(instructions).values({ id: 'project', projectId: 'project', content, updatedAt: 1, updatedByUserId: null, updatedByConversationId: null }).run()
    }
  }
  const row = () => h.db.select().from(instructions).where(eq(instructions.id, 'project')).get()

  set('')()
  assert.match((await sameCall(author, 'edit_instructions', { old_text: '', new_text: '- Répondre court.' }, set(''))).text, /partie de ce projet, 17 caractères/)
  assert.equal(row()?.content, '- Répondre court.')
  assert.equal(row()?.updatedByConversationId, 'author')

  set('a b a')()
  await sameCall(author, 'edit_instructions', { old_text: 'a', new_text: 'c' }, set('a b a'))
  await sameCall(author, 'edit_instructions', { old_text: 'a', new_text: 'c', replace_all: true }, set('a b a'))
  assert.equal(row()?.content, 'c b c')
  await sameCall(author, 'edit_instructions', { old_text: 'z', new_text: 'c' }, set('a b a'))
  await sameCall(author, 'write_instructions', { content: 'Tout neuf.' }, set('a b a'))
  assert.equal(row()?.content, 'Tout neuf.')
  await sameCall(author, 'write_instructions', { content: 'x'.repeat(40001) })

  // La partie globale : refusée à un compte qui n'est pas administrateur, ouverte sinon.
  await sameCall(author, 'write_instructions', { content: 'Global.', scope: 'global' })
  await sameCall(free, 'write_instructions', { content: 'Global.' })
  await sameCall(free, 'write_instructions', { content: 'Global.', scope: 'project' })
  h.db.update(users).set({ isAdmin: true }).where(eq(users.id, 'owner')).run()
  await sameCall(free, 'write_instructions', { content: 'Global.' })
  assert.equal(h.db.select().from(instructions).where(eq(instructions.id, 'global')).get()?.content, 'Global.')

  // Un projet qui suit son dépôt refuse ; un projet d'avant le réglage voit son mode fixé.
  h.db.update(projects).set({ instructionsMode: 'repo' }).run()
  await sameCall(author, 'write_instructions', { content: 'Non.' })
  const unset = () => h.db.update(projects).set({ instructionsMode: null }).run()
  unset()
  await sameCall(author, 'write_instructions', { content: 'Oui.' }, unset)
  assert.equal(h.db.select().from(projects).get()?.instructionsMode, 'solera')
})

test('write_memory et delete_memory : mêmes réponses, mêmes fichiers', async (t) => {
  const h = await harness(t)
  h.conversation('author')
  h.conversation('free', { projectId: null })
  const memoryDir = join(h.dir, 'memory')
  const author = h.session(sessionScope({ projectId: 'project', conversationId: 'author', memoryDir }))
  const free = h.session(sessionScope({ conversationId: 'free', memoryDir }))
  const empty = () => rm(memoryDir, { recursive: true, force: true })
  const files = async () =>
    Object.fromEntries(await Promise.all((await readdir(memoryDir)).sort().map(async (file) => [file, await readFile(join(memoryDir, file), 'utf8')])))

  const note = '---\nname: port-du-dev\ndescription: "Le serveur de dev écoute sur 5174"\ntype: project\n---\n\n5174.'
  // `reset` est synchrone : on vide avant chaque côté, à la main.
  await empty()
  const legacy = await author.legacy.call('write_memory', { file: 'port.md', content: note })
  const legacyFiles = await files()
  await empty()
  const served = await author.served.call('write_memory', { file: 'port.md', content: note })
  assert.deepEqual(served, legacy)
  assert.match(served.text, /mémoire du projet, et ajoutée à MEMORY\.md/)
  assert.deepEqual(await files(), legacyFiles)
  assert.equal(legacyFiles['MEMORY.md'], '- [port-du-dev](port.md) — Le serveur de dev écoute sur 5174\n')

  // Réécrite, elle n'est pas réindexée ; un fil libre parle de ses fils libres.
  await sameCall(author, 'write_memory', { file: 'port.md', content: 'Autre.' })
  const dropOther = () => {
    rmSync(join(memoryDir, 'autre.md'))
    writeFileSync(join(memoryDir, 'MEMORY.md'), readFileSync(join(memoryDir, 'MEMORY.md'), 'utf8').replace(/.*\(autre\.md\).*\n/, ''))
  }
  assert.match((await sameCall(free, 'write_memory', { file: 'autre.md', content: 'x' }, dropOther)).text, /de tes fils libres, et ajoutée/)
  await sameCall(author, 'write_memory', { file: '../evasion.md', content: 'x' })
  await sameCall(author, 'write_memory', { file: 'long.md', content: 'x'.repeat(100001) })

  const before = await files()
  const legacyDelete = await author.legacy.call('delete_memory', { file: 'port.md' })
  const afterDelete = await files()
  await empty()
  await mkdir(memoryDir)
  for (const [file, content] of Object.entries(before)) await writeFile(join(memoryDir, file), content as string)
  assert.deepEqual(await author.served.call('delete_memory', { file: 'port.md' }), legacyDelete)
  assert.deepEqual(await files(), afterDelete)
  assert.ok(!String(afterDelete['MEMORY.md']).includes('port.md'))
  await sameCall(author, 'delete_memory', { file: 'port.md' })
  await sameCall(author, 'delete_memory', { file: 'a/b.md' })
})

test("set_project_image : mêmes réponses, même image, et les listes du web relues", async (t) => {
  const h = await harness(t)
  h.conversation('author')
  const author = h.session(sessionScope({ projectId: 'project', conversationId: 'author' }))
  const lists: unknown[] = []
  h.bus.on('lists', (event) => lists.push(event))

  const logo = join(h.dir, 'logo.png')
  await writeFile(logo, PNG)
  const clear = () => h.db.delete(projectImages).run()
  assert.match((await sameCall(author, 'set_project_image', { path: logo, provisional: true }, clear)).text, /marquée provisoire/)
  const image = h.db.select().from(projectImages).get()
  assert.equal(image?.mimeType, 'image/png')
  assert.equal(image?.provisional, true)
  assert.deepEqual(lists, [{ conversationId: 'author' }])

  await writeFile(join(h.dir, 'notes.txt'), 'pas une image')
  await sameCall(author, 'set_project_image', { path: join(h.dir, 'notes.txt') })
  await sameCall(author, 'set_project_image', { path: join(h.dir, 'absent.png') })
  await sameCall(author, 'set_project_image', { path: h.dir })
  await writeFile(join(h.dir, 'lourd.png'), Buffer.concat([PNG, Buffer.alloc(1024 * 1024)]))
  await sameCall(author, 'set_project_image', { path: join(h.dir, 'lourd.png') })
  await sameCall(author, 'set_project_image', { path: ' ' })
  assert.equal(lists.length, 1, 'un refus ne signale rien')
})

test("share_artifact : mêmes refus, et le fichier livré sans passer par une route", async (t) => {
  const h = await harness(t)
  h.conversation('author')
  const author = h.session(sessionScope({ projectId: 'project', conversationId: 'author' }))

  await writeFile(join(h.dir, 'vide.pdf'), '')
  await sameCall(author, 'share_artifact', { path: ' ' })
  await sameCall(author, 'share_artifact', { path: join(h.dir, 'absent.pdf') })
  await sameCall(author, 'share_artifact', { path: join(h.dir, 'vide.pdf') })
  await sameCall(author, 'share_artifact', { path: h.dir })

  await writeFile(join(h.dir, 'rapport.pdf'), '%PDF-1.4 rapport')
  const result = await author.served.call('share_artifact', { path: join(h.dir, 'rapport.pdf'), caption: `  ${'c'.repeat(600)}` })
  assert.equal(result.isError, false)
  const { artifact, message } = JSON.parse(result.text) as { artifact: { filename: string; caption: string }; message: string }
  assert.equal(artifact.filename, 'rapport.pdf')
  assert.equal(artifact.caption.length, 500)
  assert.match(message, /« rapport\.pdf » est livré/)
  const row = h.db.select().from(artifacts).get()
  assert.equal(row?.conversationId, 'author')
  assert.equal(row?.projectId, 'project')
  assert.equal(await readFile(h.artifacts.pathOf(row!.sha256), 'utf8'), '%PDF-1.4 rapport')
})

test("chemins montés (#153) : le serveur lit sur l'hôte le fichier que la session nomme", async (t) => {
  const h = await harness(t)
  h.conversation('author')
  const mounted = h.session(sessionScope({ projectId: 'project', conversationId: 'author', mountedDrives: true }))
  const plain = h.session(sessionScope({ projectId: 'project', conversationId: 'author' }))

  // Sous Linux, `C:\Users\me\logo.png` résolu depuis le dossier courant est ce nom de
  // fichier-là : le lire, c'est avoir lu le chemin de l'hôte et non celui du conteneur.
  const cwd = process.cwd()
  process.chdir(h.dir)
  t.after(() => process.chdir(cwd))
  await writeFile(join(h.dir, 'C:\\Users\\me\\logo.png'), PNG)

  assert.match((await mounted.served.call('set_project_image', { path: '/mnt/c/Users/me/logo.png' })).text, /Image du projet mise à jour/)
  assert.equal(h.db.select().from(projectImages).get()?.mimeType, 'image/png')
  // Sans le drapeau, `/mnt/c/…` est lu tel quel, et n'existe pas.
  assert.match((await plain.served.call('set_project_image', { path: '/mnt/c/Users/me/logo.png' })).text, /Lecture de \/mnt\/c\/Users\/me\/logo\.png impossible/)

  await writeFile(join(h.dir, 'C:\\Users\\me\\rapport.pdf'), '%PDF')
  const shared = await mounted.served.call('share_artifact', { path: '/mnt/c/Users/me/rapport.pdf' })
  assert.equal(shared.isError, false, shared.text)
})

test('messagerie entre sessions : mêmes réponses, mêmes dépôts', async (t) => {
  const h = await harness(t)
  h.conversation('author')
  h.conversation('busy', { status: 'running' })
  h.conversation('idle')
  h.conversation('looping', { loopCount: 1 })
  h.conversation('archived', { archivedAt: 1 })
  h.conversation('elsewhere', { projectId: null })
  const author = h.session(sessionScope({ projectId: 'project', conversationId: 'author' }))
  const rows = () => h.db.select().from(sessionMessages).orderBy(sessionMessages.createdAt).all()

  // send_session_message : remis en travaillant, en relançant, et les refus.
  assert.match((await sameCall(author, 'send_session_message', { to: 'busy', body: 'Je prends schema.ts.' })).text, /Elle travaille en ce moment/)
  assert.match((await sameCall(author, 'send_session_message', { to: 'idle', body: 'Fini.' })).text, /Elle est au repos : Solera va la relancer/)
  for (const args of [
    { to: 'author', body: 'Moi.' },
    { to: 'archived', body: 'Hé.' },
    { to: 'elsewhere', body: 'Hé.' },
    { to: 'fantome', body: 'Hé.' },
    { to: ' ', body: 'Hé.' },
    { to: 'idle', body: 'x'.repeat(4001) },
  ]) {
    await sameCall(author, 'send_session_message', args)
  }
  const sent = rows()
  assert.equal(sent.length, 4)
  assert.deepEqual(new Set(sent.map((row) => `${row.fromConversationId}>${row.toConversationId}:${row.kind}:${row.body}`)).size, 2)

  // Retenu : six relances dans l'heure, puis une chaîne de réponses trop longue.
  for (let i = 0; i < 6; i++) {
    h.db.insert(sessionMessages).values({
      id: `wake-${i}`, projectId: 'project', fromConversationId: 'busy', toConversationId: 'idle', kind: 'message', body: 'x',
      createdAt: Date.now(), deliveredAt: Date.now(), deliveredVia: 'wake', replyTo: i === 0 ? null : `wake-${i - 1}`,
    }).run()
  }
  assert.match((await sameCall(author, 'send_session_message', { to: 'idle', body: 'Encore.' })).text, /relancée 6 fois dans l'heure/)
  h.db.delete(sessionMessages).where(eq(sessionMessages.deliveredVia, 'wake')).run()
  for (let i = 0; i < 6; i++) {
    h.db.insert(sessionMessages).values({
      id: `chain-${i}`, projectId: 'project', fromConversationId: 'idle', toConversationId: 'author', kind: 'message', body: 'x',
      createdAt: 1, replyTo: i === 0 ? null : `chain-${i - 1}`,
    }).run()
  }
  assert.match((await sameCall(author, 'send_session_message', { to: 'idle', body: 'Merci.', reply_to: 'chain-5' })).text, /6 allers-retours/)

  // broadcast_session_message : celles qui travaillent, et elles seules.
  h.db.delete(sessionMessages).run()
  assert.match((await sameCall(author, 'broadcast_session_message', { body: 'Je redémarre le service.' })).text, /pour 2 session/)
  assert.deepEqual(
    rows().map((row) => `${row.toConversationId}:${row.kind}`).sort(),
    ['busy:broadcast', 'busy:broadcast', 'looping:broadcast', 'looping:broadcast'],
  )
  await sameCall(author, 'broadcast_session_message', { body: ' ' })
  await sameCall(author, 'broadcast_session_message', { body: 'x'.repeat(4001) })

  // notify_when_done : une seule surveillance ouverte par cible.
  const clearWatches = () => h.db.delete(sessionWatches).run()
  assert.match((await sameCall(author, 'notify_when_done', { session: 'busy' }, clearWatches)).text, /Surveillance posée/)
  assert.match((await sameCall(author, 'notify_when_done', { session: 'busy' })).text, /déjà posée/)
  await sameCall(author, 'notify_when_done', { session: 'idle' })
  await sameCall(author, 'notify_when_done', { session: 'author' })
  await sameCall(author, 'notify_when_done', { session: 'fantome' })
  h.db.update(conversations).set({ status: 'awaiting_input' }).where(eq(conversations.id, 'idle')).run()
  assert.match((await sameCall(author, 'notify_when_done', { session: 'idle' }, clearWatches)).text, /attend en ce moment une réponse/)
  assert.deepEqual(
    h.db.select().from(sessionWatches).all().map((watch) => `${watch.watcherConversationId}>${watch.targetConversationId}`),
    ['author>idle'],
  )

  // read_session_messages : l'échange, et les reçus marqués lus des deux côtés.
  h.db.delete(sessionMessages).run()
  const inbox = () => {
    h.db.delete(sessionMessages).run()
    h.db.insert(sessionMessages).values([
      { id: 'in', projectId: 'project', fromConversationId: 'busy', toConversationId: 'author', kind: 'message', body: 'Tu as fini ?', createdAt: Date.now() - 5 * 60_000 },
      { id: 'out', projectId: 'project', fromConversationId: 'author', toConversationId: 'busy', kind: 'message', body: 'Oui.', replyTo: 'in', createdAt: Date.now() },
      { id: 'note', projectId: 'project', fromConversationId: 'idle', toConversationId: 'author', kind: 'broadcast', body: 'Redémarrage.', createdAt: Date.now(), deliveredAt: Date.now(), deliveredVia: 'steer' },
    ]).run()
  }
  inbox()
  const read = await sameCall(author, 'read_session_messages', {}, inbox)
  assert.match(read.text, /\[reçu de busy « Session busy », il y a 5 min, retenu, lu à l'instant\] id in/)
  assert.equal(h.db.select().from(sessionMessages).where(eq(sessionMessages.id, 'in')).get()?.deliveredVia, 'read')
  await sameCall(author, 'read_session_messages', { with: 'idle' }, inbox)
  h.db.delete(sessionMessages).run()
  await sameCall(author, 'read_session_messages', {})
})

test('add_card_note : mêmes réponses, la note signée de la session, et le board relu', async (t) => {
  const h = await harness(t)
  h.db.insert(cards).values([
    { id: 'mine', projectId: 'project', number: 1, title: 'Ma carte', column: 'in_progress', createdBy: 'owner', createdAt: 1, updatedAt: 1 },
    { id: 'other', projectId: 'project', number: 2, title: 'Une autre', column: 'todo', createdBy: 'owner', createdAt: 1, updatedAt: 1 },
  ] as (typeof cards.$inferInsert)[]).run()
  h.conversation('author', { cardId: 'mine' })
  h.conversation('loose')
  const author = h.session(sessionScope({ projectId: 'project', conversationId: 'author' }))
  const loose = h.session(sessionScope({ projectId: 'project', conversationId: 'loose' }))
  const lists: unknown[] = []
  h.bus.on('lists', (event) => lists.push(event))

  assert.match((await sameCall(author, 'add_card_note', { body: 'Essayé X, sans succès.' })).text, /carte #1 « Ma carte »/)
  assert.match((await sameCall(author, 'add_card_note', { card: 2, body: 'Contrainte : Y.' })).text, /carte #2 « Une autre »/)
  await sameCall(author, 'add_card_note', { card: 9, body: 'Hé.' })
  await sameCall(author, 'add_card_note', { card: 1.5, body: 'Hé.' })
  await sameCall(author, 'add_card_note', { body: ' ' })
  await sameCall(loose, 'add_card_note', { body: 'Hé.' })

  const notes = h.db.select().from(cardNotes).all()
  assert.equal(notes.length, 4)
  assert.ok(notes.every((note) => note.conversationId === 'author' && note.userId === null))
  assert.deepEqual(lists, [{ conversationId: 'author' }, { conversationId: 'author' }])
})
