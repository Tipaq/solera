import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { test } from 'node:test'
import { deferredProcess } from '../src/environments/process.js'
import { pipedProcess } from '../src/terminals/terminal-manager.js'

const posix = process.platform !== 'win32'
const later = <T>(value: () => T, ms = 50) => new Promise<T>((resolve) => setTimeout(() => resolve(value()), ms))

test('processus différé : ce qu’on écrit avant le lancement lui arrive', { skip: !posix && 'pas de cat ici' }, async () => {
  const child = deferredProcess(later(() => spawn('cat', [], { stdio: ['pipe', 'pipe', 'pipe'] })))
  child.stdin.write('bonjour')
  child.stdin.end()
  let out = ''
  child.stdout.setEncoding('utf8').on('data', (data: string) => (out += data))
  assert.deepEqual(await child.exit, { code: 0, signal: null })
  assert.equal(out, 'bonjour')
})

test('processus différé : tué avant son lancement, il meurt dès qu’il démarre', { skip: !posix && 'pas de sleep ici' }, async () => {
  const child = deferredProcess(later(() => spawn('sleep', ['30'], { stdio: ['pipe', 'pipe', 'pipe'] })))
  child.kill('SIGKILL')
  assert.deepEqual(await child.exit, { code: null, signal: 'SIGKILL' })
})

test('processus différé : une préparation qui échoue est un processus qui n’a pas démarré', async () => {
  const child = deferredProcess(Promise.reject(new Error('fermé')))
  const exit = await child.exit
  assert.equal(exit.code, null)
  assert.equal(exit.error?.message, 'fermé')
  assert.equal(child.pid, undefined)
})

test('processus différé vu comme un terminal : son pid apparaît quand il démarre', { skip: !posix && 'pas de cat ici' }, async () => {
  const child = deferredProcess(later(() => spawn('cat', [], { stdio: ['pipe', 'pipe', 'pipe'] })))
  const terminal = pipedProcess(child)
  terminal.onData(() => {})
  assert.equal(terminal.pid, undefined)
  await later(() => undefined, 150)
  assert.ok(terminal.pid && terminal.pid > 0, 'le pid du processus lancé, pas celui d’avant')
  await terminal.exit
})
