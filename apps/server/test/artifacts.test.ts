import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import Fastify from 'fastify'
import { eq } from 'drizzle-orm'
import { conversations, openDatabase, projects, runMigrations, users } from '@solera/db'
import { DEFAULT_CLAUDE_CONFIG } from '@solera/protocol'
import { ArtifactStore } from '../src/artifacts/store.js'
import type { Config } from '../src/config.js'
import { registerErrorHandler } from '../src/http/errors.js'
import { registerArtifactRoutes } from '../src/http/routes/artifacts.js'
import { mcpApp, mcpClient, sessionScope } from './session-mcp-support.js'

const PDF = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.from('contenu du CV')])

async function harness(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'solera-artifacts-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'test.sqlite')
  const { db, sqlite } = openDatabase(dbPath)
  runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
  t.after(() => sqlite.close())
  for (const id of ['owner', 'other', 'admin']) db.insert(users).values({ id, username: id, displayName: id, passwordHash: '', isAdmin: id === 'admin', createdAt: 1 }).run()
  db.insert(projects).values({ id: 'project', name: 'Test', workspacePath: dir, ownerId: 'owner', visibility: 'private', createdAt: 1 }).run()
  db.insert(conversations).values({
    id: 'conv', projectId: 'project', userId: 'owner', title: 'Fil', agent: 'claude',
    config: JSON.stringify(DEFAULT_CLAUDE_CONFIG), status: 'idle', createdAt: 1, updatedAt: 1,
  }).run()

  const app = Fastify()
  app.addHook('preHandler', async (request) => {
    request.user = db.select().from(users).where(eq(users.id, String(request.headers['x-user'] ?? 'owner'))).get()
  })
  registerErrorHandler(app)
  const store = new ArtifactStore(db, join(dir, 'artifacts'))
  registerArtifactRoutes(app, store, { db, config: {} as Config })
  t.after(() => app.close())

  // `share_artifact` est servi par le serveur MCP, qui lit le fichier sur l'hôte et le
  // range dans le même magasin que lisent les routes d'artefacts.
  const mcp = await mcpApp(t, db, dbPath, undefined, undefined, { artifacts: store })
  const session = mcpClient(mcp.app, mcp.tokens.issue('conv', sessionScope({ projectId: 'project', conversationId: 'conv' })))
  /** Joue `share_artifact` avec le jeton de la session `conv`. */
  const shareArtifact = (args: Record<string, unknown>) => session.call('share_artifact', args)
  return { app, mcp: mcp.app, db, dir, store, shareArtifact }
}

test('share_artifact : les octets arrivent, une seule copie, lecture soumise aux droits du fil', async (t) => {
  const { app, db, dir, store, shareArtifact } = await harness(t)
  const file = join(dir, 'cv.pdf')
  await writeFile(file, PDF)

  const first = await shareArtifact({ path: file, caption: 'Ton CV' })
  assert.ok(!first.isError, first.text)
  const { artifact } = JSON.parse(first.text)
  assert.equal(artifact.filename, 'cv.pdf')
  assert.equal(artifact.mimeType, 'application/pdf')
  assert.equal(artifact.caption, 'Ton CV')

  // Le même contenu repartagé : deux lignes, un seul fichier sur disque.
  assert.ok(!(await shareArtifact({ path: file })).isError)
  const stored = await readdir(join(dir, 'artifacts'), { recursive: true })
  assert.equal(stored.filter((name) => /^[0-9a-f]{2}\/[0-9a-f]{64}$/.test(name)).length, 1)

  const read = await app.inject(artifact.url)
  assert.equal(read.statusCode, 200)
  assert.equal(read.headers['content-type'], 'application/pdf')
  assert.match(String(read.headers['content-disposition']), /^inline/)
  // Le panneau encadre le PDF : sans cette directive, le garde de cadre le refuserait.
  assert.equal(read.headers['content-security-policy'], "frame-ancestors 'self'")
  assert.deepEqual(read.rawPayload, PDF)

  assert.equal((await app.inject({ url: artifact.url, headers: { 'x-user': 'other' } })).statusCode, 404)
  db.update(projects).set({ visibility: 'shared' }).where(eq(projects.id, 'project')).run()
  assert.equal((await app.inject({ url: artifact.url, headers: { 'x-user': 'other' } })).statusCode, 200)

  // Il survit à la suppression du fil.
  db.delete(conversations).where(eq(conversations.id, 'conv')).run()
  assert.equal((await app.inject(artifact.url)).statusCode, 200)
  assert.ok(store.get(artifact.id))
})

test('share_artifact : un fichier inconnu, vide ou hors session est refusé clairement', async (t) => {
  const { mcp, dir, shareArtifact } = await harness(t)
  const empty = join(dir, 'vide.txt')
  await writeFile(empty, '')
  assert.match((await shareArtifact({ path: join(dir, 'absent.pdf') })).text, /impossible/)
  assert.match((await shareArtifact({ path: empty })).text, /vide/)
  // Sans jeton de session, le garde du serveur refuse l'appel avant tout outil.
  const noSession = await mcp.inject({
    method: 'POST', url: '/api/v1/mcp',
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'share_artifact', arguments: { path: empty } } },
  })
  assert.equal(noSession.statusCode, 401)
})

test('page Artefacts : liste filtrée, suppression réservée au propriétaire, contenu libéré au dernier', async (t) => {
  const { app, db, dir, store, shareArtifact } = await harness(t)
  const file = join(dir, 'cv.pdf')
  await writeFile(file, PDF)
  const a = JSON.parse((await shareArtifact({ path: file })).text).artifact
  const b = JSON.parse((await shareArtifact({ path: file })).text).artifact
  const get = async (path: string, user = 'owner') =>
    JSON.parse((await app.inject({ url: path, headers: { 'x-user': user } })).body)

  assert.equal((await get('/api/artifacts')).length, 2)
  assert.equal((await get('/api/artifacts?projet=none')).length, 0)
  assert.equal((await get('/api/artifacts?projet=project')).length, 2)
  // Privé : invisible d'un autre ; partagé : visible, mais pas supprimable.
  assert.equal((await get('/api/artifacts', 'other')).length, 0)
  db.update(projects).set({ visibility: 'shared' }).where(eq(projects.id, 'project')).run()
  const seen = await get('/api/artifacts', 'other')
  assert.equal(seen.length, 2)
  assert.equal(seen[0].canDelete, false)
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/artifacts/${a.id}`, headers: { 'x-user': 'other' } })).statusCode, 403)

  // Le fil supprimé, l'artefact reste listé.
  db.delete(conversations).where(eq(conversations.id, 'conv')).run()
  assert.equal((await get('/api/artifacts'))[0].conversationExists, false)

  const usage = await get('/api/artifacts/usage', 'admin')
  assert.equal(usage.count, 2)
  assert.equal(usage.bytes, PDF.byteLength)
  assert.equal(usage.logicalBytes, PDF.byteLength * 2)
  assert.equal((await app.inject({ url: '/api/artifacts/usage', headers: { 'x-user': 'owner' } })).statusCode, 403)

  // Le premier retrait ne libère rien : le second artefact lit encore le contenu.
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/artifacts/${a.id}` })).statusCode, 204)
  assert.equal((await app.inject(b.url)).statusCode, 200)
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/artifacts/${b.id}` })).statusCode, 204)
  assert.equal((await get('/api/artifacts/usage', 'admin')).bytes, 0)
  assert.equal(store.get(b.id), undefined)
})

test('ménage : un fichier sans artefact est retiré, un contenu lu ou tout frais est gardé', async (t) => {
  const { dir, store, shareArtifact } = await harness(t)
  const file = join(dir, 'cv.pdf')
  await writeFile(file, PDF)
  assert.ok(!(await shareArtifact({ path: file })).isError)
  const orphan = join(dir, 'artifacts', 'ab', 'f'.repeat(64))
  await mkdir(join(dir, 'artifacts', 'ab'), { recursive: true })
  await writeFile(orphan, 'orphelin')

  // Tout frais : peut être un envoi en cours, on n'y touche pas.
  assert.deepEqual(await store.sweepOrphans(), { files: 0, bytes: 0 })
  const old = new Date(Date.now() - 3_600_000)
  await utimes(orphan, old, old)
  assert.equal((await store.usage()).orphanFiles, 1)
  assert.deepEqual(await store.sweepOrphans(), { files: 1, bytes: 8 })
  const usage = await store.usage()
  assert.equal(usage.orphanFiles, 0)
  assert.equal(usage.bytes, PDF.byteLength)
})

test('share_artifact : le même nom devient la version suivante, un autre nom un artefact distinct', async (t) => {
  const { app, dir, shareArtifact } = await harness(t)
  const file = join(dir, 'rapport.pdf')
  await writeFile(file, PDF)
  const v1 = JSON.parse((await shareArtifact({ path: file })).text).artifact
  await writeFile(file, Buffer.concat([PDF, Buffer.from(' corrigé')]))
  const v2 = JSON.parse((await shareArtifact({ path: file })).text).artifact
  const other = join(dir, 'autre.pdf')
  await writeFile(other, PDF)
  const autre = JSON.parse((await shareArtifact({ path: other })).text).artifact
  assert.deepEqual([v1.version, v2.version, autre.version], [1, 2, 1])

  const list = (await app.inject(`/api/artifacts/${v1.id}/versions`)).json() as { id: string; version: number }[]
  assert.deepEqual(list.map((a) => [a.id, a.version]), [[v1.id, 1], [v2.id, 2]])
  assert.equal((await app.inject({ url: `/api/artifacts/${v2.id}/versions`, headers: { 'x-user': 'other' } })).statusCode, 404)
})
