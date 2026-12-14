import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { parseHandshake } from '../src/server'
import {
  WslUnavailable,
  chooseDistribution,
  decodeWslOutput,
  installServer,
  launchArgs,
  listDistributions,
  migrateWindowsData,
  parseDistributions,
  readWslSettings,
  scriptArgs,
  writeWslSettings,
  type WslResult,
  type WslRunner,
} from '../src/wsl'

const LIST_EN = `  NAME              STATE           VERSION
* Ubuntu-24.04      Running         2
  docker-desktop    Stopped         2
  Debian            Stopped         1
`

const LIST_FR = `  NOM               ÉTAT                    VERSION\r
* Ubuntu            En cours d'exécution    2\r
  Fedora            Arrêté                  2\r
`

/** Un wsl.exe joué d'avance : chaque appel prend la réponse suivante et note ses arguments. */
function scripted(...results: (WslResult | Error)[]): WslRunner & { calls: { args: string[]; input?: string }[] } {
  const calls: { args: string[]; input?: string }[] = []
  const run = (async (args: string[], input?: string) => {
    calls.push({ args, input })
    const next = results.shift()
    if (!next) throw new Error('unexpected wsl.exe call')
    if (next instanceof Error) throw next
    return next
  }) as WslRunner & { calls: typeof calls }
  run.calls = calls
  return run
}

const ok = (stdout: string, stderr = ''): WslResult => ({ code: 0, stdout, stderr })

describe('wsl.exe output', () => {
  it('decodes the UTF-16 that wsl.exe writes without WSL_UTF8', () => {
    assert.equal(decodeWslOutput(Buffer.from('\uFEFF  NAME  STATE\r\n', 'utf16le')), '  NAME  STATE\r\n')
    assert.equal(decodeWslOutput(Buffer.from('* Ubuntu Running 2\n', 'utf8')), '* Ubuntu Running 2\n')
    assert.equal(decodeWslOutput(Buffer.from('Arrêté', 'utf8')), 'Arrêté')
  })

  it('reads the distributions whatever the language of Windows', () => {
    assert.deepEqual(parseDistributions(LIST_EN), [
      { name: 'Ubuntu-24.04', version: 2, isDefault: true },
      { name: 'docker-desktop', version: 2, isDefault: false },
      { name: 'Debian', version: 1, isDefault: false },
    ])
    assert.deepEqual(parseDistributions(LIST_FR), [
      { name: 'Ubuntu', version: 2, isDefault: true },
      { name: 'Fedora', version: 2, isDefault: false },
    ])
  })
})

describe('choosing the distribution', () => {
  const list = parseDistributions(LIST_EN)

  it('takes the default one, or the one chosen in the menu', () => {
    assert.equal(chooseDistribution(list, null).name, 'Ubuntu-24.04')
    assert.equal(chooseDistribution(parseDistributions(LIST_FR), 'Fedora').name, 'Fedora')
  })

  it('falls back to the default one when the chosen one is gone', () => {
    assert.equal(chooseDistribution(list, 'Arch').name, 'Ubuntu-24.04')
  })

  it("never runs the server in Docker Desktop's distribution", () => {
    const docker = parseDistributions(`NAME STATE VERSION\n* docker-desktop Running 2\n  docker-desktop-data Stopped 2\n`)
    assert.throws(() => chooseDistribution(docker, null), (err) => err instanceof WslUnavailable && err.problem.kind === 'missing')
  })

  it('refuses a distribution under WSL 1', () => {
    assert.throws(
      () => chooseDistribution(list, 'Debian'),
      (err) => err instanceof WslUnavailable && err.problem.kind === 'wsl1' && err.problem.distribution === 'Debian',
    )
  })

  it('tells WSL is missing when wsl.exe is absent or has no distribution', async () => {
    const missing = (err: unknown) => err instanceof WslUnavailable && err.problem.kind === 'missing'
    await assert.rejects(listDistributions(scripted(Object.assign(new Error('spawn wsl.exe ENOENT'), { code: 'ENOENT' }))), missing)
    await assert.rejects(listDistributions(scripted({ code: 4294967295, stdout: 'Use wsl --install', stderr: '' })), missing)
    assert.equal((await listDistributions(scripted(ok(LIST_EN)))).length, 3)
  })
})

describe('wsl.exe commands', () => {
  it('passes scripts on standard input, never on the command line', () => {
    assert.deepEqual(scriptArgs('Ubuntu', ['0.30.0']), ['--distribution', 'Ubuntu', '--exec', '/bin/sh', '-s', '--', '0.30.0'])
  })

  it('starts the server through its launcher', () => {
    assert.deepEqual(launchArgs('Ubuntu', '/home/me/.local/share/solera-desktop/launch.sh', '0.30.0', 7600, 'fr_FR.UTF-8'), [
      '--distribution',
      'Ubuntu',
      '--exec',
      '/bin/sh',
      '/home/me/.local/share/solera-desktop/launch.sh',
      '0.30.0',
      '7600',
      'fr_FR.UTF-8',
    ])
  })
})

describe('installing the server', () => {
  const base = {
    distribution: 'Ubuntu',
    version: '0.30.0',
    script: 'install script',
    archives: 'C:\\Temp\\solera-wsl-0.30.0',
    archivesProvided: false,
    join: (dir: string, name: string) => `${dir}\\${name}`,
  }

  it('returns the launcher when the distribution downloads by itself', async () => {
    const run = scripted(ok('ready /home/me/.local/share/solera-desktop/launch.sh\n'))
    const launcher = await installServer({ ...base, run, download: () => assert.fail('nothing to download') })
    assert.equal(launcher, '/home/me/.local/share/solera-desktop/launch.sh')
    assert.deepEqual(run.calls, [{ args: scriptArgs('Ubuntu', ['0.30.0']), input: 'install script' }])
  })

  it('downloads from Windows what the distribution could not, then runs again with it', async () => {
    const node = 'https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt'
    const solera = 'https://github.com/Tipaq/solera/releases/download/v0.30.0/solera-v0.30.0-linux-x64.tar.gz'
    const tarball = 'https://nodejs.org/dist/latest-v22.x/node-v22.99.0-linux-x64.tar.gz'
    const run = scripted(
      { code: 3, stdout: `missing ${node}\nmissing ${solera}\n`, stderr: '' },
      { code: 3, stdout: `missing ${tarball}\n`, stderr: '' },
      ok('ready /home/me/launch.sh\n'),
    )
    const downloads: string[] = []
    const launcher = await installServer({
      ...base,
      run,
      download: async (url, file) => {
        downloads.push(`${url} -> ${file}`)
      },
    })
    assert.equal(launcher, '/home/me/launch.sh')
    assert.deepEqual(downloads, [
      `${node} -> C:\\Temp\\solera-wsl-0.30.0\\SHASUMS256.txt`,
      `${solera} -> C:\\Temp\\solera-wsl-0.30.0\\solera-v0.30.0-linux-x64.tar.gz`,
      `${tarball} -> C:\\Temp\\solera-wsl-0.30.0\\node-v22.99.0-linux-x64.tar.gz`,
    ])
    assert.deepEqual(run.calls[1]!.args, scriptArgs('Ubuntu', ['0.30.0', base.archives]))
  })

  it('gives up when the same file is asked for again', async () => {
    const url = 'https://github.com/Tipaq/solera/releases/download/v0.30.0/solera-v0.30.0-linux-x64.tar.gz'
    const run = scripted({ code: 3, stdout: `missing ${url}\n`, stderr: '' }, { code: 3, stdout: `missing ${url}\n`, stderr: '' })
    await assert.rejects(installServer({ ...base, run, download: async () => {} }), /could not download/)
  })

  it('reports what the script said when it fails', async () => {
    const run = scripted({ code: 2, stdout: '', stderr: 'git is required in the WSL distribution\n' })
    await assert.rejects(installServer({ ...base, run, download: async () => {} }), /git is required/)
  })

  it('uses a folder of archives given for a test build from the first run', async () => {
    const run = scripted(ok('ready /home/me/launch.sh\n'))
    await installServer({ ...base, archivesProvided: true, run, download: async () => {} })
    assert.deepEqual(run.calls[0]!.args, scriptArgs('Ubuntu', ['0.30.0', base.archives]))
  })
})

describe('Windows data of an app from before WSL2', () => {
  it('copies it once', async () => {
    assert.equal(await migrateWindowsData(scripted(ok('migrated\n')), 'Ubuntu', 'migrate', 'C:\\Users\\me\\AppData\\Local\\Solera', '0.30.0'), true)
    assert.equal(await migrateWindowsData(scripted(ok('skipped\n')), 'Ubuntu', 'migrate', 'C:\\Users\\me\\AppData\\Local\\Solera', '0.30.0'), false)
    await assert.rejects(migrateWindowsData(scripted({ code: 1, stdout: '', stderr: 'cp: no space left\n' }), 'Ubuntu', 'm', 'C:\\x', '0.30.0'), /no space/)
  })

  it('remembers the distribution chosen and where the data went', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'solera-wsl-settings-')), 'wsl.json')
    assert.deepEqual(readWslSettings(file), {})
    writeWslSettings(file, { migratedTo: 'Ubuntu' })
    writeWslSettings(file, { distribution: 'Fedora' })
    assert.deepEqual(readWslSettings(file), { migratedTo: 'Ubuntu', distribution: 'Fedora' })
    assert.match(readFileSync(file, 'utf8'), /\n$/)
  })
})

describe('handshake', () => {
  it('finds the line of the server among what the login shell wrote', () => {
    assert.equal(parseHandshake('Welcome to Ubuntu'), null)
    assert.equal(parseHandshake('{"level":30,"msg":"listening"}'), null)
    assert.deepEqual(parseHandshake('{"port":7600,"session":"s","cookie":"solera_session"}'), {
      origin: 'http://127.0.0.1:7600',
      session: 's',
      cookie: 'solera_session',
    })
  })
})
