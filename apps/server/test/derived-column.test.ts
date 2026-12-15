import assert from 'node:assert/strict'
import test from 'node:test'
import { deriveCardColumn } from '../src/cards/derived-column.js'

test('colonne déduite : la revue dit où est la carte', () => {
  assert.equal(deriveCardColumn({ reviewState: 'merged' }), 'done')
  assert.equal(deriveCardColumn({ reviewState: 'approved' }), 'review')
  for (const state of ['reviewing', 'changes', 'to_merge', 'merging', 'merge_failed'] as const) {
    assert.equal(deriveCardColumn({ reviewState: state }), 'in_progress', state)
  }
})

test('colonne déduite : sans revue, la carte garde sa colonne', () => {
  assert.equal(deriveCardColumn({ reviewState: null }), null)
})
