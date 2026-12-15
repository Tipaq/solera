import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { DEVCONTAINER_ENVIRONMENT, DEVCONTAINER_WORKSPACE_ENVIRONMENT } from '@solera/protocol'
import type { RunningContainer } from '../src/environments/devcontainer/environment.js'
import {
  CONTAINER_BUNDLE_DIR,
  CONTAINER_HOST_DIR,
  ContainerRunnerHosts,
  containerBoot,
  devcontainerIdOf,
  hostCommand,
  HostedDevcontainer,
} from '../src/environments/devcontainer/hosted.js'
import type { HostProcessRelay, HostProcessSpec } from '../src/runner-hosts/registry.js'
import { InsideEnvironment } from '../src/runner-host/inside.js'
import type { RunnerHostBoot } from '../src/runner-hosts/launcher.js'

/**
 * L'hôte de runner dans un dev container Docker (#653) : son lancement par `docker exec`,
 * le boot par stdin, la commande des processus telle qu'elle part à l'hôte, et ce que
 * l'hôte du conteneur passe à ses CLI.
 */

function container(overrides: Partial<RunningContainer> = {}): RunningContainer {
  return {
    id: 'c0ffee',
    user: 'node',
    loginShell: '/bin/zsh',
    workspace: '/projets/app',
    remoteWorkspaceFolder: '/workspaces/app',
    solerasMounts: true,
    env: { PATH: '/home/node/.nvm/bin:/usr/bin', HOME: '/home/node' },
    agents: new Map([['claude', '/opt/solera/agents/claude/2.1.0-linux-x64/package/claude']]),
    hostAddress: 'host.docker.internal',
    ...overrides,
  }
}

const BOOT: RunnerHostBoot = {
  url: 'ws://ignored',
  token: 'solera_runner_secret',
  spoolDir: '/data/runner-hosts/spool',
  orphanMs: 1_000,
  processGraceMs: 30_000,
}

/** Un `spawn` qui retient sa ligne de commande et ce qu'on écrit sur son stdin. */
function fakeSpawn() {
  const calls: { command: string; args: string[]; options: unknown; stdin: Promise<string> }[] = []
  const impl = ((command: string, args: string[], options: unknown) => {
    const child = new EventEmitter() as EventEmitter & { stdin: PassThrough; unref(): void }
    child.stdin = new PassThrough()
    child.unref = () => undefined
    const chunks: Buffer[] = []
    child.stdin.on('data', (chunk: Buffer) => chunks.push(chunk))
    const stdin = new Promise<string>((resolve) => child.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8'))))
    calls.push({ command, args, options, stdin })
    return child
  }) as unknown as typeof spawn
  return { impl, calls }
}

function hosts(overrides: Partial<ConstructorParameters<typeof ContainerRunnerHosts>[0]> = {}) {
  const ensured: unknown[] = []
  const logs: string[] = []
  const spawned = fakeSpawn()
  const runnerHosts = new ContainerRunnerHosts({
    docker: () => '/usr/bin/docker',
    bundle: {
      root: '/data/container-agents',
      ensure: async (target) => {
        ensured.push(target)
        return { node: '/opt/solera/agents/node/v22-linux-x64/bin/node', entry: '/opt/solera/agents/runner-host/1.0-abc/main.js' }
      },
    },
    agentUrl: () => 'http://127.0.0.1:5417',
    spawn: spawned.impl,
    log: (line) => logs.push(line),
    ...overrides,
  })
  return { runnerHosts, ensured, logs, spawned }
}

async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 2_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timeout: ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

test('l’hôte est lancé par docker exec -i, sous l’utilisateur du conteneur, son boot et son jeton par stdin', async () => {
  const h = hosts()
  const key = await h.runnerHosts.register(container(), { arch: 'x64', musl: false }, DEVCONTAINER_ENVIRONMENT)
  assert.equal(key, 'container:c0ffee')
  assert.deepEqual(h.ensured, [{ arch: 'x64', musl: false }], 'Node et bundle prêts avant tout lancement')
  assert.equal(h.runnerHosts.launch(key, BOOT), undefined, 'pas de pid sur cette machine')
  await until(() => h.spawned.calls.length === 1, 'docker exec')
  const call = h.spawned.calls[0]!
  assert.equal(call.command, '/usr/bin/docker')
  assert.deepEqual(call.args.slice(0, 4), ['exec', '-i', '-u', 'node'])
  assert.ok(call.args.includes('PATH=/home/node/.nvm/bin:/usr/bin'), 'l’environnement de connexion du conteneur')
  const at = call.args.indexOf('c0ffee')
  assert.deepEqual(call.args.slice(at + 1), hostCommand('/opt/solera/agents/node/v22-linux-x64/bin/node', '/opt/solera/agents/runner-host/1.0-abc/main.js'))
  // Le jeton ne passe ni par l'argv ni par l'environnement du client.
  assert.ok(!call.args.join(' ').includes('solera_runner_secret'))
  assert.equal((call.options as { env?: unknown }).env, undefined)
  assert.equal((call.options as { detached?: boolean }).detached, true)
  const boot = JSON.parse(await call.stdin) as RunnerHostBoot
  assert.deepEqual(boot, containerBoot(BOOT, DEVCONTAINER_ENVIRONMENT))
  assert.equal(boot.token, 'solera_runner_secret')
  assert.equal(boot.bundledPty, true)
  assert.equal(boot.spoolDir, `${CONTAINER_HOST_DIR}/spool`, 'le spool dans le conteneur, pas le dossier du serveur')
  assert.deepEqual(boot.environment, DEVCONTAINER_ENVIRONMENT)
})

test('un conteneur redémarré sous le même id est réenregistré, avec son nouvel environnement', async () => {
  const h = hosts()
  const before = container()
  await h.runnerHosts.register(before, { arch: 'x64', musl: false }, DEVCONTAINER_ENVIRONMENT)
  assert.equal(h.runnerHosts.holds(before), true)
  const after = container({ env: { PATH: '/nouveau/bin' } })
  assert.equal(h.runnerHosts.holds(after), false, 'relu depuis Services : à enregistrer de nouveau')
  const key = await h.runnerHosts.register(after, { arch: 'x64', musl: false }, DEVCONTAINER_ENVIRONMENT)
  h.runnerHosts.launch(key, BOOT)
  await until(() => h.spawned.calls.length === 1, 'docker exec')
  assert.ok(h.spawned.calls[0]!.args.includes('PATH=/nouveau/bin'))
  assert.ok(!h.spawned.calls[0]!.args.includes('PATH=/home/node/.nvm/bin:/usr/bin'))
})

test('le conteneur d’une session confinée annonce son environnement à son hôte', async () => {
  const h = hosts()
  const key = await h.runnerHosts.register(container({ id: 'eph' }), { arch: 'arm64', musl: true }, DEVCONTAINER_WORKSPACE_ENVIRONMENT)
  h.runnerHosts.launch(key, BOOT)
  await until(() => h.spawned.calls.length === 1, 'docker exec')
  assert.deepEqual((JSON.parse(await h.spawned.calls[0]!.stdin) as RunnerHostBoot).environment, DEVCONTAINER_WORKSPACE_ENVIRONMENT)
})

test('un conteneur inconnu ou sans bundle ne lance rien', async () => {
  const h = hosts()
  assert.equal(h.runnerHosts.launch('container:inconnu', BOOT), undefined)
  assert.equal(h.spawned.calls.length, 0)
  assert.match(h.logs[0] ?? '', /inconnu/)
  const missing = hosts({ bundle: { root: '/data/container-agents', ensure: async () => Promise.reject(new Error('The runner host bundle is not built')) } })
  await assert.rejects(missing.runnerHosts.register(container(), { arch: 'x64', musl: false }, DEVCONTAINER_ENVIRONMENT), /not built/)
  assert.equal(missing.runnerHosts.has('container:c0ffee'), false, 'pas d’hôte : le conteneur refusera de démarrer')
})

test('un conteneur démarré hors de Solera reçoit Node et le bundle par docker cp, une fois', async () => {
  const seen: string[][] = []
  let present = false
  const execImpl = ((_docker: string, args: string[], _options: unknown, callback: (err: Error | null) => void) => {
    seen.push(args)
    callback(args.includes('[ -x "$0" ] && [ -f "$1" ]') && !present ? new Error('exit 1') : null)
  }) as unknown as typeof execFile
  const h = hosts({ execFile: execImpl })
  const key = await h.runnerHosts.register(container({ solerasMounts: false }), { arch: 'x64', musl: false }, DEVCONTAINER_ENVIRONMENT)
  const node = `${CONTAINER_BUNDLE_DIR}/node/v22-linux-x64/bin/node`
  const entry = `${CONTAINER_BUNDLE_DIR}/runner-host/1.0-abc/main.js`
  const copies = seen.filter((args) => args[0] === 'cp')
  assert.deepEqual(copies, [
    ['cp', '/data/container-agents/node/v22-linux-x64/.', `c0ffee:${CONTAINER_BUNDLE_DIR}/node/v22-linux-x64`],
    ['cp', '/data/container-agents/runner-host/1.0-abc/.', `c0ffee:${CONTAINER_BUNDLE_DIR}/runner-host/1.0-abc`],
  ])
  assert.ok(seen.some((args) => args.includes('chmod -R a+rX "$0"')), 'lisible par l’utilisateur du conteneur')
  h.runnerHosts.launch(key, BOOT)
  await until(() => h.spawned.calls.length === 1, 'docker exec')
  const call = h.spawned.calls[0]!
  assert.deepEqual(call.args.slice(call.args.indexOf('c0ffee') + 1), hostCommand(node, entry), 'lancé de la copie')

  // Déjà là, d'un serveur précédent : rien n'est recopié.
  present = true
  seen.length = 0
  await hosts({ execFile: execImpl }).runnerHosts.register(container({ solerasMounts: false }), { arch: 'x64', musl: false }, DEVCONTAINER_ENVIRONMENT)
  assert.equal(seen.filter((args) => args[0] === 'cp').length, 0)
})

test('l’adresse de connexion est celle du MCP vue du conteneur', async () => {
  const h = hosts()
  const key = await h.runnerHosts.register(container(), { arch: 'x64', musl: false }, DEVCONTAINER_ENVIRONMENT)
  assert.equal(h.runnerHosts.connectUrl(key), 'ws://host.docker.internal:5417/api/v1/runners/connect')
  const onHostNetwork = hosts()
  const other = await onHostNetwork.runnerHosts.register(container({ id: 'net', hostAddress: '127.0.0.1' }), { arch: 'x64', musl: false }, DEVCONTAINER_ENVIRONMENT)
  assert.equal(onHostNetwork.runnerHosts.connectUrl(other), 'ws://127.0.0.1:5417/api/v1/runners/connect')
  const agentUrl = hosts({ agentUrl: () => 'https://solera.lan:9443' })
  const behind = await agentUrl.runnerHosts.register(container(), { arch: 'x64', musl: false }, DEVCONTAINER_ENVIRONMENT)
  assert.equal(agentUrl.runnerHosts.connectUrl(behind), 'wss://solera.lan:9443/api/v1/runners/connect')
})

test('la sonde de vie lit le pid de l’hôte dans le conteneur, en root', async () => {
  const seen: string[][] = []
  let answer: Error | null = null
  const execImpl = ((_docker: string, args: string[], _options: unknown, callback: (err: Error | null) => void) => {
    seen.push(args)
    callback(answer)
  }) as unknown as typeof execFile
  const h = hosts({ execFile: execImpl })
  assert.equal(await h.runnerHosts.alive('container:c0ffee'), true)
  assert.deepEqual(seen[0]?.slice(0, 4), ['exec', '-u', 'root', 'c0ffee'])
  assert.equal(seen[0]?.at(-1), CONTAINER_HOST_DIR)
  answer = new Error('exit 1')
  assert.equal(await h.runnerHosts.alive('container:c0ffee'), false)
  assert.equal(await h.runnerHosts.alive('machine'), false, 'pas une clé de conteneur')
  assert.equal(seen.length, 2)
})

test('la commande de l’hôte : son dossier, son pid, stdin gardé, sa sortie au log', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'solera-container-host-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  // Un « Node » qui recopie son stdin : ce que l'hôte lirait comme boot.
  const fakeNode = join(dir, 'node')
  await writeFile(fakeNode, '#!/bin/sh\necho "entry=$1 pid=$$"\ncat\n', { mode: 0o755 })
  const [shell, flag, script, , ...rest] = hostCommand(fakeNode, '/opt/entry.js')
  const home = join(dir, 'host')
  const child = spawn(shell!, [flag!, script!, home, ...rest], { stdio: ['pipe', 'ignore', 'ignore'] })
  child.stdin.end('{"token":"t"}')
  await new Promise((resolve) => child.once('exit', resolve))
  const log = await readFile(join(home, 'host.log'), 'utf8')
  const pid = (await readFile(join(home, 'pid'), 'utf8')).trim()
  // `exec` : le pid noté est celui de Node, que la sonde de vie retrouve.
  assert.equal(log, `entry=/opt/entry.js pid=${pid}\n{"token":"t"}`)
})

/** Un relais qui retient ce qu'on lui demande de lancer, et rend une fin aussitôt. */
function recordingRelay(): HostProcessRelay & { specs: HostProcessSpec[] } {
  const specs: HostProcessSpec[] = []
  return {
    specs,
    spawn: async (spec, sink) => {
      specs.push(spec)
      setImmediate(() => sink.exit({ code: 0, signal: null }))
      return { write: () => undefined, end: () => undefined, resize: () => undefined, kill: () => undefined }
    },
  }
}

test('un processus du conteneur part à son hôte dans les termes du conteneur', async () => {
  const relay = recordingRelay()
  const environment = new HostedDevcontainer(container(), 'docker', relay, 'container:c0ffee')
  assert.equal(environment.runnerHost, 'container:c0ffee')
  assert.deepEqual(environment.environment, DEVCONTAINER_ENVIRONMENT)

  // Un terminal vide : le shell de connexion du conteneur, dans le dossier du projet.
  const pty = environment.spawnPty({ command: '/bin/bash', args: [], name: 'xterm', cols: 80, rows: 24 })
  await pty.exit
  assert.deepEqual(relay.specs[0], {
    command: '/bin/zsh',
    args: ['-l'],
    cwd: '/workspaces/app',
    env: {},
    pty: { name: 'xterm', cols: 80, rows: 24 },
  })

  // Un CLI apporté par Solera reste lui-même ; seul ce que Solera ajoute traverse.
  const child = environment.spawn({
    command: '/opt/solera/agents/claude/2.1.0-linux-x64/package/claude',
    args: ['--print'],
    cwd: '/projets/app',
    env: { ...process.env, HOME: '/home/serveur', PATH: '/usr/local/bin', SOLERA_TOKEN: 'mcp-1' },
  })
  child.stdin.end()
  await child.exit
  assert.deepEqual(relay.specs[1], {
    command: '/opt/solera/agents/claude/2.1.0-linux-x64/package/claude',
    args: ['--print'],
    cwd: '/projets/app',
    env: { SOLERA_TOKEN: 'mcp-1' },
  })
  assert.equal(environment.resolveBinary('claude'), '/opt/solera/agents/claude/2.1.0-linux-x64/package/claude')
  assert.equal(environment.resolveBinary('codex'), null)
  assert.equal(environment.urlOfHost('http://127.0.0.1:5417/mcp'), 'http://host.docker.internal:5417/mcp')
  assert.equal(devcontainerIdOf(environment), 'c0ffee')
})

test('sans les montages de Solera, les chemins se traduisent vers le dossier monté', () => {
  const environment = new HostedDevcontainer(container({ solerasMounts: false }), 'docker', recordingRelay(), 'container:c0ffee')
  assert.equal(environment.pathInside('/projets/app/src'), '/workspaces/app/src')
  assert.equal(environment.pathOutside('/workspaces/app/src'), '/projets/app/src')
  assert.equal(environment.pathInside('/ailleurs'), '/ailleurs')
})

test('dans le conteneur, les runners lisent l’environnement du conteneur et lancent en local', async () => {
  const environment = new InsideEnvironment(DEVCONTAINER_WORKSPACE_ENVIRONMENT)
  assert.deepEqual(environment.environment, DEVCONTAINER_WORKSPACE_ENVIRONMENT, 'Codex y lit le confinement')
  const result = await environment.exec({
    command: '/bin/sh',
    args: ['-c', 'echo "$SOLERA_ADDED"'],
    env: { ...process.env, SOLERA_ADDED: 'oui' },
    timeoutMs: 5_000,
  })
  assert.equal(result.stdout.trim(), 'oui')
})
