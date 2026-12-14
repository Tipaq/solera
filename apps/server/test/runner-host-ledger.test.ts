import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ProcessLedger } from '../src/runner-host/ledger.js'
import { HostProcesses } from '../src/runner-host/processes.js'

/**
 * Le registre des groupes de processus d'un hôte (#416) : un hôte mort sans s'arrêter
 * laisse ses processus dans le conteneur ; le suivant les tue à son démarrage, et rien
 * d'autre.
 */

function alive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0)
    return true
  } catch {
    return false
  }
}

const settle = (ms = 100) => new Promise((resolve) => setTimeout(resolve, ms))

test("l'hôte suivant tue les groupes que le précédent a laissés, même ce qui ignore SIGTERM", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'solera-ledger-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  // Le premier hôte lance un processus et meurt sans rien tuer.
  const first = new HostProcesses({ send: () => true, ledger: new ProcessLedger(dir) })
  first.receive({ t: 'process.spawn', id: 'p1', command: '/bin/sh', args: ['-c', 'trap "" TERM HUP; sleep 30 & wait'], env: {} })
  await settle()
  const [name] = readdirSync(dir)
  assert.ok(name, 'son groupe est noté')
  const pgid = Number(name)
  assert.equal(alive(pgid), true)
  // Un groupe d'un autre (VS Code dans le conteneur), jamais noté : intouchable.
  const foreign = spawn('/bin/sh', ['-c', 'sleep 30'], { detached: true, stdio: 'ignore' })
  t.after(() => process.kill(-foreign.pid!, 'SIGKILL'))
  const swept = await new ProcessLedger(dir).sweep(500)
  assert.deepEqual(swept, [pgid])
  await settle()
  assert.equal(alive(pgid), false)
  assert.equal(alive(foreign.pid!), true)
  assert.deepEqual(readdirSync(dir), [], 'le registre est vidé')
})

test("un chef dont le numéro a été repris n'est pas tué ; un groupe fini sort du registre", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'solera-ledger-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const other = spawn('/bin/sh', ['-c', 'sleep 30'], { detached: true, stdio: 'ignore' })
  t.after(() => process.kill(-other.pid!, 'SIGKILL'))
  await settle()
  // Noté avec une autre heure de démarrage : ce n'est pas le processus qu'on avait lancé.
  writeFileSync(join(dir, String(other.pid)), '1')
  assert.deepEqual(await new ProcessLedger(dir).sweep(200), [])
  assert.equal(alive(other.pid!), true)

  // Un processus qui finit avec son groupe ne laisse rien à balayer.
  const ledger = new ProcessLedger(dir)
  const hosted = new HostProcesses({ send: () => true, ledger })
  hosted.receive({ t: 'process.spawn', id: 'p2', command: '/bin/sh', args: ['-c', 'exit 0'], env: {} })
  await settle(500)
  assert.deepEqual(readdirSync(dir), [])
  assert.equal(existsSync(dir), true)
})
