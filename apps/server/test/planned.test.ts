import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ScheduledTaskDto, ScheduleScope } from '@solera/protocol'
import type { Automation } from '../../web/src/lib/automations.js'
import type { MessageKey, MessageParams } from '../../web/src/lib/i18n/index.js'
import type { PlannedItem, ScopeProject } from '../../web/src/lib/planned.js'

const { editorTargets, fitTarget, defaultTarget, launchWhere, matchesPlannedQuery, scopeOfTarget, targetFromValue, targetOf, targetValue } = await import('../../web/src/lib/planned.js')
const { scheduleTargetOf } = await import('../../web/src/lib/automations.js')
const { fr } = await import('../../web/src/lib/i18n/catalog-fr.js')

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
// Un mercredi à 10 h, heure locale : il reste de la journée, et la semaine déborde.
const NOW = new Date(2027, 0, 13, 10, 0, 0).getTime()

function translator(catalog: Record<string, string>) {
  return (key: MessageKey, params?: MessageParams) =>
    catalog[key]!.replace(/\{(\w+)\}/g, (whole, name: string) => (params && name in params ? String(params[name]) : whole))
}
const t = translator(fr)

const ATLAS: ScopeProject = { id: 'p-atlas', name: 'Atlas API', image: null, color: '#22d3ee' }
const NIMBUS: ScopeProject = { id: 'p-nimbus', name: 'Nimbus', image: null, color: '#a78bfa' }
const PROJECTS = [NIMBUS, ATLAS]

const schedule = (nextRunAt: number | null, enabled = true) =>
  ({ cadence: { kind: 'cron', expression: '0 3 * * *' }, enabled, nextRunAt: enabled ? nextRunAt : null }) as const

/** Une tâche d'agent, dans sa portée. */
const agent = (id: string, scope: ScheduleScope, projectId: string | null, over: Partial<Automation> = {}): Automation => ({
  id: `t-${id}`,
  projectId,
  label: id,
  description: null,
  what: 'agent',
  agent: 'claude',
  prompt: `Prompt de ${id}`,
  onDemand: true,
  schedule: schedule(NOW + 3 * HOUR),
  runs: [],
  live: null,
  review: null,
  failStreak: 0,
  source: { kind: 'task', task: { id, scope, projectId } as ScheduledTaskDto },
  ...over,
})

/** Une commande de projet. */
const command = (id: string, projectId: string, over: Partial<Automation> = {}): Automation => ({
  id: `a-${id}`,
  projectId,
  label: id,
  description: null,
  what: 'command',
  commandKind: 'task',
  command: `./scripts/${id}.sh`,
  onDemand: true,
  schedule: null,
  runs: [],
  live: null,
  review: null,
  failStreak: 0,
  source: { kind: 'action', action: {} as never },
  ...over,
})

const REVIEW = agent('revue', 'project', ATLAS.id)
const BACKUP = command('backup', NIMBUS.id, { schedule: schedule(NOW + 2 * DAY), failStreak: 2 })
const NOTES = agent('notes', 'vault', null, { schedule: schedule(NOW + 10 * DAY) })
const CLEAN = agent('clean', 'instance', null, { schedule: schedule(null, false) })
const LOOSE = agent('loose', 'none', null, { schedule: null })

/* ------------------------------------------------------------------ filtres (PLF-2) */

/** Ce qui a une cadence, et toute tâche hors projet, avec sa portée. */
function plannedOf(items: readonly Automation[], projects: readonly ScopeProject[]): PlannedItem[] {
  const byId = new Map(projects.map((project) => [project.id, project]))
  return items
    .filter((item) => item.schedule !== null || item.projectId === null)
    .map((item) => ({ ...item, scope: scopeOfTarget(scheduleTargetOf(item), (id) => byId.get(id) ?? null) }))
}

const PLANNED = plannedOf(
  [
    REVIEW,
    BACKUP,
    NOTES,
    CLEAN,
    LOOSE,
    agent('script', 'project', NIMBUS.id, { review: { kind: 'checkScript' }, schedule: schedule(NOW + HOUR) }),
  ],
  PROJECTS,
)
const ids = (items: readonly PlannedItem[]) => items.map((item) => item.id)

test('matchesPlannedQuery : libellé, prompt, commande et nom de la portée', () => {
  const find = (query: string) => ids(PLANNED.filter((item) => matchesPlannedQuery(item, query, t)))
  assert.deepEqual(find('  '), ids(PLANNED))
  assert.deepEqual(find('BACKUP.sh'), ['a-backup'])
  assert.deepEqual(find('prompt de notes'), ['t-notes'])
  // La description n'en fait pas partie (PLF-2).
  assert.deepEqual(ids(PLANNED.filter((item) => matchesPlannedQuery({ ...item, description: 'zébu' }, 'zébu', t))), [])
  assert.deepEqual(find('savoir'), ['t-notes'])
  assert.deepEqual(find('nimbus'), ['a-backup', 't-script'])
})

test('launchWhere : où part un lancement à la main (PLF-9)', () => {
  const [revue, , notes, clean, loose] = PLANNED
  assert.deepEqual(
    [revue, notes, clean, loose].map((item) => launchWhere(item!.scope, t)),
    ['à la racine de Atlas API', 'dans le vault', 'sur l’instance', 'hors projet'],
  )
})

/* ------------------------------------------------------------------ le champ Portée (PLF-10) */

test('targetOf, targetValue, targetFromValue : aller et retour', () => {
  const [revue, , notes, clean, loose] = PLANNED
  const targets = [revue, notes, clean, loose].map((item) => targetOf(item!.scope))
  assert.deepEqual(targets, [{ scope: 'project', projectId: ATLAS.id }, { scope: 'vault' }, { scope: 'instance' }, { scope: 'none' }])
  for (const target of targets) assert.deepEqual(targetFromValue(targetValue(target)), target)
  assert.equal(targetFromValue('n’importe quoi'), null)
  assert.deepEqual([REVIEW, BACKUP, NOTES, CLEAN, LOOSE].map(scheduleTargetOf), [
    { scope: 'project', projectId: ATLAS.id },
    { scope: 'project', projectId: NIMBUS.id },
    { scope: 'vault' },
    { scope: 'instance' },
    { scope: 'none' },
  ])
})

test('editorTargets : les projets, puis Savoir, Instance (administrateurs), Sans projet', () => {
  const values = (admin: boolean) => editorTargets(PROJECTS, { admin, what: 'agent', vault: true }).map((option) => option.value)
  assert.deepEqual(values(true), [`project:${ATLAS.id}`, `project:${NIMBUS.id}`, 'vault', 'instance', 'none'])
  assert.deepEqual(values(false), [`project:${ATLAS.id}`, `project:${NIMBUS.id}`, 'vault', 'none'])
  assert.ok(editorTargets(PROJECTS, { admin: true, what: 'agent', vault: true }).every((option) => option.closed === null))
  // Une commande tourne dans un projet : le reste lui est fermé.
  const commandTargets = editorTargets(PROJECTS, { admin: true, what: 'command', vault: true })
  assert.deepEqual(
    commandTargets.filter((option) => option.closed).map((option) => [option.value, option.closed]),
    [['vault', 'commandOnly'], ['instance', 'commandOnly'], ['none', 'commandOnly']],
  )
  // Sans vault configuré, le Savoir n'a pas de dossier où tourner.
  const noVault = editorTargets(PROJECTS, { admin: true, what: 'agent', vault: false })
  assert.equal(noVault.find((option) => option.value === 'vault')!.closed, 'noVault')
})

test('defaultTarget : le premier projet par nom, sinon le Savoir, sinon sans projet', () => {
  assert.deepEqual(defaultTarget(PROJECTS, { vault: true }), { scope: 'project', projectId: ATLAS.id })
  assert.deepEqual(defaultTarget([], { vault: true }), { scope: 'vault' })
  assert.deepEqual(defaultTarget([], { vault: false }), { scope: 'none' })
})

test('fitTarget : une commande ramenée au premier projet, un agent garde sa portée', () => {
  assert.deepEqual(fitTarget({ scope: 'vault' }, 'command', PROJECTS), { scope: 'project', projectId: ATLAS.id })
  assert.deepEqual(fitTarget({ scope: 'project', projectId: NIMBUS.id }, 'command', PROJECTS), { scope: 'project', projectId: NIMBUS.id })
  assert.deepEqual(fitTarget({ scope: 'vault' }, 'agent', PROJECTS), { scope: 'vault' })
  // Sans projet où la mettre, la portée reste : l'éditeur dit pourquoi on ne peut pas l'enregistrer.
  assert.deepEqual(fitTarget({ scope: 'none' }, 'command', []), { scope: 'none' })
})
