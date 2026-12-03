import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEFAULT_CODEX_CONFIG } from '@solera/protocol'
import { extraDirectories } from '../src/agents/extra-directories.js'
import { reportUnexpectedExit, unexpectedExitMessage } from '../src/agents/session-close.js'
import { toStopReason, TurnGuard, TURN_CLOSE_GRACE_MS } from '../src/agents/turn.js'
import { ProjectStartups } from '../src/environments/project-containers.js'
import { context } from './codex-support.js'

const started = (toolCallId: string, parentToolCallId: string | null = null) =>
  ({ type: 'tool.started', toolCallId, name: 'Bash', input: {}, parentToolCallId }) as const

test('la clôture ferme les outils restés ouverts, expire les demandes et émet turn.completed', () => {
  const { ctx, events } = context()
  const guard = new TurnGuard(ctx)
  guard.context.emit(started('open'))
  guard.context.emit(started('done'))
  guard.context.emit({ type: 'tool.completed', toolCallId: 'done', output: 'ok', isError: false, durationMs: 1 })
  guard.interactions.requestPermission({ toolName: 'Bash', input: {} }, () => undefined)

  guard.complete({ stopReason: 'completed' })

  const closed = events.filter((event) => event.type === 'tool.completed')
  assert.deepEqual(closed.map((event) => event.type === 'tool.completed' && [event.toolCallId, event.isError]), [['done', false], ['open', true]])
  assert.ok(events.some((event) => event.type === 'permission.resolved'))
  assert.equal(events.at(-1)?.type, 'turn.completed')
})

test('les appels d’un sous-agent qui travaille encore survivent au tour', () => {
  const { ctx, events } = context()
  const guard = new TurnGuard(ctx)
  guard.context.emit(started('agent'))
  guard.context.emit(started('inner', 'agent'))
  guard.context.emit(started('top'))

  guard.complete({ stopReason: 'completed', background: ['agent'] })

  const closed = events.flatMap((event) => (event.type === 'tool.completed' ? [event.toolCallId] : []))
  assert.deepEqual(closed, ['top'])
})

test('une interruption expire tout de suite les demandes, et le garde-fou clôt le tour si le CLI se tait', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { ctx, events } = context()
  const guard = new TurnGuard(ctx)
  guard.interactions.requestPermission({ toolName: 'Bash', input: {} }, () => undefined)
  let closed = 0

  guard.interrupted(() => {
    closed++
    guard.complete({ stopReason: 'interrupted' })
  })
  assert.ok(events.some((event) => event.type === 'permission.resolved'))
  assert.equal(closed, 0)

  t.mock.timers.tick(TURN_CLOSE_GRACE_MS)
  assert.equal(closed, 1)
  const completed = events.at(-1)
  assert.equal(completed?.type === 'turn.completed' && completed.stopReason, 'interrupted')
})

test('le garde-fou tombe quand le CLI clôt le tour lui-même', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { ctx } = context()
  const guard = new TurnGuard(ctx)
  let closed = 0
  guard.interrupted(() => closed++)
  guard.complete({ stopReason: 'interrupted' })
  t.mock.timers.tick(TURN_CLOSE_GRACE_MS)
  assert.equal(closed, 0)
})

test('toStopReason parle le même vocabulaire pour les quatre CLI', () => {
  assert.equal(toStopReason('success'), 'completed')
  assert.equal(toStopReason('end_turn'), 'completed')
  assert.equal(toStopReason('completed'), 'completed')
  assert.equal(toStopReason('cancelled'), 'interrupted')
  assert.equal(toStopReason('interrupted'), 'interrupted')
  assert.equal(toStopReason('error_max_turns'), 'limit')
  assert.equal(toStopReason('max_tokens'), 'limit')
  assert.equal(toStopReason('refusal'), 'refused')
  assert.equal(toStopReason('permission_denied'), 'permission_denied')
  assert.equal(toStopReason('something_new'), 'failed')
})

test('les dossiers ouverts à l’agent : réglages, worktrees, prototypes et mémoire en écriture, pièces jointes en lecture', () => {
  const { ctx } = context({
    attachmentsRoot: '/data/attachments',
    prototypesDir: '/data/prototypes',
    memoryDir: () => '/data/memory',
    workTrees: () => ['/data/worktrees/a', '/extra'],
  })
  const dirs = extraDirectories(ctx, { ...DEFAULT_CODEX_CONFIG, additionalDirectories: ['/extra'] })
  assert.deepEqual(dirs.writable, ['/extra', '/data/worktrees/a', '/data/prototypes', '/data/memory'])
  assert.deepEqual(dirs.readable, ['/data/attachments'])
})

test('les démarrages d’un projet : un seul à la fois, journalisé, et un remplacement refusé pendant', async () => {
  const startups = new ProjectStartups<string>()
  let release!: (value: string) => void
  let runs = 0
  const start = () =>
    startups.journaled('p', () => undefined, (log) => {
      runs++
      log('starting')
      return new Promise<string>((resolve) => { release = resolve })
    })

  const first = startups.ensure('p', async () => true, start)
  const second = startups.ensure('p', async () => true, start)
  assert.throws(() => startups.replace('p', 'busy', start), /busy/)
  assert.equal(startups.status('p').starting, true)
  release('container')
  assert.equal(await first, 'container')
  assert.equal(await second, 'container')
  assert.equal(runs, 1)
  assert.deepEqual(startups.startupLog('p'), ['starting'])
  assert.equal(startups.get('p'), 'container')

  await assert.rejects(startups.journaled('p', () => undefined, async () => { throw new Error('no image') }), /no image/)
  assert.deepEqual(startups.status('p'), { starting: false, failure: 'no image' })
  assert.deepEqual(startups.startupLog('p'), ['no image'])
  startups.forget('p')
  assert.equal(startups.status('p').failure, null)
})

test('la mort d’un CLI se raconte pareil pour tous : fin de stderr, panne sans retour, fin de session', () => {
  const { ctx, events, statuses } = context()
  const guard = new TurnGuard(ctx)
  guard.interactions.requestPermission({ toolName: 'Bash', input: {} }, () => undefined)

  reportUnexpectedExit(ctx, guard, unexpectedExitMessage('codex app-server', 1, 'boot\nfirst\nsecond\nthird\n'))

  assert.equal(statuses.at(-1), 'error')
  assert.ok(events.some((event) => event.type === 'permission.resolved'))
  const error = events.find((event) => event.type === 'error')
  assert.deepEqual(error?.type === 'error' && [error.code, error.recoverable, error.message], [
    'runner_failed', false, 'codex app-server stopped unexpectedly (code 1): first\nsecond\nthird',
  ])
  assert.equal(events.at(-1)?.type, 'session.ended')
})

test('un résultat qui arrive après la clôture d’un appel fermé d’office n’est plus émis', () => {
  const { ctx, events } = context()
  const guard = new TurnGuard(ctx)
  guard.context.emit(started('hook'))
  guard.complete({ stopReason: 'completed' })
  guard.context.emit({ type: 'tool.completed', toolCallId: 'hook', output: 'late', isError: false, durationMs: 5 })
  assert.equal(events.filter((event) => event.type === 'tool.completed').length, 1)
})
