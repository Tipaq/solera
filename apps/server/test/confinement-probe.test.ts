import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import type { Backend, Unavailable } from '../src/environments/confined/backend.js'
import { probeBwrap } from '../src/environments/confined/bwrap.js'
import { createNativeConfinement } from '../src/environments/confined/native.js'
import { runProbe } from '../src/environments/confined/probe.js'

const posix = process.platform !== 'win32'

test('sonde : la boucle d’événements tourne pendant l’essai de bwrap', { skip: !posix && 'pas de sh ici' }, async (t) => {
  // Un faux `bwrap` qui prend une demi-seconde avant de refuser.
  const bin = await mkdtemp(join(tmpdir(), 'solera-probe-'))
  t.after(() => rm(bin, { recursive: true, force: true }))
  await writeFile(join(bin, 'bwrap'), '#!/bin/sh\nsleep 0.5\necho "faux bwrap" >&2\nexit 1\n')
  await chmod(join(bin, 'bwrap'), 0o755)
  const path = process.env.PATH
  process.env.PATH = `${bin}${delimiter}${path ?? ''}`
  t.after(() => {
    process.env.PATH = path
  })

  let ticks = 0
  const timer = setInterval(() => ticks++, 20)
  t.after(() => clearInterval(timer))
  const unavailable = await probeBwrap()
  assert.deepEqual(unavailable, { code: 'confinement_failed', detail: 'faux bwrap' })
  assert.ok(ticks >= 10, `la boucle n’a tourné que ${String(ticks)} fois pendant l’essai`)
})

test('sonde : commande absente, délai dépassé', { skip: !posix && 'pas de sh ici' }, async () => {
  const missing = await runProbe('solera-commande-qui-n-existe-pas', [])
  assert.equal(missing.error?.code, 'ENOENT')
  assert.equal(missing.status, null)

  const slow = await runProbe('sh', ['-c', 'sleep 5'], 100)
  assert.equal(slow.error?.code, 'ETIMEDOUT')
  assert.equal(slow.status, null)

  assert.deepEqual(await runProbe('sh', ['-c', 'echo non >&2; exit 3']), { status: 3, stderr: 'non\n', error: undefined })
})

test('confinement natif : un refus est gardé un court moment, un succès pour de bon, un seul essai à la fois', async () => {
  let clock = 0
  let calls = 0
  let answer: Unavailable | null = { code: 'confinement_bwrap_missing', fix: 'bubblewrap' }
  const backend = {} as Backend
  const confinement = createNativeConfinement({
    platform: 'linux',
    backend,
    now: () => clock,
    refusalTtlMs: 1000,
    probe: async () => {
      calls++
      await new Promise((resolve) => setTimeout(resolve, 10))
      return answer
    },
  })

  // Des demandes simultanées partagent le même essai.
  const [first, second] = await Promise.all([confinement(), confinement()])
  assert.equal(calls, 1)
  assert.deepEqual(first, { unavailable: answer })
  assert.deepEqual(second, { unavailable: answer })

  // Le refus tient le temps de son délai, sans nouvel essai.
  clock = 999
  assert.deepEqual(await confinement(), { unavailable: answer })
  assert.equal(calls, 1)

  // Passé ce délai, on réessaie : bwrap a été installé entre-temps.
  answer = null
  clock = 1000
  assert.deepEqual(await confinement(), { backend })
  assert.equal(calls, 2)

  // Le succès ne se relance plus.
  clock = 1_000_000
  assert.deepEqual(await confinement(), { backend })
  assert.equal(calls, 2)
})

test('sonde : le délai tient même si un petit-enfant garde stderr ouvert', { skip: !posix && 'pas de sh ici' }, async () => {
  // `sleep` hérite du stderr de `sh` et survit à sa mort : `close` ne viendrait qu'à sa fin.
  const started = Date.now()
  const slow = await runProbe('sh', ['-c', 'sleep 5 & wait'], 100)
  assert.equal(slow.error?.code, 'ETIMEDOUT')
  assert.equal(slow.status, null)
  assert.ok(Date.now() - started < 2000, `la sonde a mis ${String(Date.now() - started)} ms à rendre la main`)
})

test('confinement natif : une sonde qui rejette rend un refus, gardé comme les autres', async () => {
  let clock = 0
  let calls = 0
  const confinement = createNativeConfinement({
    platform: 'linux',
    backend: {} as Backend,
    now: () => clock,
    refusalTtlMs: 1000,
    probe: async () => {
      calls++
      throw new Error('spawn EACCES')
    },
  })
  const refusal = { unavailable: { code: 'confinement_failed', detail: 'spawn EACCES' } }
  assert.deepEqual(await confinement(), refusal)
  clock = 999
  assert.deepEqual(await confinement(), refusal)
  assert.equal(calls, 1)
  clock = 1000
  await confinement()
  assert.equal(calls, 2)
})

test('confinement natif : une plateforme sans confinement ne lance aucun essai', async () => {
  let calls = 0
  const confinement = createNativeConfinement({ platform: 'win32', probe: async () => (calls++, null) })
  assert.deepEqual(await confinement(), { unavailable: { code: 'confinement_platform' } })
  assert.equal(calls, 0)
})
