import assert from 'node:assert/strict'
import test from 'node:test'
import { externalConnections, IdleStops, idleMinutesOf } from '../src/environments/kubernetes/idle.js'

test("le délai d'inactivité se lit du chart : 30 min par défaut, 0 l'éteint (#741)", () => {
  assert.equal(idleMinutesOf(undefined), 30)
  assert.equal(idleMinutesOf(''), 30)
  assert.equal(idleMinutesOf('0'), 0)
  assert.equal(idleMinutesOf('90'), 90)
  assert.equal(idleMinutesOf('soon'), 30)
  assert.equal(idleMinutesOf('-5'), 30)
})

test("un pod s'arrête au bout du délai sans usage, chaque usage le repousse (#741)", () => {
  let now = 1_000
  const idle = new IdleStops(10_000, () => now)
  // Vu pour la première fois : un délai entier, même sans usage.
  assert.equal(idle.observe('p1', false), false)
  assert.equal(idle.stopsAt('p1'), 11_000)
  now = 8_000
  assert.equal(idle.observe('p1', true), false)
  assert.equal(idle.stopsAt('p1'), 18_000)
  now = 17_999
  assert.equal(idle.observe('p1', false), false)
  // Un usage daté (l'aperçu) ne recule jamais l'échéance.
  idle.touch('p1', 2_000)
  assert.equal(idle.stopsAt('p1'), 18_000)
  now = 18_000
  assert.equal(idle.observe('p1', false), true)
  idle.markStopped('p1')
  assert.deepEqual([idle.stopsAt('p1'), idle.stoppedAt('p1')], [null, 18_000])
  // La session suivante le recrée : il n'est plus « arrêté faute d'usage ».
  idle.touch('p1')
  assert.equal(idle.stoppedAt('p1'), null)
  // Un pod parti hors de Solera n'a plus d'échéance.
  idle.keepOnly(new Set())
  assert.equal(idle.stopsAt('p1'), null)
})

test("sans délai, rien ne s'arrête et rien ne s'annonce (#741)", () => {
  const idle = new IdleStops(0, () => 0)
  assert.equal(idle.observe('p1', false), false)
  assert.equal(idle.stopsAt('p1'), null)
})

/** Une ligne de `/proc/net/tcp` : adresses en hexadécimal, état sur deux chiffres. */
const line = (local: string, remote: string, state: string) => `   0: ${local} ${remote} ${state} 00000000:00000000 00:00000000 00000000  1000        0 1`

test("l'aperçu sert quelqu'un quand une connexion du dehors est établie sur un port publié (#741)", () => {
  const procNet = [
    '  sl  local_address rem_address   st',
    // Le serveur de dev (5173) écoute ; un navigateur du tailnet (10.42.0.7) y est branché.
    line('00000000:1435', '00000000:0000', '0A'),
    line('0A2A0005:1435', '07002A0A:C350', '01'),
    // Le serveur de dev parle à sa base (5432) par la boucle locale : pas un usage.
    line('0100007F:1538', '0100007F:D431', '01'),
    // Une connexion qui se ferme ne compte plus.
    line('0A2A0005:1435', '08002A0A:C351', '06'),
  ].join('\n')
  assert.equal(externalConnections(procNet, [5173, 5432]), 1)
  assert.equal(externalConnections(procNet, [5432]), 0)
  assert.equal(externalConnections(procNet, []), 0)
  const v6 = line('00000000000000000000000000000000:1435', '0000000000000000FFFF00000100007F:C350', '01')
  assert.equal(externalConnections(v6, [5173]), 0, '::ffff:127.0.0.1 est la boucle locale')
})
