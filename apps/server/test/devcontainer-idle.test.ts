import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { Paths } from '../src/config.js'
import { Devcontainers, type ContainerAccounts } from '../src/environments/devcontainer/containers.js'
import { runningProjectContainers } from '../src/environments/devcontainer/running.js'

const NO_ACCOUNTS: ContainerAccounts = { usersOf: () => [], accountHomesOf: () => [] }

const PROJECTS = [
  { id: 'p1', workspacePath: '/w/p1' },
  { id: 'p2', workspacePath: '/w/p2' },
  { id: 'p3', workspacePath: '/w/p3' },
]

/** Des lignes de `docker ps --format RUNNING_FORMAT`. */
const PS = [
  'aaa\t/w/p1\tp1_devcontainer\t',
  'bbb\t\tp1_devcontainer\t',
  'eee\t/w/p1\tcopie\tc1',
  'fff\t\tcopie\t',
  'ccc\t/w/p2\t\t',
  'ddd\t/w/p3\t\t',
  'zzz\t/w/ailleurs\t\t',
].join('\n')

test('les dev containers qui tournent se reconnaissent à leur dossier, avec leurs services docker-compose', () => {
  const running = runningProjectContainers(PS, PROJECTS, () => null)
  assert.deepEqual(running, [
    // Le conteneur d'une session confinée et la copie de ses services n'en sont pas.
    { projectId: 'p1', id: 'aaa', ids: ['aaa', 'bbb'] },
    { projectId: 'p2', id: 'ccc', ids: ['ccc'] },
    { projectId: 'p3', id: 'ddd', ids: ['ddd'] },
  ])
  // Celui que Solera a démarré passe devant, d'après son id long.
  const twice = 'aaa\t/w/p1\t\t\nabc\t/w/p1\t\t'
  assert.equal(runningProjectContainers(twice, PROJECTS, (id) => (id === 'p1' ? 'abc0123456789' : null))[0]?.id, 'abc')
})

/** Un `docker` sur le PATH : `ps` rend PS, `top` montre VS Code dans `ddd`, `stop` se note. */
async function fakeDocker(t: TestContext): Promise<{ dir: string; calls: () => Promise<string> }> {
  const dir = await mkdtemp(join(tmpdir(), 'solera-idle-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const log = join(dir, 'calls')
  await writeFile(join(dir, 'ps'), PS)
  await writeFile(log, '')
  await writeFile(
    join(dir, 'docker'),
    `#!/bin/sh
echo "$@" >> "${log}"
case "$1" in
  ps) cat "${join(dir, 'ps')}" ;;
  top) [ "$2" = ddd ] && echo /home/node/.vscode-server/bin/node || echo "sleep infinity" ;;
esac
exit 0
`,
  )
  await chmod(join(dir, 'docker'), 0o755)
  const previous = process.env.PATH
  process.env.PATH = `${dir}:${previous}`
  t.after(() => {
    process.env.PATH = previous
  })
  return { dir, calls: () => readFile(log, 'utf8') }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test("un dev container sans session, terminal ni VS Code s'arrête au bout de son délai, ses services avec (#744)", async (t) => {
  const fake = await fakeDocker(t)
  // 30 ms.
  const devcontainers = new Devcontainers({ agents: join(fake.dir, 'agents') } as Paths, NO_ACCOUNTS, undefined, 0.0005)
  const inUse = (containerId: string) => containerId === 'ccc'

  // Vu pour la première fois : un délai entier.
  assert.deepEqual(await devcontainers.sweepIdle(inUse, () => PROJECTS), [])
  assert.ok(devcontainers.idleStatus('p1').stopsAt)
  await sleep(50)
  assert.deepEqual(await devcontainers.sweepIdle(inUse, () => PROJECTS), ['p1'])
  const calls = (await fake.calls()).split('\n')
  assert.ok(calls.includes('stop aaa bbb'))
  // La session de p2 et le VS Code de p3 les gardent.
  assert.equal(calls.some((call) => call.startsWith('stop ') && /ccc|ddd/.test(call)), false)

  const status = devcontainers.idleStatus('p1')
  assert.equal(status.stopsAt, null)
  assert.ok(status.stoppedAt)
  // Arrêté ou redémarré depuis Services : plus rien à en dire.
  devcontainers.forget('p1')
  assert.equal(devcontainers.idleStatus('p1').stoppedAt, null)
})

test('sans délai réglé, rien ne se relève', async (t) => {
  const fake = await fakeDocker(t)
  const devcontainers = new Devcontainers({ agents: join(fake.dir, 'agents') } as Paths, NO_ACCOUNTS)
  assert.deepEqual(await devcontainers.sweepIdle(() => false, () => PROJECTS), [])
  assert.equal(await fake.calls(), '')
  assert.deepEqual(devcontainers.idleStatus('p1'), { stopsAt: null, stoppedAt: null })
})
