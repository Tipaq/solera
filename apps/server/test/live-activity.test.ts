import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { SessionActivity, SoleraEvent } from '@solera/protocol'
import { LiveActivity, activityTarget } from '../src/sessions/live-activity.js'

const { activityLine } = await import('../../web/src/lib/session-activity.js')

const started = (toolCallId: string, name: string, input: unknown, parentToolCallId: string | null = null): SoleraEvent => ({
  type: 'tool.started',
  toolCallId,
  name,
  input,
  parentToolCallId,
})

const completed = (toolCallId: string): SoleraEvent => ({
  type: 'tool.completed',
  toolCallId,
  output: null,
  isError: false,
  durationMs: 1,
})

function tracker(throttleMs = 0) {
  const pushed: (SessionActivity | null)[] = []
  const live = new LiveActivity((_id, activity) => pushed.push(activity), throttleMs, () => 42)
  return { live, pushed }
}

test('la cible : un fichier par son nom, une commande par sa première ligne, un sous-agent par sa description', () => {
  assert.equal(activityTarget('Edit', { file_path: '/repo/apps/web/src/lib/task-tree.ts' }), 'task-tree.ts')
  assert.equal(activityTarget('Bash', { command: 'pnpm check:affected\necho fini', description: 'Vérifier' }), 'pnpm check:affected')
  assert.equal(activityTarget('Grep', { pattern: 'statusBus', path: '/repo' }), 'statusBus')
  assert.equal(activityTarget('Agent', { subagent_type: 'Explore', description: 'parentId' }), 'parentId')
  assert.equal(activityTarget('ApplyPatch', {}, { paths: ['/repo/schema.ts'] }), 'schema.ts')
  assert.equal(activityTarget('Edit', { changes: [{ path: '/repo/apps/server/src/pods.ts', kind: { type: 'update' } }] }), 'pods.ts')
  assert.equal(activityTarget('TodoWrite', { todos: [] }), null)
})

test("le dernier appel de la session reste affiché, ceux d'un sous-agent restent les siens", () => {
  const { live } = tracker()
  live.observe('c', started('t1', 'Read', { file_path: '/r/a.ts' }))
  live.observe('c', completed('t1'))
  live.observe('c', started('t2', 'Agent', { subagent_type: 'Explore', description: 'blockedBy' }))
  live.observe('c', started('t3', 'Grep', { pattern: 'x' }, 't2'))
  assert.deepEqual(live.current('c'), { tool: 'Agent', target: 'blockedBy', agentType: 'Explore', file: null, at: 42, subagents: 1 })
  live.observe('c', completed('t2'))
  assert.equal(live.current('c')?.subagents, 0)
  assert.equal(live.current('c')?.tool, 'Agent')
})

test('le fichier modifié se retient, et la fin du tour éteint la ligne', () => {
  const { live, pushed } = tracker()
  live.observe('c', started('t1', 'Edit', { file_path: '/r/pods.ts' }))
  live.observe('c', { type: 'file.edited', toolCallId: 't1', path: 'apps/server/src/pods.ts', action: 'modified' })
  assert.equal(live.current('c')?.file, 'apps/server/src/pods.ts')
  // Le fichier d'un sous-agent reste le sien.
  live.observe('c', started('t2', 'Agent', { description: 'x' }))
  live.observe('c', started('t3', 'Write', { file_path: '/r/notes.md' }, 't2'))
  live.observe('c', { type: 'file.edited', toolCallId: 't3', path: 'notes.md', action: 'created' })
  assert.equal(live.current('c')?.file, 'apps/server/src/pods.ts')
  live.observe('c', { type: 'turn.completed' } as SoleraEvent)
  assert.equal(live.current('c'), null)
  assert.equal(pushed.at(-1), null)
})

test('une rafale ne pousse que le premier appel puis le dernier, au terme de la fenêtre', async () => {
  const { live, pushed } = tracker(20)
  live.observe('c', started('t1', 'Read', { file_path: '/r/a.ts' }))
  live.observe('c', started('t2', 'Read', { file_path: '/r/b.ts' }))
  live.observe('c', started('t3', 'Read', { file_path: '/r/c.ts' }))
  assert.deepEqual(pushed.map((entry) => entry?.target), ['a.ts'])
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.deepEqual(pushed.map((entry) => entry?.target), ['a.ts', 'c.ts'])
  live.clear('c')
})

test('la ligne reprend le gabarit du prototype', () => {
  const base = { file: null, subagents: 0, at: 0, agentType: null }
  assert.equal(activityLine({ ...base, tool: 'Edit', target: 'task-tree.ts' }), 'Edit · task-tree.ts')
  assert.equal(activityLine({ ...base, tool: 'Bash', target: 'pnpm check:affected' }), 'Bash · pnpm check:affected')
  assert.equal(activityLine({ ...base, tool: 'Grep', target: 'statusBus' }), 'Grep · “statusBus”')
  assert.equal(activityLine({ ...base, tool: 'Agent', target: 'parentId', agentType: 'Explore' }), 'Agent · Explore “parentId”')
  assert.equal(activityLine({ ...base, tool: 'mcp__solera__read_card', target: null }), 'read_card')
})
