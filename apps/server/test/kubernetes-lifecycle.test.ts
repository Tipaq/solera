import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ContainerRefusal } from '../src/environments/devcontainer/refusal.js'
import {
  creationFingerprint,
  CreationStamps,
  launchesOf,
  lifecycleCommandsOf,
  packageCacheEnv,
  runLifecycleCommand,
  type LifecycleRunner,
} from '../src/environments/kubernetes/lifecycle.js'

test("les commandes de création se lisent dans l'ordre du CLI, postStartCommand à part, et une valeur vide est ignorée", () => {
  const commands = lifecycleCommandsOf({
    postCreateCommand: 'pnpm install',
    onCreateCommand: ['make', 'setup'],
    updateContentCommand: '  ',
    postStartCommand: { db: 'pg_ctl start', web: ['pnpm', 'dev'], broken: 3 },
    initializeCommand: 'echo sur l’hôte',
  })
  assert.deepEqual(commands.creation, [
    { name: 'onCreateCommand', command: ['make', 'setup'] },
    { name: 'postCreateCommand', command: 'pnpm install' },
  ])
  assert.deepEqual(commands.postStart, { db: 'pg_ctl start', web: ['pnpm', 'dev'] })
  assert.deepEqual(lifecycleCommandsOf({ image: 'node:22' }), { creation: [], postStart: null })
})

test('une chaîne passe par /bin/sh -c, un tableau se lance sans shell, un objet lance chacune de ses commandes', () => {
  assert.deepEqual(launchesOf('pnpm install && pnpm build'), [{ label: null, argv: ['/bin/sh', '-c', 'pnpm install && pnpm build'] }])
  assert.deepEqual(launchesOf(['pnpm', 'install']), [{ label: null, argv: ['pnpm', 'install'] }])
  assert.deepEqual(launchesOf({ a: 'x', b: ['y'] }), [
    { label: 'a', argv: ['/bin/sh', '-c', 'x'] },
    { label: 'b', argv: ['y'] },
  ])
})

test("les commandes nommées tournent ensemble ; un échec refuse avec la fin de sa sortie et le dossier", async () => {
  const started: string[] = []
  const run: LifecycleRunner = async (argv, cwd, onLine) => {
    started.push(argv.at(-1)!)
    assert.equal(cwd, '/w/shop')
    onLine(`out of ${argv.at(-1)}`)
    // Les deux sont lancées avant qu'aucune ne finisse.
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(started.length, 2)
    return argv.at(-1) === 'bad' ? 2 : 0
  }
  const lines: string[] = []
  await assert.rejects(
    runLifecycleCommand('postCreateCommand', { ok: 'good', ko: 'bad' }, '/w/shop', run, (line) => lines.push(line)),
    (err: unknown) =>
      err instanceof ContainerRefusal &&
      err.code === 'devcontainer_failed' &&
      /postCreateCommand/.test(err.message) &&
      /\/w\/shop/.test(err.message) &&
      /"ko" exited with 2:\nout of bad/.test(err.message) &&
      !/"ok"/.test(err.message),
  )
  assert.deepEqual(lines.sort(), ['[ko] out of bad', '[ok] out of good'])
  await runLifecycleCommand('onCreateCommand', 'true', '/w/shop', async () => 0, () => undefined)
  // Une commande qui ne se lance pas est un échec, avec sa raison.
  await assert.rejects(
    runLifecycleCommand('onCreateCommand', 'true', '/w', () => Promise.reject(new Error('exec refused')), () => undefined),
    /did not finish:\nexec refused/,
  )
})

test("l'empreinte change avec le devcontainer.json, l'image ou un fichier de verrouillage, et pas avec un autre fichier", () => {
  const cwd = mkdtempSync(join(tmpdir(), 'solera-lifecycle-'))
  try {
    const config = { image: 'node:22', postCreateCommand: 'pnpm install' }
    const base = creationFingerprint(config, 'node@sha256:1', cwd)
    writeFileSync(join(cwd, 'README.md'), 'hello')
    assert.equal(creationFingerprint(config, 'node@sha256:1', cwd), base)
    assert.notEqual(creationFingerprint({ ...config, postCreateCommand: 'npm ci' }, 'node@sha256:1', cwd), base)
    assert.notEqual(creationFingerprint(config, 'node@sha256:2', cwd), base)
    writeFileSync(join(cwd, 'pnpm-lock.yaml'), 'lockfileVersion: 9')
    const locked = creationFingerprint(config, 'node@sha256:1', cwd)
    assert.notEqual(locked, base)
    writeFileSync(join(cwd, 'pnpm-lock.yaml'), 'lockfileVersion: 9\nfoo: 1')
    assert.notEqual(creationFingerprint(config, 'node@sha256:1', cwd), locked)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test("les empreintes passées se gardent par worktree, et un dossier effacé rejoue tout", () => {
  const dir = mkdtempSync(join(tmpdir(), 'solera-stamps-'))
  try {
    const stamps = new CreationStamps(join(dir, 'stamps'))
    assert.equal(stamps.done('/w/a', 'f1'), false)
    stamps.record('/w/a', 'f1')
    assert.equal(stamps.done('/w/a', 'f1'), true)
    assert.equal(stamps.done('/w/a', 'f2'), false)
    assert.equal(stamps.done('/w/b', 'f1'), false)
    rmSync(join(dir, 'stamps'), { recursive: true })
    assert.equal(new CreationStamps(join(dir, 'stamps')).done('/w/a', 'f1'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("les caches de paquets vont au dossier du projet, sans toucher à XDG_CACHE_HOME ni au store de pnpm", () => {
  const env = packageCacheEnv('/data/service-data/p1/.devcontainer-cache/packages')
  assert.equal(env.npm_config_cache, '/data/service-data/p1/.devcontainer-cache/packages/npm')
  assert.ok(Object.values(env).every((value) => value.startsWith('/data/service-data/p1/.devcontainer-cache/packages/')))
  assert.equal(env.XDG_CACHE_HOME, undefined)
  assert.equal(env.npm_config_store_dir, undefined)
})
