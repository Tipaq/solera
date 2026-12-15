import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { RUNNER_NODE_VERSION, RunnerBundle, nodeDistribution } from '../src/environments/devcontainer/runner-bundle.js'
import { ptyTarget } from '../src/runner-host/pty.js'

/**
 * Le cache de ce qu'il faut pour lancer l'hôte de runner dans un conteneur (#637) : Node
 * téléchargé (ici simulé) et vérifié, le bundle copié par version, sous la racine que
 * les conteneurs montent à `/opt/solera/agents`.
 */

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'solera-runner-bundle-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  // Une archive de Node telle que la distribution la publie : un dossier racine, bin/node.
  const archives = new Map<string, Buffer>()
  for (const suffix of ['linux-x64', 'linux-arm64-musl']) {
    const name = `node-${RUNNER_NODE_VERSION}-${suffix}`
    const tree = join(dir, 'archive', name)
    await mkdir(join(tree, 'bin'), { recursive: true })
    await mkdir(join(tree, 'include', 'node'), { recursive: true })
    await mkdir(join(tree, 'lib', 'node_modules', 'npm'), { recursive: true })
    await writeFile(join(tree, 'bin', 'node'), `#!/bin/sh\necho ${suffix}\n`)
    await chmod(join(tree, 'bin', 'node'), 0o755)
    execFileSync('tar', ['-czf', join(dir, `${name}.tar.gz`), '-C', join(dir, 'archive'), name])
    archives.set(`${name}.tar.gz`, await readFile(join(dir, `${name}.tar.gz`)))
  }
  const sums = [...archives].map(([name, data]) => `${createHash('sha256').update(data).digest('hex')}  ${name}`).join('\n')
  const requests: string[] = []
  let corrupt = false
  const fakeFetch = (async (input: string | URL | Request) => {
    const url = String(input)
    requests.push(url)
    if (url.endsWith('/SHASUMS256.txt')) return new Response(sums)
    const data = archives.get(url.split('/').pop() ?? '')
    if (!data) return new Response('missing', { status: 404 })
    return new Response(corrupt ? Buffer.concat([data, Buffer.from('x')]) : data)
  }) as typeof fetch
  // Un bundle construit : son point d'entrée, un morceau, ses cartes de sources.
  const source = join(dir, 'dist', 'runner-host')
  await mkdir(join(source, 'pty', 'linux-x64', 'build', 'Release'), { recursive: true })
  await writeFile(join(source, 'main.js'), 'import "./chunk-A.js"\n')
  await writeFile(join(source, 'chunk-A.js'), 'export {}\n')
  await writeFile(join(source, 'main.js.map'), '{}')
  await writeFile(join(source, 'pty', 'linux-x64', 'build', 'Release', 'pty.node'), 'binary')
  const root = join(dir, 'container-agents')
  return {
    dir,
    root,
    source,
    requests,
    corrupt: () => (corrupt = true),
    bundle: (version = '0.30.0') => new RunnerBundle(root, { source, version, fetch: fakeFetch }),
  }
}

test('Node : glibc depuis nodejs.org, musl depuis unofficial-builds', () => {
  assert.deepEqual(nodeDistribution('v22.24.0', { arch: 'x64', musl: false }), {
    base: 'https://nodejs.org/dist/v22.24.0',
    archive: 'node-v22.24.0-linux-x64.tar.gz',
  })
  assert.deepEqual(nodeDistribution('v22.24.0', { arch: 'arm64', musl: true }), {
    base: 'https://unofficial-builds.nodejs.org/download/release/v22.24.0',
    archive: 'node-v22.24.0-linux-arm64-musl.tar.gz',
  })
})

test('Node et bundle rangés sous la racine montée, vus de /opt/solera/agents, téléchargés une seule fois', async (t) => {
  const f = await fixture(t)
  const bundle = f.bundle()
  // Deux sessions ensemble : un seul téléchargement.
  const [first, second] = await Promise.all([bundle.ensure({ arch: 'x64', musl: false }), bundle.ensure({ arch: 'x64', musl: false })])
  assert.deepEqual(first, second)
  assert.equal(first.node, `/opt/solera/agents/node/${RUNNER_NODE_VERSION}-linux-x64/bin/node`)
  assert.match(first.entry, /^\/opt\/solera\/agents\/runner-host\/0\.30\.0-[0-9a-f]{12}\/main\.js$/)
  assert.equal(f.requests.filter((url) => url.endsWith('.tar.gz')).length, 1)

  const nodeDir = join(f.root, 'node', `${RUNNER_NODE_VERSION}-linux-x64`)
  assert.equal(execFileSync(join(nodeDir, 'bin', 'node')).toString(), 'linux-x64\n')
  // Ni en-têtes ni npm : le Node d'une cible ne sert qu'à l'hôte.
  assert.equal(existsSync(join(nodeDir, 'include')), false)
  assert.equal(existsSync(join(nodeDir, 'lib', 'node_modules')), false)

  const bundleDir = join(f.root, first.entry.replace('/opt/solera/agents/', '').replace('/main.js', ''))
  assert.equal(existsSync(join(bundleDir, 'chunk-A.js')), true)
  assert.equal(existsSync(join(bundleDir, 'pty', 'linux-x64', 'build', 'Release', 'pty.node')), true)
  assert.equal(existsSync(join(bundleDir, 'main.js.map')), false)

  // Déjà là : rien n'est retéléchargé.
  await f.bundle().ensure({ arch: 'x64', musl: false })
  assert.equal(f.requests.filter((url) => url.endsWith('.tar.gz')).length, 1)
  // Aucun dossier de transit ne traîne.
  assert.deepEqual(readdirSync(f.root).filter((name) => name.startsWith('.staging-')), [])
})

test('deux instances sur le même cache : un seul téléchargement, une entrée déjà là est gardée', async (t) => {
  const f = await fixture(t)
  const target = { arch: 'x64' as const, musl: false }
  const [a, b] = await Promise.all([f.bundle().ensureNode(target), f.bundle().ensureNode(target)])
  assert.equal(a, b)
  assert.equal(f.requests.filter((url) => url.endsWith('.tar.gz')).length, 1)
  // Un autre serveur a rangé l'entrée pendant notre préparation : la sienne reste.
  const marker = join(f.root, 'node', `${RUNNER_NODE_VERSION}-linux-x64`, 'marker')
  await writeFile(marker, 'vivant')
  const other = f.bundle() as unknown as { staged(entry: string, fill: (staging: string) => Promise<void>): Promise<void> }
  await other.staged(`node/${RUNNER_NODE_VERSION}-linux-x64`, async (staging) => {
    await writeFile(join(staging, 'autre'), 'x')
  })
  assert.equal(await readFile(marker, 'utf8'), 'vivant')
  assert.deepEqual(readdirSync(f.root).filter((name) => name.startsWith('.staging-')), [])
})

test('musl : le Node d’unofficial-builds, dans son propre dossier', async (t) => {
  const f = await fixture(t)
  const node = await f.bundle().ensureNode({ arch: 'arm64', musl: true })
  assert.equal(node, `/opt/solera/agents/node/${RUNNER_NODE_VERSION}-linux-arm64-musl/bin/node`)
  assert.ok(f.requests.every((url) => url.startsWith('https://unofficial-builds.nodejs.org/')))
})

test('une somme qui ne correspond pas : rien n’est extrait ni gardé', async (t) => {
  const f = await fixture(t)
  f.corrupt()
  await assert.rejects(f.bundle().ensureNode({ arch: 'x64', musl: false }), /somme de contrôle/)
  assert.equal(existsSync(join(f.root, 'node')), false)
  assert.deepEqual(readdirSync(f.root).filter((name) => name.startsWith('.staging-')), [])
})

test('le bundle a une copie par version et par contenu : un hôte vivant garde la sienne', async (t) => {
  const f = await fixture(t)
  const before = await f.bundle().ensureBundle()
  await writeFile(join(f.source, 'main.js'), 'import "./chunk-B.js"\n')
  const rebuilt = await f.bundle().ensureBundle()
  const upgraded = await f.bundle('0.31.0').ensureBundle()
  assert.notEqual(before, rebuilt)
  assert.notEqual(rebuilt, upgraded)
  assert.match(upgraded, /\/runner-host\/0\.31\.0-/)
  assert.equal(existsSync(join(f.root, before.replace('/opt/solera/agents/', ''))), true)
})

test('pty : le dossier de prébuilds de chaque cible, musl compris', () => {
  assert.equal(ptyTarget('linux', 'x64', false), 'linux-x64')
  assert.equal(ptyTarget('linux', 'arm64', true), 'linux-musl-arm64')
})
