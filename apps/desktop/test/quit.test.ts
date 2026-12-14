import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { readPreferences, writePreferences } from '../src/preferences'
import { quitChoices } from '../src/quit-prompt'

describe('quitChoices', () => {
  it('ne demande rien quand aucun agent ne travaille', () => {
    assert.equal(quitChoices({ working: 0, survivors: 0 }), null)
  })

  it('offre de laisser finir quand un hôte de runner porte des sessions au travail', () => {
    assert.deepEqual(quitChoices({ working: 2, survivors: 1 }), ['stop', 'letFinish', 'cancel'])
  })

  it("n'offre pas de laisser finir des sessions qui s'arrêteront avec le serveur", () => {
    assert.deepEqual(quitChoices({ working: 2, survivors: 0 }), ['stop', 'cancel'])
  })
})

describe('preferences', () => {
  it('rester dans la barre système par défaut, avis pas encore montré', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'solera-prefs-')), 'preferences.json')
    assert.deepEqual(readPreferences(file), { quitOnWindowClose: false, trayNoticeShown: false })
  })

  it('garde chaque réglage écrit, et ignore un fichier abîmé', () => {
    const dir = mkdtempSync(join(tmpdir(), 'solera-prefs-'))
    const file = join(dir, 'preferences.json')
    writePreferences(file, { trayNoticeShown: true })
    writePreferences(file, { quitOnWindowClose: true })
    assert.deepEqual(readPreferences(file), { quitOnWindowClose: true, trayNoticeShown: true })

    writeFileSync(file, '{ pas du json')
    assert.deepEqual(readPreferences(file), { quitOnWindowClose: false, trayNoticeShown: false })
  })
})
