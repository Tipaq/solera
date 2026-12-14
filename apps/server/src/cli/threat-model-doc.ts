import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { renderThreatModel } from '../environments/threat-model.js'

/** Réécrit les tableaux générés de `docs/modele-de-menace.md` depuis le manifeste des moteurs. */
const page = fileURLToPath(new URL('../../../../docs/modele-de-menace.md', import.meta.url))
const before = readFileSync(page, 'utf8')
const after = renderThreatModel(before)
if (after === before) {
  console.log('docs/modele-de-menace.md is up to date')
} else {
  writeFileSync(page, after)
  console.log('docs/modele-de-menace.md rewritten')
}
