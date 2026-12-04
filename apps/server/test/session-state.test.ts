import assert from 'node:assert/strict'
import { test } from 'node:test'

const { liveState } = await import('../../web/src/lib/session-state.js')
const { SIGNAL_FAMILY, threadState } = await import('../../web/src/lib/signals.js')

test('#342 : l’état vivant d’une session, une interruption comptée comme une panne', () => {
  assert.equal(liveState({ status: 'awaiting_input' }), 'awaiting')
  assert.equal(liveState({ status: 'error' }), 'broken')
  assert.equal(liveState({ status: 'interrupted' }), 'broken')
  assert.equal(liveState({ status: 'running' }), 'working')
  assert.equal(liveState({ status: 'idle', busy: true }), 'working')
  assert.equal(liveState({ status: 'idle' }), null)
  // La puce de l'en-tête suit : une interruption est rouge, pas ambre.
  assert.equal(SIGNAL_FAMILY.interrupted, 'broken')
})

test('#342 : la colonne ajoute le non-lu, après ce qui est vivant', () => {
  assert.equal(threadState({ status: 'idle', busy: false, unread: true }), 'unread')
  assert.equal(threadState({ status: 'running', busy: false, unread: true }), 'working')
  assert.equal(threadState({ status: 'idle', busy: false, unread: false }), null)
})
