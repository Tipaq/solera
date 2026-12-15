import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { MACHINE_WORKSPACE_ENVIRONMENT } from '@solera/protocol'
import { openDatabase, runMigrations, users, type Db } from '@solera/db'
import type { RunnerContext } from '../src/agents/types.js'
import type { Backend } from '../src/environments/confined/backend.js'
import { ConfinedEnvironment } from '../src/environments/confined/confined.js'
import { linuxBackend, probeLinux } from '../src/environments/confined/srt.js'
import { shellQuote } from '../src/platform/shells.js'
import { ConfinedRunnerHosts } from '../src/runner-hosts/confined.js'
import { runnerHostRouting } from '../src/runner-hosts/launcher.js'
import { RunnerHosts } from '../src/runner-hosts/registry.js'
import { workspaceScope } from './environment-support.js'

/**
 * L'hôte de runner dédié d'une session confinée sur la machine (#732) : lancé détaché
 * dans le bac à sable de la session, avec son propre jeton, et retrouvé par la session
 * reconstruite après un redémarrage du serveur.
 */

/**
 * Un hôte de remplacement : il lit son boot, rend compte de ce qu'il voit dans son spool,
 * joint le port de son URL s'il y en a un, puis attend qu'on le tue. Son nom contient
 * `runner-host`, comme le vrai : le registre ne tue rien d'autre.
 */
const STAND_IN = `
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'
let data = ''
for await (const chunk of process.stdin) data += chunk
const boot = JSON.parse(data)
const readable = (path) => { try { readFileSync(path); return true } catch { return false } }
mkdirSync(boot.spoolDir, { recursive: true })
writeFileSync(join(boot.spoolDir, 'report.json'), JSON.stringify({
  boot,
  argv: process.argv,
  cwd: process.cwd(),
  env: { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? null, SECRET: process.env.SOLERA_TEST_SECRET ?? null },
  secretReadable: process.env.SOLERA_TEST_SECRET_FILE ? readable(process.env.SOLERA_TEST_SECRET_FILE) : null,
}))
const port = Number(new URL(boot.url).port)
if (port) connect(port, '127.0.0.1', function () { this.end(boot.token) }).on('error', () => undefined)
setInterval(() => undefined, 1000)
`

async function fixture(t: TestContext, under: string) {
  const dir = await realpath(await mkdtemp(join(under, '.solera-confined-host-test-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { db, sqlite } = openDatabase(join(dir, 'test.sqlite'))
  t.after(() => sqlite.close())
  runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
  db.insert(users).values({ id: 'owner', username: 'owner', displayName: 'owner', passwordHash: '', createdAt: 1 }).run()
  const entry = join(dir, 'bundle', 'runner-host-stand-in.mjs')
  await mkdir(dirname(entry), { recursive: true })
  await writeFile(entry, STAND_IN)
  const workspace = join(dir, 'workspace')
  await mkdir(workspace)
  return { dir, db, entry, workspace }
}

function registry(db: Db, dir: string, confined: ConfinedRunnerHosts, url: string) {
  const hosts = new RunnerHosts({
    db,
    journal: { flush: () => undefined },
    ...runnerHostRouting({
      machineUrl: url,
      launchMachine: () => undefined,
      podUrl: null,
      confined: { handles: (key) => ConfinedRunnerHosts.handles(key), launch: (key, boot) => confined.launch(key, boot) },
    }),
    spoolDir: join(dir, 'spool-commun'),
    orphanMs: 60_000,
    connectTimeoutMs: 1_500,
  })
  confined.useRunnerHosts(hosts)
  return hosts
}

async function until<T>(read: () => T | null | undefined | false, what: string, ms = 10_000): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const value = read()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`attendu : ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const reportOf = (root: string) => {
  try {
    return JSON.parse(readFileSync(join(root, 'tmp', '.solera-runner-host', 'report.json'), 'utf8')) as {
      boot: Record<string, unknown>
      argv: string[]
      cwd: string
      env: Record<string, string | null>
      secretReadable: boolean | null
    }
  } catch {
    return null
  }
}

/** Ce qu'un `createRunner` lit du contexte avant que l'hôte se connecte : rien. */
const noContext = { conversationId: 'conv-1' } as unknown as RunnerContext

/** srt remplacé par la commande nue : ce qu'on vérifie ici est autour du bac à sable. */
function plainBackend(seen: { extra: readonly string[] }): Backend {
  return {
    name: 'bwrap',
    coveredRoots: [],
    deniedRoots: [],
    wrap: async (_plan, _dirs, launch, extraReadable) => {
      seen.extra = extraReadable
      const line = [launch.command, ...launch.args].map(shellQuote).join(' ')
      return { command: '/bin/sh', args: ['-c', `exec ${line}`], detached: false, line }
    },
    done: () => undefined,
  }
}

test('une session confinée lance son hôte détaché, jeton par stdin, dans ses dossiers privés, et la session reprise le retrouve', { skip: process.platform === 'win32' && 'pas de bac à sable natif' }, async (t) => {
  const { dir, db, entry, workspace } = await fixture(t, tmpdir())
  const confined = new ConfinedRunnerHosts(join(dir, 'logs'))
  const hosts = registry(db, dir, confined, 'ws://127.0.0.1:1/api/v1/runners/connect')
  const seen = { extra: [] as readonly string[] }
  const environment = new ConfinedEnvironment(plainBackend(seen), workspaceScope(workspace), undefined, null, { conversationId: 'conv-1', hosts: confined, entry })
  t.after(() => environment.close())
  const key = environment.runnerHost!
  assert.match(key, /^confined:conv-1:[0-9a-f-]{36}$/u, 'une clé par runner')

  // Le CLI, cherché par son lien : l'hôte le reçoit par son chemin réel, que son bac à
  // sable rend lisible.
  const cli = join(dir, 'versions', '1.0', 'claude')
  await mkdir(dirname(cli), { recursive: true })
  await writeFile(cli, '#!/bin/sh\n')
  await chmod(cli, 0o755)
  await mkdir(join(dir, 'bin'))
  await symlink(cli, join(dir, 'bin', 'claude'))
  assert.equal(environment.resolveBinary(join(dir, 'bin', 'claude'), join(dir, 'managed')), cli)

  const saved = { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, SOLERA_TEST_SECRET: process.env.SOLERA_TEST_SECRET }
  process.env.XDG_RUNTIME_DIR = '/run/user/4242'
  process.env.SOLERA_TEST_SECRET = 'du serveur'
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })
  // Le remplaçant ne se connecte pas : le lancement se voit, puis le délai expire.
  await assert.rejects(hosts.createRunner(key, noContext, false), { code: 'runner_host_unavailable' })
  const root = environment.privateRoot!
  assert.equal(root, await realpath(join(tmpdir(), `solera-confined-runner-${key.slice('confined:'.length).replace(':', '-')}`)))
  const report = await until(() => reportOf(root), 'compte rendu de l’hôte')

  assert.match(String(report.boot.token), /^solera_runner_/)
  assert.ok(!report.argv.join(' ').includes(String(report.boot.token)), 'le jeton ne passe pas par l’argv')
  assert.equal(report.boot.url, 'ws://127.0.0.1:1/api/v1/runners/connect', 'le port principal, comme l’hôte de la machine')
  assert.deepEqual(report.boot.environment, MACHINE_WORKSPACE_ENVIRONMENT, 'ses runners se savent confinés')
  assert.equal(report.boot.spoolDir, join(root, 'tmp', '.solera-runner-host'), 'son spool dans le tmp privé, pas dans celui des autres hôtes')
  assert.equal(report.boot.bundledPty, process.platform === 'linux' ? true : undefined)
  assert.equal(report.cwd, join(root, 'home'))
  assert.equal(report.env.HOME, join(root, 'home'))
  assert.equal(report.env.TMPDIR, join(root, 'tmp'))
  assert.equal(report.env.XDG_RUNTIME_DIR, null, 'le shell retire ce que systemd-run lisait')
  assert.equal(report.env.SECRET, null, 'l’environnement du serveur ne passe pas')
  assert.ok(seen.extra.includes(dirname(cli)), 'le CLI est lisible du bac à sable de l’hôte')
  assert.ok(seen.extra.includes(join(dir, 'bundle')), 'le bundle aussi')

  const pid = await until(() => hosts.pid(key), 'pid noté')
  assert.ok(alive(pid))
  assert.ok(environment.pids().includes(pid), 'Services compte l’hôte avec la session')

  // Le serveur redémarre : la session reprise reconstruit son bac à sable avec la clé que
  // le registre a gardée, et retrouve les dossiers privés de l'hôte vivant. L'ancien,
  // fermé ensuite, ne touche à rien.
  const resumed = new ConfinedEnvironment(plainBackend(seen), workspaceScope(workspace), undefined, null, { conversationId: 'conv-1', hosts: confined, entry, key })
  t.after(() => resumed.close())
  assert.equal(resumed.runnerHost, key)
  const source = join(dir, 'piece.txt')
  await writeFile(source, 'contenu')
  const [shared, image] = await resumed.shareAttachments([
    { id: 'a1', filename: 'piece.txt', path: source, inlineImage: false },
    { id: 'a2', filename: 'image.png', path: source, inlineImage: true },
  ])
  assert.equal(shared!.path, join(root, 'tmp', 'solera-attachments', 'a1', 'piece.txt'), 'une pièce jointe que l’hôte vivant voit')
  // Le runner lit une image en ligne lui-même : sous srt, le dossier des pièces jointes
  // du serveur lui est caché.
  assert.equal(image!.path, join(root, 'tmp', 'solera-attachments', 'a2', 'image.png'), 'une image en ligne aussi')
  assert.equal(image!.inlineImage, true)
  await environment.close()
  assert.ok(alive(pid), 'un bac à sable remplacé n’arrête pas l’hôte')
  assert.ok(reportOf(root), 'ni n’efface les dossiers privés')

  // La fin de la session : l'hôte est arrêté, ses dossiers effacés.
  await resumed.close()
  await until(() => !alive(pid), 'hôte arrêté')
  assert.equal(hosts.pid(key), null)
  assert.equal(reportOf(root), null, 'dossiers privés effacés')
})

test('un runner relancé pendant que le précédent s’arrête a son hôte et ses dossiers à lui', { skip: process.platform === 'win32' && 'pas de bac à sable natif' }, async (t) => {
  const { dir, db, entry, workspace } = await fixture(t, tmpdir())
  const confined = new ConfinedRunnerHosts(join(dir, 'logs'))
  const hosts = registry(db, dir, confined, 'ws://127.0.0.1:1/api/v1/runners/connect')
  const seen = { extra: [] as readonly string[] }
  const sandbox = () => new ConfinedEnvironment(plainBackend(seen), workspaceScope(workspace), undefined, null, { conversationId: 'conv-1', hosts: confined, entry })
  const old = sandbox()
  t.after(() => old.close())
  await assert.rejects(hosts.createRunner(old.runnerHost!, noContext, false), { code: 'runner_host_unavailable' })
  const oldPid = await until(() => hosts.pid(old.runnerHost!), 'premier hôte')
  // L'arrêt n'est pas attendu : le suivant démarre pendant que le premier ferme.
  const closing = old.close()
  const next = sandbox()
  t.after(() => next.close())
  assert.notEqual(next.runnerHost, old.runnerHost)
  await assert.rejects(hosts.createRunner(next.runnerHost!, noContext, false), { code: 'runner_host_unavailable' })
  const nextPid = await until(() => hosts.pid(next.runnerHost!), 'second hôte')
  await closing
  assert.ok(!alive(oldPid), 'le premier hôte est arrêté')
  assert.ok(alive(nextPid), 'le second vit')
  assert.ok(reportOf(next.privateRoot!), 'ses dossiers sont intacts')
  await next.close()
  await until(() => !alive(nextPid), 'second hôte arrêté')
})

test('les dossiers privés d’un hôte refusent un chemin du tmp qui n’est pas un dossier privé', { skip: process.platform === 'win32' && 'pas de bac à sable natif' }, async (t) => {
  const { dir, entry, workspace } = await fixture(t, tmpdir())
  const confined = new ConfinedRunnerHosts(join(dir, 'logs'))
  const key = 'confined:conv-piege:0'
  const path = join(tmpdir(), 'solera-confined-runner-conv-piege-0')
  await symlink(dir, path)
  t.after(() => rm(path, { force: true }))
  const environment = new ConfinedEnvironment(plainBackend({ extra: [] }), workspaceScope(workspace), undefined, null, { conversationId: 'conv-piege', hosts: confined, entry, key })
  t.after(() => environment.close())
  await assert.rejects(
    environment.shareAttachments([{ id: 'a', filename: 'f', path: entry, inlineImage: false }]),
    /not a private directory/u,
  )
})

const bwrapUsable = process.platform === 'linux' && (await probeLinux()) === null

test('srt, pour de vrai : l’hôte de la session tourne sous bwrap, joint le serveur sur la boucle locale, et ne lit pas le home', { skip: !bwrapUsable && 'bwrap indisponible ici' }, async (t) => {
  // Sous le home, caché du bac à sable : le bundle n'y est lisible que parce que la
  // session le rend lisible.
  const { dir, db, entry, workspace } = await fixture(t, homedir())
  const secret = join(dir, 'secret')
  await writeFile(secret, 'x')
  const saved = process.env.SOLERA_TEST_SECRET_FILE
  // Une variable que le confinement garde : le chemin, pas le secret.
  process.env.SOLERA_TEST_SECRET_FILE = secret
  t.after(() => (saved === undefined ? delete process.env.SOLERA_TEST_SECRET_FILE : (process.env.SOLERA_TEST_SECRET_FILE = saved)))
  const scope = { ...workspaceScope(workspace), env: { ...workspaceScope(workspace).env, SOLERA_TEST_SECRET_FILE: secret } }

  const tokens: string[] = []
  const server = createServer((socket) => {
    let data = ''
    socket.on('data', (chunk) => (data += String(chunk)))
    socket.on('end', () => tokens.push(data))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const port = (server.address() as { port: number }).port

  const confined = new ConfinedRunnerHosts(join(dir, 'logs'))
  const hosts = registry(db, dir, confined, `ws://127.0.0.1:${String(port)}/api/v1/runners/connect`)
  const environment = new ConfinedEnvironment(linuxBackend, scope, undefined, null, { conversationId: 'conv-srt', hosts: confined, entry })
  t.after(() => environment.close())
  await assert.rejects(hosts.createRunner(environment.runnerHost!, noContext, false), { code: 'runner_host_unavailable' })
  const root = environment.privateRoot!
  const report = await until(() => reportOf(root), 'compte rendu de l’hôte confiné')
  assert.equal(report.secretReadable, false, 'le home de l’hôte reste caché')
  const token = await until(() => tokens[0], 'connexion sur la boucle locale')
  assert.equal(token, report.boot.token, 'le réseau de l’hôte, partagé')

  // Le shell garde bwrap pour enfant : bwrap meurt avec son parent, qui n'est pas le serveur.
  const pid = await until(() => hosts.pid(environment.runnerHost!), 'pid noté')
  const children = readFileSync(`/proc/${String(pid)}/task/${String(pid)}/children`, 'utf8').trim().split(/\s+/u).filter(Boolean)
  assert.ok(
    children.some((child) => readFileSync(`/proc/${child}/comm`, 'utf8').trim() === 'bwrap'),
    `bwrap enfant du shell détaché : ${children.join(' ')}`,
  )

  await environment.close()
  await until(() => !alive(pid), 'hôte arrêté')
})
