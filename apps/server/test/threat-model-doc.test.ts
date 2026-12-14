import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { ENGINES } from '../src/environments/engines.js'
import { engineGuaranteesTable, renderThreatModel } from '../src/environments/threat-model.js'

const PAGE = fileURLToPath(new URL('../../../docs/modele-de-menace.md', import.meta.url))

test('docs/modele-de-menace.md : ses tableaux suivent le manifeste des moteurs et le résolveur', () => {
  const page = readFileSync(PAGE, 'utf8')
  assert.equal(renderThreatModel(page), page, 'la page a divergé du code : pnpm --filter @solera/server docs:threat-model')
})

test('engineGuaranteesTable : un moteur dont les garanties changent change le tableau', () => {
  const weakened = ENGINES.map((engine) => (engine.id === 'bwrap' ? { ...engine, guarantees: { ...engine.guarantees, credentials: 'user' as const } } : engine))
  assert.notEqual(engineGuaranteesTable(weakened), engineGuaranteesTable())
})

test('renderThreatModel : un marqueur manquant est une erreur, pas une page laissée telle quelle', () => {
  assert.throws(() => renderThreatModel('# Modèle de menace\n'), /markers/)
})
