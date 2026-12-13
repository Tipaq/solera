import assert from 'node:assert/strict'
import { test } from 'node:test'
const { actionsTabBadge } = await import('../../web/src/lib/actions-tab.js')

test('le compte de l’onglet Actions : ambre « à relire » d’abord, sinon vert « en marche », rien à zéro (ACT-2)', () => {
  assert.deepEqual(actionsTabBadge({ running: 3, toReview: 2 }), { count: 2, tone: 'caution', countTitle: 'actionsTab.status.review' })
  assert.deepEqual(actionsTabBadge({ running: 3, toReview: 0 }), { count: 3, tone: 'running', countTitle: 'actionsTab.status.running' })
  assert.equal(actionsTabBadge({ running: 0, toReview: 0 }), null)
})
