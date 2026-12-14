import assert from 'node:assert/strict'
import { existsSync, statSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { RunnerEvent } from '@solera/protocol'
import { FileSpool, openSpool } from '../src/runner-host/spool.js'

/** Le spool sur disque de l'hôte de runner (#639). */

async function directory(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'solera-spool-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

const status = (status: 'idle' | 'running'): RunnerEvent => ({ kind: 'status', status })

test('ce qui n’est pas acquitté se relit dans l’ordre, après la séquence demandée', async (t) => {
  const spool = new FileSpool(join(await directory(t), 'a.spool'))
  t.after(() => spool.close())
  assert.equal(spool.append('c', status('idle')), 1)
  assert.equal(spool.append('c', status('running')), 2)
  assert.equal(spool.append('d', { kind: 'agentSessionId', sessionId: 'é😀' }), 3)
  assert.deepEqual(spool.after(1).map((entry) => entry.seq), [2, 3])
  assert.deepEqual(spool.after(2)[0], { seq: 3, conversationId: 'd', event: { kind: 'agentSessionId', sessionId: 'é😀' } })
  spool.ack(2)
  assert.equal(spool.size, 1)
  assert.deepEqual(spool.after(0).map((entry) => entry.seq), [3])
})

test('tout acquitté, le fichier est vidé', async (t) => {
  const spool = new FileSpool(join(await directory(t), 'a.spool'))
  t.after(() => spool.close())
  spool.append('c', status('idle'))
  spool.append('c', status('running'))
  spool.ack(2)
  assert.equal(statSync(spool.path).size, 0)
  assert.equal(spool.append('c', status('idle')), 3, 'la séquence continue')
  assert.deepEqual(spool.after(0).map((entry) => entry.seq), [3])
})

test('au-delà du seuil, le fichier est réécrit sans ce qui a été acquitté', async (t) => {
  const spool = new FileSpool(join(await directory(t), 'a.spool'), 200)
  t.after(() => spool.close())
  for (let i = 0; i < 10; i++) spool.append('c', status('running'))
  const before = statSync(spool.path).size
  spool.ack(8)
  assert.ok(statSync(spool.path).size < before / 2)
  assert.deepEqual(spool.after(0).map((entry) => entry.seq), [9, 10])
  spool.append('c', status('idle'))
  assert.deepEqual(spool.after(9).map((entry) => [entry.seq, entry.event]), [[10, status('running')], [11, status('idle')]])
})

test('l’ouverture efface les spools des hôtes morts, pas ceux des vivants', async (t) => {
  const dir = await directory(t)
  // Un pid qui ne peut pas exister, et celui du test, bien vivant.
  writeFileSync(join(dir, '999999999.spool'), 'x')
  writeFileSync(join(dir, `${process.ppid}.spool`), 'x')
  const spool = openSpool(dir, process.pid)
  t.after(() => spool.close())
  assert.equal(existsSync(join(dir, '999999999.spool')), false)
  assert.equal(existsSync(join(dir, `${process.ppid}.spool`)), true)
  spool.close()
  assert.equal(existsSync(spool.path), false, 'fermé, le spool disparaît')
})
