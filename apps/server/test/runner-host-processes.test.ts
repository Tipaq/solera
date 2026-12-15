import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import websocket from '@fastify/websocket'
import Fastify from 'fastify'
import { DEVCONTAINER_ENVIRONMENT, RUNNER_CONNECT_PATH, RUNNER_TOKEN_PREFIX } from '@solera/protocol'
import { openDatabase, runMigrations } from '@solera/db'
import { hostEnvironment } from '../src/environments/host.js'
import type { ProcessExit } from '../src/environments/process.js'
import { RelayedEnvironment } from '../src/environments/relayed.js'
import { RunnerHost } from '../src/runner-host/host.js'
import { HostProcesses } from '../src/runner-host/processes.js'
import { MemorySpool } from '../src/runner-host/spool.js'
import { runnerHosts as runnerHostsTable } from '@solera/db'
import type { RunnerHostBoot } from '../src/runner-hosts/launcher.js'
import { RunnerHosts, type HostProcessRelay } from '../src/runner-hosts/registry.js'

/**
 * L'API de processus de l'hôte (protocole v2, #637), de bout en bout : un fournisseur
 * relayé côté serveur, une vraie connexion WebSocket, un hôte dans le process du test qui
 * lance de vrais processus.
 */

/** Un environnement relayé dont les chemins sont ceux du test. */
class TestEnvironment extends RelayedEnvironment {
  constructor(relay: HostProcessRelay) {
    super(DEVCONTAINER_ENVIRONMENT, relay, 'pod:test')
  }
  resolveBinary(): string | null {
    return null
  }
  pathInside(hostPath: string): string {
    return hostPath
  }
  pathOutside(insidePath: string): string {
    return insidePath
  }
  urlOfHost(url: string): string {
    return url
  }
}

async function harness(
  t: TestContext,
  options: { protocol?: number; processGraceMs?: number; killAfterMs?: number; external?: boolean; withoutFeatures?: boolean } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'solera-runner-processes-'))
  const { db, sqlite } = openDatabase(join(dir, 'test.sqlite'))
  runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
  const app = Fastify()
  await app.register(websocket)
  const started: RunnerHost[] = []
  let launched = 0
  let url = ''
  const start = (boot: RunnerHostBoot) => {
      const host = new RunnerHost({
        url: boot.url,
        token: boot.token,
        version: 'test',
        environment: hostEnvironment,
        createRunner: () => {
          throw new Error('no runner here')
        },
        spool: new MemorySpool(),
        retry: { initialMs: 20, maxMs: 50 },
        processGraceMs: options.processGraceMs ?? boot.processGraceMs,
        killAfterMs: options.killAfterMs ?? 300,
      })
      if (options.protocol !== undefined || options.withoutFeatures) {
        const internals = host as unknown as { send(message: { t: string; protocol?: number; features?: string[] }): boolean }
        const send = internals.send.bind(host)
        internals.send = (message) => {
          if (message.t !== 'hello') return send(message)
          const hello = { ...message, ...(options.protocol !== undefined ? { protocol: options.protocol } : {}) }
          // Un hôte d'avant #749, qui n'annonce rien.
          if (options.withoutFeatures) delete hello.features
          return send(hello)
        }
      }
      started.push(host)
      host.connect()
      return host
  }
  const hosts = new RunnerHosts({
    db,
    journal: { flush: () => undefined },
    connectUrl: () => url,
    spoolDir: '/unused',
    orphanMs: 60_000,
    connectTimeoutMs: 2_000,
    // Un hôte externe, comme celui d'un pod : le serveur ne le lance jamais (#652).
    ...(options.external ? { external: () => true } : {}),
    launch: (_key, boot) => {
      launched++
      start(boot)
      return undefined
    },
  })
  hosts.register(app)
  await app.listen({ port: 0, host: '127.0.0.1' })
  const address = app.server.address()
  if (!address || typeof address === 'string') throw new Error('no address')
  url = `ws://127.0.0.1:${address.port}${RUNNER_CONNECT_PATH}`
  t.after(async () => {
    hosts.close()
    for (const host of started) await host.close()
    await app.close()
    sqlite.close()
    await rm(dir, { recursive: true, force: true })
  })
  return { dir, db, hosts, started, start, launched: () => launched, environment: new TestEnvironment(hosts.processRelay('pod:test')) }
}

async function until(predicate: () => boolean | Promise<boolean>, what: string, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timeout: ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function readPid(file: string): Promise<number> {
  await until(() => existsSync(file), `pid in ${file}`)
  let text = ''
  await until(async () => (text = (await readFile(file, 'utf8')).trim()).length > 0, `pid written in ${file}`)
  return Number(text)
}

test('spawn : stdin, stdout, stderr et code de sortie traversent la connexion', async (t) => {
  const { environment } = await harness(t)
  const child = environment.spawn({ command: '/bin/sh', args: ['-c', 'cat; echo err >&2; exit 3'], env: { ...process.env, SOLERA_TEST_VAR: 'x' } })
  const out: Buffer[] = []
  const err: Buffer[] = []
  child.stdout.on('data', (data: Buffer) => out.push(data))
  child.stderr.on('data', (data: Buffer) => err.push(data))
  child.stdin.write('bonjour ')
  child.stdin.end('monde')
  const exit = await child.exit
  assert.deepEqual(exit, { code: 3, signal: null })
  assert.equal(Buffer.concat(out).toString(), 'bonjour monde')
  assert.equal(Buffer.concat(err).toString(), 'err\n')
})

test("exec : sorties rendues sur un code non nul, environnement ajouté à celui de l'hôte, dossier vu de l'intérieur", async (t) => {
  const { environment, dir } = await harness(t)
  const result = await environment.exec({
    command: '/bin/sh',
    args: ['-c', 'pwd; echo "$SOLERA_ADDED"; [ -n "$PATH" ] && echo path; exit 2'],
    cwd: dir,
    env: { ...process.env, SOLERA_ADDED: 'ajouté' },
    timeoutMs: 5_000,
  })
  assert.deepEqual(result, { stdout: `${dir}\najouté\npath\n`, stderr: '', code: 2 })
})

test('exec : un délai dépassé rejette et tue le processus ; une commande introuvable rejette', async (t) => {
  const { environment, dir } = await harness(t)
  const pidFile = join(dir, 'sleep.pid')
  await assert.rejects(
    environment.exec({ command: '/bin/sh', args: ['-c', `echo $$ > ${pidFile}; exec sleep 30`], timeoutMs: 300 }),
    /did not finish within 300 ms/,
  )
  const pid = await readPid(pidFile)
  await until(() => !alive(pid), 'sleep killed')
  await assert.rejects(environment.exec({ command: '/nonexistent/solera-cli', args: [], timeoutMs: 2_000 }), /ENOENT/)
})

test('pty : sortie décodée, écriture, redimensionnement et fin', async (t) => {
  const { environment } = await harness(t)
  const pty = environment.spawnPty({
    command: '/bin/sh',
    args: ['-c', 'echo prêt; read line; stty size; echo "lu:$line"'],
    name: 'xterm-256color',
    cols: 80,
    rows: 24,
  })
  let output = ''
  pty.onData((data) => (output += data))
  await until(() => output.includes('prêt'), 'prompt')
  pty.resize(100, 30)
  await new Promise((resolve) => setTimeout(resolve, 100))
  pty.write('salut\r')
  const exit = await pty.exit
  assert.equal(exit.code, 0)
  assert.match(output, /30 100/)
  assert.match(output, /lu:salut/)
})

test('kill : SIGTERM au groupe entier, SIGKILL à qui ignore SIGTERM', async (t) => {
  const { environment, dir } = await harness(t, { killAfterMs: 200 })
  const childPid = join(dir, 'child.pid')
  // Le groupe : un shell qui ignore TERM et HUP, et son enfant en arrière-plan.
  const child = environment.spawn({
    command: '/bin/sh',
    args: ['-c', `trap '' TERM HUP; sleep 30 & echo $! > ${childPid}; wait; wait`],
  })
  const grandchild = await readPid(childPid)
  child.kill()
  const exit: ProcessExit = await child.exit
  assert.equal(exit.code, null)
  assert.equal(exit.signal, 'SIGKILL')
  await until(() => !alive(grandchild), 'background child killed with the group')
})

test('copyIn et copyOut : un dossier et un fichier, par tar dans les deux sens', async (t) => {
  const { environment, dir } = await harness(t)
  const source = join(dir, 'source')
  await mkdir(join(source, 'sub'), { recursive: true })
  await writeFile(join(source, 'a.txt'), 'A')
  await writeFile(join(source, 'sub', 'b.txt'), 'B')
  const inside = join(dir, 'inside')
  await environment.copyIn(source, inside)
  assert.equal(await readFile(join(inside, 'sub', 'b.txt'), 'utf8'), 'B')
  await environment.copyIn(join(source, 'a.txt'), join(dir, 'inside-file', 'renamed.txt'))
  assert.equal(await readFile(join(dir, 'inside-file', 'renamed.txt'), 'utf8'), 'A')
  const back = join(dir, 'back')
  await environment.copyOut(inside, back)
  assert.equal(await readFile(join(back, 'a.txt'), 'utf8'), 'A')
  await environment.copyOut(join(inside, 'sub', 'b.txt'), join(dir, 'out', 'b-copy.txt'))
  assert.equal(await readFile(join(dir, 'out', 'b-copy.txt'), 'utf8'), 'B')
})

test("sans serveur au-delà du délai de grâce, l'hôte tue ses processus", async (t) => {
  const { environment, dir, hosts } = await harness(t, { processGraceMs: 150 })
  const pidFile = join(dir, 'long.pid')
  const child = environment.spawn({ command: '/bin/sh', args: ['-c', `echo $$ > ${pidFile}; exec sleep 30`] })
  const pid = await readPid(pidFile)
  // Le serveur s'arrête : il ne relance pas l'hôte, qui reste seul.
  hosts.close()
  const record = (hosts as unknown as { hosts: Map<string, { link: { socket: { terminate(): void } } | null }> }).hosts.get('pod:test')
  record?.link?.socket.terminate()
  await until(() => !alive(pid), 'process killed after the grace delay')
  void child
})

test("au retour de l'hôte, le serveur relâche les processus qu'il ne connaît plus", async (t) => {
  const { environment, dir, hosts } = await harness(t)
  const pidFile = join(dir, 'forgotten.pid')
  environment.spawn({ command: '/bin/sh', args: ['-c', `echo $$ > ${pidFile}; exec sleep 30`] })
  const pid = await readPid(pidFile)
  // Un serveur qui a redémarré n'a plus ce processus ; l'hôte, coupé, revient l'annoncer.
  const record = (
    hosts as unknown as { hosts: Map<string, { processes: Map<string, unknown>; link: { socket: { terminate(): void } } | null }> }
  ).hosts.get('pod:test')!
  record.processes.clear()
  record.link?.socket.terminate()
  await until(() => !alive(pid), 'released process killed')
  // Le même environnement relance aussitôt : l'hôte est revenu.
  assert.equal((await environment.exec({ command: '/bin/echo', args: ['encore'], timeoutMs: 5_000 })).stdout, 'encore\n')
})

test("un kill pendant une coupure finit le processus pour le serveur ; l'hôte le tue à son retour", async (t) => {
  const { environment, dir, hosts } = await harness(t)
  const pidFile = join(dir, 'cut.pid')
  const child = environment.spawn({ command: '/bin/sh', args: ['-c', `echo $$ > ${pidFile}; exec sleep 30`] })
  const pid = await readPid(pidFile)
  const record = (hosts as unknown as { hosts: Map<string, { link: { socket: { terminate(): void } } | null }> }).hosts.get('pod:test')!
  record.link?.socket.terminate()
  await until(() => record.link === null, 'link lost on the server')
  child.kill()
  assert.deepEqual(await child.exit, { code: null, signal: 'SIGTERM' })
  await until(() => !alive(pid), 'killed once the host is back')
})

test("un hôte v1 n'a pas d'API de processus : le lancement échoue franchement", async (t) => {
  const { environment } = await harness(t, { protocol: 1 })
  const exit = await environment.spawn({ command: '/bin/true', args: [] }).exit
  assert.equal(exit.code, null)
  assert.match(String(exit.error?.message), /too old to run processes/)
})

test('un kill perdu sur une connexion à moitié morte : relâché au retour de l’hôte', async (t) => {
  const { environment, dir, hosts } = await harness(t)
  const pidFile = join(dir, 'half-dead.pid')
  const child = environment.spawn({ command: '/bin/sh', args: ['-c', `echo $$ > ${pidFile}; exec sleep 30`] })
  const pid = await readPid(pidFile)
  const record = (
    hosts as unknown as { hosts: Map<string, { link: { send(message: { t: string }): void; socket: { terminate(): void } } | null }> }
  ).hosts.get('pod:test')!
  const link = record.link!
  // Le socket est mort sans que TCP l'ait dit : le `kill` part dans le vide.
  const send = link.send.bind(link)
  link.send = (message) => {
    if (message.t !== 'process.kill') send(message)
  }
  child.kill()
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(alive(pid), true)
  link.socket.terminate()
  assert.deepEqual(await child.exit, { code: null, signal: 'SIGTERM' })
  await until(() => !alive(pid), 'killed once the host is back')
})

test('une sortie qui déborde la file pendant une coupure : plus rien n’est gardé, et sa fin le dit', async () => {
  const sent: { t: string; data?: string; error?: string }[] = []
  const processes = new HostProcesses({ send: (message) => (sent.push(message), true), bufferBytes: 1_000 })
  processes.receive({ t: 'process.spawn', id: 'p', command: '/bin/sh', args: ['-c', 'head -c 3000 /dev/zero; sleep 0.2; echo fin'] })
  await new Promise((resolve) => setTimeout(resolve, 600))
  processes.online()
  const exit = sent.find((message) => message.t === 'process.exit')
  assert.match(String(exit?.error), /Output lost/)
  // Le petit « fin » d'après le débordement n'est pas passé non plus : pas de sortie à trous.
  const output = sent.filter((message) => message.t === 'process.output').map((message) => Buffer.from(message.data!, 'base64').toString())
  assert.equal(output.join('').includes('fin'), false)
})

test("avec la contre-pression, l'hôte cesse de lire une sortie que le serveur n'acquitte pas, et la rend entière, avant sa fin (#749)", async () => {
  const sent: { t: string; id?: string; data?: string }[] = []
  const processes = new HostProcesses({ send: (message) => (sent.push(message), true), windowBytes: 1_000 })
  processes.online(true)
  processes.receive({ t: 'process.spawn', id: 'p', command: '/bin/sh', args: ['-c', 'head -c 200000 /dev/zero; echo fin'] })
  const bytes = () => sent.filter((message) => message.t === 'process.output').reduce((sum, message) => sum + Buffer.from(message.data!, 'base64').length, 0)
  await until(() => bytes() > 0, 'first output')
  await new Promise((resolve) => setTimeout(resolve, 400))
  // Une lecture de plus, au plus, après la fenêtre : la sortie s'arrête là, et le processus attend.
  const held = bytes()
  assert.ok(held < 200_000, `${held} octets envoyés sans acquittement`)
  assert.equal(sent.some((message) => message.t === 'process.exit'), false)
  let acked = 0
  await until(() => {
    const total = bytes()
    if (total > acked) processes.receive({ t: 'process.ack', id: 'p', bytes: total - acked })
    acked = total
    return sent.some((message) => message.t === 'process.exit')
  }, 'exit once acknowledged', 10_000)
  assert.equal(bytes(), 200_004)
  assert.equal(sent.at(-1)?.t, 'process.exit')
})

test("avec la contre-pression, un lecteur lent fait attendre le processus, et un écrivain attend qu'il lise (#749)", async (t) => {
  const { environment, dir } = await harness(t)
  const marker = join(dir, 'fini')
  const producer = environment.spawn({ command: '/bin/sh', args: ['-c', `head -c 4000000 /dev/zero; touch ${marker}`] })
  producer.stdin.end()
  await new Promise((resolve) => setTimeout(resolve, 500))
  // Personne ne lit : la fenêtre de l'hôte et le tube l'arrêtent bien avant la fin.
  assert.equal(existsSync(marker), false)
  let received = 0
  producer.stdout.on('data', (data: Buffer) => (received += data.length))
  assert.deepEqual(await producer.exit, { code: 0, signal: null })
  await until(() => received === 4_000_000, 'all of the output')
  assert.ok(existsSync(marker))

  const consumer = environment.spawn({ command: '/bin/sh', args: ['-c', 'sleep 0.6; wc -c'] })
  let counted = ''
  consumer.stdout.on('data', (data: Buffer) => (counted += data.toString()))
  const started = Date.now()
  const written = new Promise<number>((resolve) => consumer.stdin.write(Buffer.alloc(3_000_000), () => resolve(Date.now() - started)))
  consumer.stdin.end()
  // Au-delà de la fenêtre, l'écriture attend que le processus prenne son entrée.
  assert.ok((await written) >= 400, 'the write waits for the reader')
  await consumer.exit
  assert.equal(counted.trim(), '3000000')
})

test("un hôte qui n'annonce pas la contre-pression n'en reçoit aucun acquittement, et l'écriture n'attend pas (#749)", async (t) => {
  const { environment } = await harness(t, { withoutFeatures: true })
  const child = environment.spawn({ command: '/bin/sh', args: ['-c', 'sleep 0.6; wc -c'] })
  let counted = ''
  child.stdout.on('data', (data: Buffer) => (counted += data.toString()))
  const started = Date.now()
  const written = new Promise<number>((resolve) => child.stdin.write(Buffer.alloc(3_000_000), () => resolve(Date.now() - started)))
  child.stdin.end()
  assert.ok((await written) < 400, 'nothing to wait for')
  assert.deepEqual(await child.exit, { code: 0, signal: null })
  assert.equal(counted.trim(), '3000000')
})

test("face à un serveur qui ne l'annonce pas, l'hôte n'envoie aucun acquittement et lit toute la sortie (#749)", async () => {
  const sent: { t: string }[] = []
  const processes = new HostProcesses({ send: (message) => (sent.push(message), true), windowBytes: 1_000 })
  processes.online(false)
  processes.receive({ t: 'process.spawn', id: 'p', command: '/bin/sh', args: ['-c', 'cat; head -c 200000 /dev/zero'] })
  processes.receive({ t: 'process.stdin', id: 'p', data: Buffer.from('x').toString('base64') })
  processes.receive({ t: 'process.end', id: 'p' })
  await until(() => sent.some((message) => message.t === 'process.exit'), 'exit without acknowledgements')
  assert.equal(sent.some((message) => message.t === 'process.ack'), false)
})

test("l'hôte d'un pod n'est jamais lancé par le serveur : il vient avec le boot de `provision`, que son Secret garde (#652)", async (t) => {
  const { environment, hosts, start, launched, db } = await harness(t, { external: true })
  // Sans boot préparé, rien à attendre : le refus est immédiat.
  await assert.rejects(environment.exec({ command: '/bin/echo', args: [], timeoutMs: 5_000 }), /has not been set up/)
  const boot = hosts.provision('pod:test')
  assert.ok(boot.token.startsWith(RUNNER_TOKEN_PREFIX))
  start(boot)
  assert.equal((await environment.exec({ command: '/bin/echo', args: ['pod'], timeoutMs: 5_000 })).stdout, 'pod\n')
  // Un serveur qui retrouve le pod reprend le jeton de son Secret : l'hôte connecté garde sa place.
  hosts.provision('pod:test', boot.token)
  assert.equal((await environment.exec({ command: '/bin/echo', args: ['encore'], timeoutMs: 5_000 })).stdout, 'encore\n')
  assert.equal(launched(), 0)
  assert.equal(db.select().from(runnerHostsTable).all().length, 1)
})

test("retirer l'hôte d'un pod supprimé finit ses processus tout de suite et oublie son jeton (#652)", async (t) => {
  const { environment, hosts, start, db } = await harness(t, { external: true })
  start(hosts.provision('pod:test'))
  const child = environment.spawn({ command: '/bin/sleep', args: ['30'] })
  await until(async () => (await Promise.race([child.exit.then(() => 'done'), new Promise((resolve) => setTimeout(() => resolve('running'), 50))])) === 'running', 'spawned')
  hosts.retire('pod:test')
  const exit = await child.exit
  assert.equal(exit.code, null)
  assert.match(String(exit.error?.message), /stopped answering/)
  assert.equal(db.select().from(runnerHostsTable).all().length, 0)
  await assert.rejects(environment.exec({ command: '/bin/echo', args: [], timeoutMs: 5_000 }), /has not been set up/)
})

test("un SIGINT n'est pas un kill : le processus qui lui survit n'est pas tué au retour de l'hôte", async (t) => {
  const { environment, dir, hosts } = await harness(t)
  const pidFile = join(dir, 'int.pid')
  // Un signal ignoré le reste à travers `exec` : sleep survit à SIGINT.
  const child = environment.spawn({ command: '/bin/sh', args: ['-c', `trap '' INT; echo $$ > ${pidFile}; exec sleep 30`] })
  const pid = await readPid(pidFile)
  let exited = false
  void child.exit.then(() => (exited = true))
  child.kill('SIGINT')
  await new Promise((resolve) => setTimeout(resolve, 100))
  const record = (hosts as unknown as { hosts: Map<string, { link: { socket: { terminate(): void } } | null }> }).hosts.get('pod:test')!
  const first = record.link!
  first.socket.terminate()
  await until(() => record.link !== null && record.link !== first, 'host back')
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(alive(pid), true)
  assert.equal(exited, false)
  child.kill('SIGKILL')
  await child.exit
})

test("une copie dont la sortie s'est perdue échoue, même si le tar distant a fini en 0", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'solera-relayed-copy-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'a.txt')
  await writeFile(file, 'a')
  const relay: HostProcessRelay = {
    spawn: async (_spec, sink) => {
      setImmediate(() => sink.exit({ code: 0, signal: null, error: new Error('Output lost: the runner host was cut from the server.') }))
      return { write: () => undefined, end: () => undefined, resize: () => undefined, kill: () => undefined }
    },
  }
  await assert.rejects(new TestEnvironment(relay).copyIn(file, '/tmp/x/a.txt'), /Output lost/)
})

test("le groupe d'un chef sorti est encore tué quand l'hôte lâche tout : ses démons ne lui survivent pas", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'solera-lingering-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const pidFile = join(dir, 'daemon.pid')
  const sent: { t: string }[] = []
  const processes = new HostProcesses({ send: (message) => (sent.push(message), true), killAfterMs: 200 })
  processes.online()
  processes.receive({ t: 'process.spawn', id: 'p', command: '/bin/sh', args: ['-c', `sleep 30 >/dev/null 2>&1 & echo $! > ${pidFile}`] })
  const daemon = await readPid(pidFile)
  await until(() => sent.some((message) => message.t === 'process.exit'), 'leader exited')
  assert.equal(alive(daemon), true)
  processes.releaseAll()
  await until(() => !alive(daemon), 'lingering group killed')
})
