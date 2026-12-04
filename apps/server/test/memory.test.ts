import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import Fastify from 'fastify'
import { eq } from 'drizzle-orm'
import { openDatabase, projects, runMigrations, users } from '@solera/db'
import type { ProjectMemoryDto } from '@solera/protocol'
import { dataPaths, type Config } from '../src/config.js'
import { registerErrorHandler } from '../src/http/errors.js'
import { registerMemoryRoutes } from '../src/http/routes/memory.js'
import { sessionMcp, sessionScope } from './session-mcp-support.js'
import {
  claudeNativeMemoryDir,
  ensureProjectMemory,
  memoryAppendixForCodex,
  projectMemoryDir,
} from '../src/memory/store.js'

async function harness(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'solera-memory-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  // La mémoire Claude d'avant, dans un CLAUDE_CONFIG_DIR jetable.
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = join(dir, 'claude')
  t.after(() => {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
  })

  const workspace = join(dir, 'ws')
  await mkdir(workspace)
  const dbPath = join(dir, 'test.sqlite')
  const { db, sqlite } = openDatabase(dbPath)
  runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
  t.after(() => sqlite.close())
  db.insert(users).values({ id: 'owner', username: 'owner', displayName: 'Owner', passwordHash: '', createdAt: 1 }).run()
  db.insert(projects).values({ id: 'project', name: 'project', workspacePath: workspace, ownerId: 'owner', visibility: 'private', createdAt: 1 }).run()

  const root = join(dir, 'memory')
  const app = Fastify()
  app.addHook('preHandler', async (request) => {
    request.user = db.select().from(users).where(eq(users.id, 'owner')).get()
  })
  registerErrorHandler(app)
  registerMemoryRoutes(app, { db, config: { paths: { ...dataPaths(dir), memory: root } } as Config })
  t.after(() => app.close())

  const memoryDir = projectMemoryDir(root, 'project')
  const session = await sessionMcp(t, db, dbPath, sessionScope({ projectId: 'project', conversationId: 'c', memoryDir }))
  const mcp = (name: string, args: object = {}) => session.call(name, args)
  const memory = async () => (await app.inject({ url: '/api/projects/project/memory' })).json<ProjectMemoryDto>()

  return { root, workspace, memoryDir, app, mcp, memory }
}

const NOTE = '---\nname: port-du-serveur\ndescription: Le serveur de dev écoute sur 4242\nmetadata:\n  type: project\n---\n\nPort 4242.\n'

test('premier lancement : la mémoire Claude du workspace est copiée, une seule fois', async (t) => {
  const { root, workspace, memoryDir, memory } = await harness(t)
  const native = claudeNativeMemoryDir(workspace)
  await mkdir(native, { recursive: true })
  await writeFile(join(native, 'MEMORY.md'), '- [Ancienne](ancienne.md) — note d’avant\n')
  await writeFile(join(native, 'ancienne.md'), 'Une note d’avant.')

  const listed = await memory()
  assert.deepEqual(listed.files.map((file) => file.file), ['MEMORY.md', 'ancienne.md'])
  assert.equal(listed.importedFrom?.dir, native)
  // L'original reste, pour une session lancée hors de Solera.
  assert.equal(await readFile(join(native, 'ancienne.md'), 'utf8'), 'Une note d’avant.')

  // Vidée à la main, elle ne se remplit pas de nouveau.
  await rm(join(memoryDir, 'ancienne.md'))
  await rm(join(memoryDir, 'MEMORY.md'))
  ensureProjectMemory(root, 'project', workspace)
  assert.deepEqual((await memory()).files, [])
})

test('interface : lire, écrire, supprimer une note avec sa ligne d’index', async (t) => {
  const { app, memory } = await harness(t)
  assert.equal((await memory()).importedFrom, null)

  const put = (file: string, content: string) =>
    app.inject({ method: 'PUT', url: `/api/projects/project/memory/${file}`, payload: { content } })
  assert.equal((await put('MEMORY.md', '- [Port](port.md) — 4242\n- [Autre](autre.md)\n')).statusCode, 204)
  assert.equal((await put('port.md', NOTE)).statusCode, 204)
  assert.equal((await put('..%2Fevil.md', 'x')).statusCode, 400)
  assert.equal((await put('notes.txt', 'x')).statusCode, 400)

  assert.equal((await app.inject({ method: 'DELETE', url: '/api/projects/project/memory/port.md' })).statusCode, 204)
  const after = await memory()
  assert.deepEqual(after.files.map((file) => file.file), ['MEMORY.md'])
  assert.equal(after.files[0]!.content, '- [Autre](autre.md)\n')

  // « Retirer aussi sa ligne de MEMORY.md » décoché : la note part, sa ligne reste.
  assert.equal((await put('autre.md', NOTE)).statusCode, 204)
  assert.equal((await app.inject({ method: 'DELETE', url: '/api/projects/project/memory/autre.md?index=keep' })).statusCode, 204)
  const kept = await memory()
  assert.deepEqual(kept.files.map((file) => file.file), ['MEMORY.md'])
  assert.equal(kept.files[0]!.content, '- [Autre](autre.md)\n')
})

test('outils MCP : Codex lit, écrit et retire des notes, l’index suit', async (t) => {
  const { memoryDir, mcp, memory } = await harness(t)
  await memory()

  assert.match((await mcp('read_memory')).text, /Mémoire vide/)
  assert.equal((await mcp('write_memory', { file: '../evil.md', content: 'x' })).isError, true)

  const written = await mcp('write_memory', { file: 'port-du-serveur.md', content: NOTE })
  assert.equal(written.isError, undefined)
  assert.match(written.text, /ajoutée à MEMORY\.md/)
  assert.equal(
    await readFile(join(memoryDir, 'MEMORY.md'), 'utf8'),
    '- [port-du-serveur](port-du-serveur.md) — Le serveur de dev écoute sur 4242\n',
  )
  // Réécrire une note déjà indexée ne double pas sa ligne.
  await mcp('write_memory', { file: 'port-du-serveur.md', content: NOTE.replace('4242.', '4243.') })
  assert.equal((await readFile(join(memoryDir, 'MEMORY.md'), 'utf8')).split('\n').filter(Boolean).length, 1)
  assert.match((await mcp('read_memory', { file: 'port-du-serveur.md' })).text, /4243/)
  assert.match((await mcp('read_memory')).text, /Notes : port-du-serveur\.md/)

  assert.equal((await mcp('write_memory', { file: 'port-du-serveur.md', delete: true })).isError, undefined)
  assert.equal((await mcp('write_memory', { file: 'port-du-serveur.md', delete: true })).isError, true)
  assert.equal((await readFile(join(memoryDir, 'MEMORY.md'), 'utf8')).trim(), '')
})

test('Codex : l’index et le dossier en début de session', async (t) => {
  const { memoryDir, memory } = await harness(t)
  await memory()
  assert.equal(memoryAppendixForCodex(memoryDir, false), null)
  assert.match(memoryAppendixForCodex(memoryDir, true) ?? '', /encore vide[\s\S]*write_memory/)

  await writeFile(join(memoryDir, 'MEMORY.md'), '- [Port](port.md) — 4242\n')
  const text = memoryAppendixForCodex(memoryDir, false) ?? ''
  assert.match(text, /# Mémoire du projet/)
  assert.ok(text.includes(memoryDir))
  assert.match(text, /- \[Port\]\(port\.md\) — 4242/)
  assert.doesNotMatch(text, /write_memory/)
})
