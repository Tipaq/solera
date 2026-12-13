import assert from 'node:assert/strict'
import { test } from 'node:test'

const { isLegacyKey } = await import('../../web/src/lib/legacy-storage.js')

test('les clés des pages et réglages disparus partent, les vues vivantes restent', () => {
  for (const key of ['solera.view.travail.p1', 'solera.view.tableau', 'solera.view.portefeuille.tableau.couloirs', 'solera.display.projectDot', 'solera.proto352.sidebar', 'solera.cardDraft:p1'])
    assert.equal(isLegacyKey(key), true, key)
  for (const key of ['solera.view.actions', 'solera.view.actions.p1', 'solera.view.panneau-actions.p1', 'solera.display.skills', 'solera.sidebar.sessions', 'solera.view.inconnue'])
    assert.equal(isLegacyKey(key), false, key)
})
