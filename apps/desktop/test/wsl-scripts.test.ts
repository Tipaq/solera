import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

/**
 * Les scripts que l'app Windows lance dans sa distribution WSL, joués ici sous Linux :
 * seul wsl.exe manque, et il ne fait que leur passer l'entrée standard et les arguments.
 * Les archives viennent du dossier que l'app remplit quand la distribution n'a pas de
 * réseau ; le réseau, lui, est coupé par un `curl` qui échoue toujours.
 */

const scripts = join(import.meta.dirname, '..', 'wsl')
const ARCH = process.arch === 'arm64' ? 'arm64' : 'x64'
const VERSION = '0.30.0'
const NODE_TARBALL = `node-v22.99.0-linux-${ARCH}.tar.gz`
const SOLERA_TARBALL = `solera-v${VERSION}-linux-${ARCH}.tar.gz`

function scratch(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `solera-${prefix}-`))
}

function tar(source: string, folder: string, archive: string): void {
  const result = spawnSync('tar', ['-czf', archive, '-C', source, folder])
  assert.equal(result.status, 0, result.stderr.toString())
}

/**
 * Un Node factice, qui écrit l'échange sur le descripteur 3 comme le serveur, et son
 * environnement sur la sortie d'erreur ; et une archive de Solera qui le lance.
 */
function archives(): string {
  const dir = scratch('archives')
  const work = scratch('build')
  mkdirSync(join(work, 'node/bin'), { recursive: true })
  const fakeNode = join(work, 'node/bin/node')
  writeFileSync(
    fakeNode,
    '#!/bin/sh\necho "{\\"port\\":$SOLERA_PORT,\\"session\\":\\"s\\",\\"cookie\\":\\"c\\"}" >&3\necho "script=$1" >&2\nenv >&2\necho "server log on stdout"\n',
  )
  chmodSync(fakeNode, 0o755)
  tar(work, 'node', join(dir, NODE_TARBALL))
  const sum = createHash('sha256').update(readFileSync(join(dir, NODE_TARBALL))).digest('hex')
  writeFileSync(join(dir, 'SHASUMS256.txt'), `${sum}  ${NODE_TARBALL}\n${'0'.repeat(64)}  node-v22.99.0-win-x64.zip\n`)

  mkdirSync(join(work, 'solera/server'), { recursive: true })
  mkdirSync(join(work, 'solera/web'), { recursive: true })
  writeFileSync(join(work, 'solera/VERSION'), VERSION)
  writeFileSync(join(work, 'solera/server/main.js'), '')
  tar(work, 'solera', join(dir, SOLERA_TARBALL))
  const soleraSum = createHash('sha256').update(readFileSync(join(dir, SOLERA_TARBALL))).digest('hex')
  writeFileSync(join(dir, 'SHA256SUMS'), `${soleraSum}  ${SOLERA_TARBALL}\n${'0'.repeat(64)}  solera-v${VERSION}-darwin-arm64.tar.gz\n`)
  return dir
}

/** Un PATH sans réseau : `curl` échoue, le reste vient du système. */
function offlinePath(): string {
  const bin = scratch('bin')
  writeFileSync(join(bin, 'curl'), '#!/bin/sh\nexit 6\n')
  chmodSync(join(bin, 'curl'), 0o755)
  return `${bin}:${process.env.PATH}`
}

function runScript(name: string, args: string[], env: Record<string, string>) {
  const result = spawnSync('/bin/sh', ['-s', '--', ...args], {
    input: readFileSync(join(scripts, name), 'utf8'),
    env: { ...process.env, ...env },
    encoding: 'utf8',
  })
  return { code: result.status, stdout: result.stdout, stderr: result.stderr }
}

describe('install.sh', () => {
  it('lists what it could not download, and exits with 3', () => {
    const home = scratch('home')
    const result = runScript('install.sh', [VERSION], { SOLERA_DESKTOP_HOME: home, PATH: offlinePath() })
    assert.equal(result.code, 3, result.stderr)
    assert.deepEqual(result.stdout.trim().split('\n'), [
      'missing https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt',
      `missing https://github.com/Tipaq/solera/releases/download/v${VERSION}/SHA256SUMS`,
      `missing https://github.com/Tipaq/solera/releases/download/v${VERSION}/${SOLERA_TARBALL}`,
    ])
    assert.equal(existsSync(join(home, 'launch.sh')), false)
  })

  it('installs Node and the server from the archives the app brought, and keeps only this version', () => {
    const home = scratch('home')
    mkdirSync(join(home, 'server/0.29.0'), { recursive: true })
    const result = runScript('install.sh', [VERSION, archives()], { SOLERA_DESKTOP_HOME: home, PATH: offlinePath() })
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.stdout.trim(), `ready ${home}/launch.sh`)
    assert.ok(existsSync(join(home, 'node/22/bin/node')))
    assert.equal(readFileSync(join(home, `server/${VERSION}/VERSION`), 'utf8'), VERSION)
    assert.equal(existsSync(join(home, 'server/0.29.0')), false)
    assert.ok(statSync(join(home, 'launch.sh')).mode & 0o100)
  })

  it('refuses a Node archive whose checksum does not match', () => {
    const dir = archives()
    writeFileSync(join(dir, 'SHASUMS256.txt'), `${'1'.repeat(64)}  ${NODE_TARBALL}\n`)
    const result = runScript('install.sh', [VERSION, dir], { SOLERA_DESKTOP_HOME: scratch('home'), PATH: offlinePath() })
    assert.equal(result.code, 2)
    assert.match(result.stderr, /checksum mismatch/)
  })

  it('refuses a Solera archive whose checksum does not match', () => {
    const dir = archives()
    writeFileSync(join(dir, 'SHA256SUMS'), `${'1'.repeat(64)}  ${SOLERA_TARBALL}\n`)
    const home = scratch('home')
    const result = runScript('install.sh', [VERSION, dir], { SOLERA_DESKTOP_HOME: home, PATH: offlinePath() })
    assert.equal(result.code, 2)
    assert.match(result.stderr, /Solera archive checksum mismatch/)
    assert.equal(existsSync(join(home, `server/${VERSION}`)), false)
  })

  it('writes a launcher that runs the server with the desktop profile, its handshake alone on stdout', () => {
    const home = scratch('home')
    assert.equal(runScript('install.sh', [VERSION, archives()], { SOLERA_DESKTOP_HOME: home, PATH: offlinePath() }).code, 0)
    const launch = spawnSync('/bin/sh', [join(home, 'launch.sh'), VERSION, '7600', 'fr_FR.UTF-8'], {
      env: {
        HOME: home,
        SOLERA_DESKTOP_HOME: home,
        SHELL: '/bin/bash',
        PATH: `/usr/local/bin:/usr/bin:/bin:/mnt/c/Windows/system32:/mnt/c/Program Files/nodejs`,
      },
      input: '',
      encoding: 'utf8',
    })
    assert.equal(launch.status, 0, launch.stderr)
    assert.equal(launch.stdout.trim().split('\n').at(-1), '{"port":7600,"session":"s","cookie":"c"}')
    assert.doesNotMatch(launch.stdout, /server log/)
    const env = launch.stderr
    assert.match(env, /^script=server\/main\.js$/m)
    assert.match(env, /^SOLERA_PROFILE=desktop$/m)
    assert.match(env, new RegExp(`^SOLERA_DATA_DIR=${home}/data$`, 'm'))
    assert.match(env, new RegExp(`^SOLERA_WEB_ROOT=${home}/server/${VERSION}/web$`, 'm'))
    assert.match(env, /^SOLERA_PORT=7600$/m)
    assert.match(env, /^SOLERA_HOST=127\.0\.0\.1$/m)
    assert.match(env, /^LANG=fr_FR\.UTF-8$/m)
    assert.doesNotMatch(env, /SOLERA_DESKTOP_(?!HOME=)/)
    const path = env.match(/^PATH=(.*)$/m)?.[1] ?? ''
    assert.doesNotMatch(path, /\/mnt\//)
    assert.ok(path.endsWith(`${home}/node/22/bin`), path)
    assert.ok(existsSync(join(home, 'server.pid')))
  })
})

describe('migrate.sh', () => {
  function windowsApp(): string {
    const source = scratch('windows')
    mkdirSync(join(source, 'data/threads/t1'), { recursive: true })
    mkdirSync(join(source, 'data/worktrees/p/w'), { recursive: true })
    writeFileSync(join(source, 'data/solera.db'), 'db')
    writeFileSync(join(source, 'data/solera.db-wal'), 'wal')
    writeFileSync(join(source, 'data/secret.key'), 'key')
    writeFileSync(join(source, 'data/threads/t1/a.json'), '{}')
    writeFileSync(join(source, 'config.toml'), 'port = 1\n')
    return source
  }

  /**
   * Le serveur qu'install.sh a posé, réduit à un `repoint.js` qui note ce qu'il reçoit dans
   * la copie et sort avec le code demandé.
   */
  function installedServer(exitCode = 0): string {
    const home = scratch('home')
    mkdirSync(join(home, 'node/22/bin'), { recursive: true })
    symlinkSync(process.execPath, join(home, 'node/22/bin/node'))
    mkdirSync(join(home, `server/${VERSION}/server/cli`), { recursive: true })
    writeFileSync(
      join(home, `server/${VERSION}/server/cli/repoint.js`),
      `const { writeFileSync } = require('node:fs')
writeFileSync(process.env.SOLERA_DATA_DIR + '/repoint.json', JSON.stringify({
  args: process.argv.slice(2), profile: process.env.SOLERA_PROFILE, config: process.env.SOLERA_CONFIG,
}))
console.log('report on stdout')
process.exit(${exitCode})
`,
    )
    return home
  }

  it('copies the database, its secrets and conversations, not the worktrees, and leaves the original', () => {
    const source = windowsApp()
    const home = installedServer()
    const result = runScript('migrate.sh', [source, VERSION], { SOLERA_DESKTOP_HOME: home })
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.stdout.trim(), 'migrated')
    assert.equal(readFileSync(join(home, 'data/solera.db-wal'), 'utf8'), 'wal')
    assert.equal(statSync(join(home, 'data/secret.key')).mode & 0o777, 0o600)
    assert.ok(existsSync(join(home, 'data/threads/t1/a.json')))
    assert.ok(existsSync(join(home, 'config.toml')))
    assert.equal(existsSync(join(home, 'data/worktrees')), false)
    assert.ok(existsSync(join(source, 'data/solera.db')))
  })

  it('repoints the copy: the app folder to the copy, each drive to its mount', () => {
    const source = windowsApp()
    const home = installedServer()
    const result = runScript('migrate.sh', [source, VERSION], { SOLERA_DESKTOP_HOME: home })
    assert.equal(result.code, 0, result.stderr)
    const call = JSON.parse(readFileSync(join(home, 'data/repoint.json'), 'utf8')) as { args: string[]; profile: string; config: string }
    assert.equal(call.profile, 'desktop')
    assert.equal(call.config, join(home, 'config.toml'))
    assert.deepEqual(call.args.slice(0, 4), ['--solera-only', '--force', '--map', `${source}=${home}`])
    assert.ok(call.args.includes('C:=/mnt/c'))
    assert.ok(call.args.includes('Z:=/mnt/z'))
    // La sortie standard ne porte que le verdict.
    assert.equal(result.stdout.trim(), 'migrated')
  })

  it('leaves no database when the repointing fails, so the next launch tries again', () => {
    const home = installedServer(2)
    const result = runScript('migrate.sh', [windowsApp(), VERSION], { SOLERA_DESKTOP_HOME: home })
    assert.equal(result.code, 2)
    assert.equal(existsSync(join(home, 'data/solera.db')), false)
    assert.equal(existsSync(join(home, 'data.staging')), false)
  })

  it('takes projects it cannot find as a warning, not a failure', () => {
    const home = installedServer(1)
    const result = runScript('migrate.sh', [windowsApp(), VERSION], { SOLERA_DESKTOP_HOME: home })
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.stdout.trim(), 'migrated')
  })

  it('does nothing when the distribution already has a database', () => {
    const home = installedServer()
    mkdirSync(join(home, 'data'), { recursive: true })
    writeFileSync(join(home, 'data/solera.db'), 'mine')
    const result = runScript('migrate.sh', [windowsApp(), VERSION], { SOLERA_DESKTOP_HOME: home })
    assert.equal(result.stdout.trim(), 'skipped')
    assert.equal(readFileSync(join(home, 'data/solera.db'), 'utf8'), 'mine')
  })

  it('fills a data folder left by a launch without a database', () => {
    const home = installedServer()
    mkdirSync(join(home, 'data/logs'), { recursive: true })
    const result = runScript('migrate.sh', [windowsApp(), VERSION], { SOLERA_DESKTOP_HOME: home })
    assert.equal(result.stdout.trim(), 'migrated')
    assert.equal(readFileSync(join(home, 'data/solera.db'), 'utf8'), 'db')
    assert.ok(existsSync(join(home, 'data/logs')))
  })
})
