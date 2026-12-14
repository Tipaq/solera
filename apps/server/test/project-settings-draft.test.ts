import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DEVCONTAINER_ENVIRONMENT,
  MACHINE_ENVIRONMENT,
  type ProjectDto,
  type ProjectEnvironmentsDto,
} from '@solera/protocol'

const { settingsBaseOf, changedFields, settingsPatchOf, draftOf, draftProblem } = await import('../../web/src/lib/project-settings.js')

const project = {
  id: 'p1',
  name: 'Nimbus',
  workspacePath: '/w/nimbus',
  visibility: 'private',
  color: null,
  cap: null,
  turnCheckpoints: true,
} as ProjectDto

const environments: ProjectEnvironmentsDto = {
  default: MACHINE_ENVIRONMENT,
  choices: [MACHINE_ENVIRONMENT, DEVCONTAINER_ENVIRONMENT],
  suggested: null,
  agentSecrets: ['GH_TOKEN'],
  sealedDomains: ['pypi.org'],
  sealedPrepareCommand: null,
  podMemory: null,
}

test('base : les champs du projet, et ceux des requêtes à mesure qu’elles arrivent', () => {
  const alone = settingsBaseOf(project)
  assert.deepEqual(alone, { name: 'Nimbus', workspacePath: '/w/nimbus', visibility: 'private', color: null, cap: '', turnCheckpoints: true })
  const full = settingsBaseOf(project, environments)
  assert.deepEqual(full.environment, MACHINE_ENVIRONMENT)
  assert.equal(full.agentSecrets, 'GH_TOKEN')
})

test('modifications : seules celles qui diffèrent de l’enregistré comptent', () => {
  const base = settingsBaseOf(project, environments)
  assert.deepEqual(changedFields(base, {}), [])
  // Revenir à la valeur enregistrée efface la modification.
  assert.deepEqual(changedFields(base, { name: 'Nimbus', color: null }), [])
  assert.deepEqual(changedFields(base, { name: 'Nimbus 2', color: '#e11d48' }), ['name', 'color'])
  // L'environnement se compare par sa clé, pas par l'identité de l'objet.
  assert.deepEqual(changedFields(base, { environment: { ...MACHINE_ENVIRONMENT } }), [])
  assert.deepEqual(changedFields(base, { environment: DEVCONTAINER_ENVIRONMENT }), ['environment'])
  // Des espaces autour du nom ou du cap ne sont pas une modification : le serveur les retire.
  assert.deepEqual(changedFields(base, { name: ' Nimbus ', cap: '  ' }), [])
})

test('brouillon : l’enregistré, puis les modifications par-dessus', () => {
  const base = settingsBaseOf(project, environments)
  const draft = draftOf(base, { cap: 'Un cap.' })
  assert.equal(draft.cap, 'Un cap.')
  assert.equal(draft.name, 'Nimbus')
})

test('enregistrement : un seul PATCH, avec les seuls champs modifiés', () => {
  const base = settingsBaseOf(project, environments)
  assert.deepEqual(settingsPatchOf(base, {}), {})
  assert.deepEqual(
    settingsPatchOf(base, { name: '  Nimbus 2 ', cap: '  Où va le projet. ', visibility: 'private', turnCheckpoints: false, environment: DEVCONTAINER_ENVIRONMENT }),
    { name: 'Nimbus 2', cap: 'Où va le projet.', turnCheckpoints: false, environment: DEVCONTAINER_ENVIRONMENT },
  )
  // Un cap vidé part en `null` : le serveur le retire.
  assert.deepEqual(settingsPatchOf(settingsBaseOf({ ...project, cap: 'Ancien.' }), { cap: '' }), { cap: null })
})

test('brouillon : ce qui empêche d’enregistrer', () => {
  const base = settingsBaseOf(project)
  assert.equal(draftProblem(draftOf(base, {})), null)
  assert.equal(draftProblem(draftOf(base, { name: '   ' })), 'nameEmpty')
  assert.equal(draftProblem(draftOf(base, { workspacePath: '' })), 'pathEmpty')
  assert.equal(draftProblem(draftOf(base, { cap: 'x'.repeat(281) })), 'capTooLong')
  assert.equal(draftProblem(draftOf(base, { cap: 'x'.repeat(280) })), null)
})

test('secrets (#403) : une liste tapée, comparée et envoyée comme le serveur la garde', () => {
  const base = settingsBaseOf(project, environments)
  assert.equal(base.agentSecrets, 'GH_TOKEN')
  // L'ordre, les virgules et les doublons ne sont pas une modification.
  assert.deepEqual(changedFields(base, { agentSecrets: ' GH_TOKEN, GH_TOKEN ' }), [])
  assert.deepEqual(settingsPatchOf(base, { agentSecrets: 'NPM_TOKEN, GH_TOKEN' }), { agentSecrets: ['GH_TOKEN', 'NPM_TOKEN'] })
  assert.deepEqual(settingsPatchOf(base, { agentSecrets: '' }), { agentSecrets: [] })
  assert.equal(draftProblem(draftOf(base, { agentSecrets: 'GH_TOKEN 1BAD' })), 'secretInvalid')
  assert.equal(draftProblem(draftOf(base, { agentSecrets: 'A B' })), null)
})

test('sealed (#412) : domaines comparés comme le serveur les garde, commande vide retirée', () => {
  const base = settingsBaseOf(project, environments)
  assert.equal(base.sealedDomains, 'pypi.org')
  assert.equal(base.sealedPrepareCommand, '')
  assert.deepEqual(changedFields(base, { sealedDomains: ' PyPI.org, pypi.org ' }), [])
  assert.deepEqual(settingsPatchOf(base, { sealedDomains: 'pypi.org *.example.com' }), { sealedDomains: ['*.example.com', 'pypi.org'] })
  assert.deepEqual(settingsPatchOf(base, { sealedPrepareCommand: ' pnpm install ' }), { sealedPrepareCommand: 'pnpm install' })
  assert.deepEqual(settingsPatchOf(draftOf(base, { sealedPrepareCommand: 'x' }), { sealedPrepareCommand: '  ' }), { sealedPrepareCommand: null })
  assert.equal(draftProblem(draftOf(base, { sealedDomains: '10.0.0.1' })), 'domainInvalid')
  assert.equal(draftProblem(draftOf(base, { sealedDomains: '*' })), 'domainInvalid')
  assert.equal(draftProblem(draftOf(base, { sealedDomains: 'pypi.org' })), null)
})
