import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { dataPaths, type Config } from '../src/config.js'
import { hostEnvironment } from '../src/environments/host.js'
import { TerminalManager } from '../src/terminals/terminal-manager.js'

/** Lance `command` dans un terminal de Solera, et rend ce qu'elle a écrit dans `out`. */
async function runInTerminal(t: import('node:test').TestContext, command: string, env?: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'solera-terminals-env-'))
  const config = {
    paths: { ...dataPaths(join(dir, 'data')), worktrees: join(dir, 'worktrees'), agents: join(dir, 'agents') },
    limits: { ptyIdleTimeoutMin: 5 },
  } as unknown as Config
  const terminals = new TerminalManager(config)
  t.after(async () => {
    await terminals.shutdown()
    await rm(dir, { recursive: true, force: true })
  })

  const opened = terminals.open('project', dir, { environment: hostEnvironment, conversationId: null }, {
    command, title: 'Env', actionId: 'action', ...(env ? { env } : {}),
  })
  const deadline = Date.now() + 5000
  while (terminals.list('project').find((terminal) => terminal.id === opened.id)?.alive && Date.now() < deadline) {
    await new Promise((done) => setTimeout(done, 25))
  }
  return readFile(join(dir, 'out'), 'utf8')
}

test('un terminal ou une action ne reçoit pas le NODE_ENV du serveur', async (t) => {
  const previous = process.env.NODE_ENV
  t.after(() => {
    if (previous === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = previous
  })
  process.env.NODE_ENV = 'production'

  assert.equal(await runInTerminal(t, 'printf %s "${NODE_ENV-absent}" > out'), 'absent')
  // Une action qui le fixe elle-même le garde.
  assert.equal(await runInTerminal(t, 'printf %s "${NODE_ENV-absent}" > out', { NODE_ENV: 'test' }), 'test')
})
