import assert from 'node:assert/strict'
import { readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { eq } from 'drizzle-orm'
import { artifacts, cardNotes, cards, conversations, instructions, projectImages, projects, sessionMessages, sessionWatches, users } from '@solera/db'
import { directCall, harness, sameCall, sameCatalog } from './mcp-legacy-responses.js'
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
  assert.ok(project.includes('write_memory') && !project.includes('delete_memory'))
  // Les descriptions d'un fil libre parlent de « tes fils libres », et SOLERA.md n'y a pas de `scope`.
  const free = await sameCatalog(h.session(sessionScope({ conversationId: 'free', memoryDir })))
  assert.ok(free.includes('write_memory') && free.includes('update_instructions'))
  assert.ok(!free.includes('set_project_image'))
})

test('update_instructions : retouche et réécriture, la même ligne écrite', async (t) => {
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
  const saved = (part: string, chars: number) =>
    `SOLERA.md mis à jour (${part}, ${chars} caractères). Vaut pour les sessions qui démarrent ensuite, quel que soit leur CLI (OpenCode dès son prochain message) ; l'utilisateur voit la modification dans Solera.`
  const ADMIN_ONLY =
    "La partie globale de SOLERA.md entre dans toutes les sessions de l'instance : seul un compte administrateur peut y écrire, et cette conversation n'appartient pas à l'un d'eux. Écris dans la partie du projet (`scope: project`), ou propose à l'utilisateur de faire la modification lui-même."

  set('')()
  await directCall(author, 'update_instructions', { old_text: '', new_text: '- Répondre court.' }, { text: saved('partie de ce projet', 17) })
  assert.equal(row()?.content, '- Répondre court.')
  assert.equal(row()?.updatedByConversationId, 'author')

  set('a b a')()
  await directCall(author, 'update_instructions', { old_text: 'a', new_text: 'c' }, {
    isError: true,
    text: "`old_text` apparaît 2 fois. Donne plus de contexte pour n'en désigner qu'une, ou passe `replace_all: true`.",
  })
  await directCall(author, 'update_instructions', { old_text: 'a', new_text: 'c', replace_all: true }, { text: saved('partie de ce projet', 5) })
  assert.equal(row()?.content, 'c b c')
  await directCall(author, 'update_instructions', { old_text: 'z', new_text: 'c' }, {
    isError: true,
    text: "`old_text` n'apparaît pas dans SOLERA.md. Relis la version courante avec read_instructions : elle a pu changer depuis le début de la session.",
  })
  await directCall(author, 'update_instructions', { content: 'Tout neuf.' }, { text: saved('partie de ce projet', 10) })
  assert.equal(row()?.content, 'Tout neuf.')
  await directCall(author, 'update_instructions', { content: 'x'.repeat(40001) }, {
    isError: true,
    text: 'SOLERA.md dépasserait 40000 caractères dans cette portée (40001). Elle entre dans le contexte de chaque session : resserre-la.',
  })

  // Les deux formes à la fois, ou aucune : refusé, rien d'écrit.
  await directCall(author, 'update_instructions', { content: 'Mêlé.', old_text: 'Tout', new_text: 'Rien' }, { isError: true, text: /soit `content`.*pas les deux/ })
  await directCall(author, 'update_instructions', { old_text: 'Tout' }, { isError: true, text: /Donne `old_text` et `new_text`/ })
  await directCall(author, 'update_instructions', {}, { isError: true, text: /Donne `old_text` et `new_text`/ })
  assert.equal(row()?.content, 'Tout neuf.')

  // La partie globale : refusée à un compte qui n'est pas administrateur, ouverte sinon.
  await directCall(author, 'update_instructions', { content: 'Global.', scope: 'global' }, { isError: true, text: ADMIN_ONLY })
  await directCall(free, 'update_instructions', { content: 'Global.' }, { isError: true, text: ADMIN_ONLY })
  await directCall(free, 'update_instructions', { content: 'Global.', scope: 'project' }, {
    isError: true,
    text: "Cette conversation n'appartient à aucun projet : il n'y a pas de partie de projet à lire ni à écrire. Ici les outils SOLERA.md ne valent que pour la partie globale (`scope: global`), celle qui entre dans toutes les sessions de l'instance.",
  })
  h.db.update(users).set({ isAdmin: true }).where(eq(users.id, 'owner')).run()
  await directCall(free, 'update_instructions', { content: 'Global.' }, { text: saved('partie globale', 7) })
  assert.equal(h.db.select().from(instructions).where(eq(instructions.id, 'global')).get()?.content, 'Global.')

  // Un projet qui suit son dépôt refuse ; un projet d'avant le réglage voit son mode fixé.
  h.db.update(projects).set({ instructionsMode: 'repo' }).run()
  await directCall(author, 'update_instructions', { content: 'Non.' }, {
    isError: true,
    text: "Ce projet garde ses consignes dans son dépôt, dans `AGENTS.md` ou `CLAUDE.md` : lis-les et modifie-les avec tes outils de fichiers. Les outils SOLERA.md ne servent pour lui qu'à la partie globale (`scope: global`).",
  })
  const unset = () => h.db.update(projects).set({ instructionsMode: null }).run()
  unset()
  await directCall(author, 'update_instructions', { content: 'Oui.' }, { text: saved('partie de ce projet', 4) })
  assert.equal(h.db.select().from(projects).get()?.instructionsMode, 'solera')
})

test('write_memory : mêmes réponses, mêmes fichiers, et delete retire la note', async (t) => {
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
  await empty()
  assert.match((await sameCall(author, 'write_memory', { file: 'port.md', content: note })).text, /mémoire du projet, et ajoutée à MEMORY\.md/)
  assert.deepEqual(await files(), { 'MEMORY.md': '- [port-du-dev](port.md) — Le serveur de dev écoute sur 5174\n', 'port.md': note })

  // Réécrite, elle n'est pas réindexée ; un fil libre parle de ses fils libres.
  await sameCall(author, 'write_memory', { file: 'port.md', content: 'Autre.' })
  assert.match((await sameCall(free, 'write_memory', { file: 'autre.md', content: 'x' })).text, /de tes fils libres, et ajoutée/)
  await sameCall(author, 'write_memory', { file: '../evasion.md', content: 'x' })
  await sameCall(author, 'write_memory', { file: 'long.md', content: 'x'.repeat(100001) })
  await directCall(author, 'write_memory', { file: 'sans.md' }, { isError: true, text: /`content` est requis/ })

  // `delete: true` retire la note et sa ligne de l'index ; avec `content`, refusé.
  await directCall(author, 'write_memory', { file: 'port.md', content: 'x', delete: true }, { isError: true, text: /pas les deux/ })
  await directCall(author, 'write_memory', { file: 'port.md', delete: true }, { text: 'Note « port.md » retirée de la mémoire.' })
  const afterDelete = await files()
  assert.ok(!('port.md' in afterDelete))
  assert.ok(!String(afterDelete['MEMORY.md']).includes('port.md'))
  await directCall(author, 'write_memory', { file: 'port.md', delete: true }, { isError: true, text: 'Aucune note « port.md ».' })
  await directCall(author, 'write_memory', { file: 'a/b.md', delete: true }, {
    isError: true,
    text: '`file` doit être un nom de fichier `.md` à plat : lettres, chiffres, points, tirets et soulignés, sans dossier.',
  })
})

test("set_project_image : mêmes réponses, même image, et les listes du web relues", async (t) => {
  const h = await harness(t)
  h.conversation('author')
  const author = h.session(sessionScope({ projectId: 'project', conversationId: 'author' }))
  const lists: unknown[] = []
  h.bus.on('lists', (event) => lists.push(event))

  const logo = join(h.dir, 'logo.png')
  await writeFile(logo, PNG)
  assert.match((await sameCall(author, 'set_project_image', { path: logo, provisional: true })).text, /marquée provisoire/)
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
  assert.deepEqual(sent.map((row) => `${row.fromConversationId}>${row.toConversationId}:${row.kind}:${row.body}`), [
    'author>busy:message:Je prends schema.ts.',
    'author>idle:message:Fini.',
  ])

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

  // `to: "all"` : une annonce à celles qui travaillent, et à elles seules.
  h.db.delete(sessionMessages).run()
  await directCall(author, 'send_session_message', { to: 'all', body: 'Je redémarre le service.' }, {
    text: "Annonce déposée pour 2 session(s) en train de travailler. Elle leur sera remise dans leur tour ; celles qui auront fini d'ici là ne la recevront pas.",
  })
  assert.deepEqual(
    rows().map((row) => `${row.toConversationId}:${row.kind}`).sort(),
    ['busy:broadcast', 'looping:broadcast'],
  )
  await directCall(author, 'send_session_message', { to: 'all', body: ' ' }, { isError: true, text: 'Les paramètres `to` et `body` sont requis.' })
  await directCall(author, 'send_session_message', { to: 'all', body: 'x'.repeat(4001) }, {
    isError: true,
    text: 'Annonce trop longue (4001 caractères, 4000 au plus).',
  })
  assert.equal(rows().length, 2)

  // notify_when_done : une seule surveillance ouverte par cible.
  assert.match((await sameCall(author, 'notify_when_done', { session: 'busy' })).text, /Surveillance posée/)
  assert.match((await sameCall(author, 'notify_when_done', { session: 'busy' })).text, /déjà posée/)
  await sameCall(author, 'notify_when_done', { session: 'idle' })
  await sameCall(author, 'notify_when_done', { session: 'author' })
  await sameCall(author, 'notify_when_done', { session: 'fantome' })
  h.db.update(conversations).set({ status: 'awaiting_input' }).where(eq(conversations.id, 'idle')).run()
  assert.match((await sameCall(author, 'notify_when_done', { session: 'idle' })).text, /attend en ce moment une réponse/)
  assert.deepEqual(
    h.db.select().from(sessionWatches).all().map((watch) => `${watch.watcherConversationId}>${watch.targetConversationId}`),
    ['author>busy', 'author>idle'],
  )

  // read_session_messages : l'échange, et les reçus marqués lus des deux côtés.
  // Des horodatages distincts, dans l'ordre que l'ancien serveur a rendu : `note` avant
  // `out`. Deux `Date.now()` séparés tombaient tantôt sur la même milliseconde, tantôt non,
  // et l'ordre rendu changeait d'un passage à l'autre.
  h.db.delete(sessionMessages).run()
  const now = Date.now()
  h.db.insert(sessionMessages).values([
    { id: 'in', projectId: 'project', fromConversationId: 'busy', toConversationId: 'author', kind: 'message', body: 'Tu as fini ?', createdAt: now - 5 * 60_000 },
    { id: 'out', projectId: 'project', fromConversationId: 'author', toConversationId: 'busy', kind: 'message', body: 'Oui.', replyTo: 'in', createdAt: now },
    { id: 'note', projectId: 'project', fromConversationId: 'idle', toConversationId: 'author', kind: 'broadcast', body: 'Redémarrage.', createdAt: now - 1, deliveredAt: now, deliveredVia: 'steer' },
  ]).run()
  const read = await sameCall(author, 'read_session_messages', {})
  assert.match(read.text, /\[reçu de busy « Session busy », il y a 5 min, retenu, lu à l'instant\] id in/)
  assert.equal(h.db.select().from(sessionMessages).where(eq(sessionMessages.id, 'in')).get()?.deliveredVia, 'read')
  await sameCall(author, 'read_session_messages', { with: 'idle' })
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
  assert.equal(notes.length, 2)
  assert.ok(notes.every((note) => note.conversationId === 'author' && note.userId === null))
  assert.deepEqual(lists, [{ conversationId: 'author' }, { conversationId: 'author' }])
})
