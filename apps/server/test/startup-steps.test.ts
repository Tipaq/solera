import assert from 'node:assert/strict'
import test from 'node:test'
import { applyEvent, emptyChatState, type StartupItem } from '@solera/protocol/chat-state'
import { upPhaseOf, upSteps } from '../src/environments/devcontainer/up-steps.js'
import type { StartupLog } from '../src/environments/startup-log.js'
import { StartupSteps, type EnvironmentStepEvent } from '../src/sessions/startup-steps.js'

/** Un journal qui note ses lignes et ses étapes. */
function recorder(): { log: StartupLog; seen: string[] } {
  const seen: string[] = []
  const log: StartupLog = (line) => seen.push(line)
  log.step = (step, detail) => seen.push(`> ${step}${detail ? ` ${detail}` : ''}`)
  return { log, seen }
}

test('les commandes que devcontainer up journalise disent son étape', () => {
  assert.deepEqual(upPhaseOf('[812 ms] Start: Run: docker buildx build --load -f /tmp/Dockerfile'), { step: 'image', detail: 'built' })
  assert.deepEqual(upPhaseOf('[40 ms] Start: Run: /usr/bin/docker pull node:22'), { step: 'image', detail: 'pulled' })
  assert.deepEqual(upPhaseOf("Unable to find image 'node:22' locally"), { step: 'image', detail: 'pulled' })
  assert.deepEqual(upPhaseOf('[2 s] Start: Run: docker run --sig-proxy=false -a STDOUT'), { step: 'container', detail: 'created' })
  assert.deepEqual(upPhaseOf('[2 s] Start: Run: docker start 1a2b3c'), { step: 'container', detail: 'reused' })
  assert.deepEqual(upPhaseOf('Start: Run: docker compose --project-name app -f a.yml up -d'), { step: 'services' })
  assert.deepEqual(upPhaseOf('Start: Run: docker-compose -f a.yml build'), { step: 'image', detail: 'built' })
  assert.deepEqual(upPhaseOf('Running the postCreateCommand from devcontainer.json...'), { step: 'lifecycle', detail: 'postCreateCommand' })
  assert.equal(upPhaseOf('Start: Run: docker inspect --type image node:22'), null)
  assert.equal(upPhaseOf('added 312 packages in 9s'), null)
})

test('un up qui tire, crée et lance ses commandes passe par chaque étape, la ligne dans la sienne', () => {
  const { log, seen } = recorder()
  const steps = upSteps(log)
  steps.log('Start: Run: docker pull node:22')
  steps.log('Start: Run: docker run -d node:22')
  steps.log('Running the onCreateCommand from devcontainer.json...')
  steps.log('npm ci')
  steps.log('Running the postCreateCommand from devcontainer.json...')
  steps.finish()
  assert.deepEqual(seen, [
    '> image',
    '> image pulled',
    'Start: Run: docker pull node:22',
    '> container created',
    'Start: Run: docker run -d node:22',
    '> lifecycle onCreateCommand',
    'Running the onCreateCommand from devcontainer.json...',
    'npm ci',
    '> lifecycle onCreateCommand, postCreateCommand',
    'Running the postCreateCommand from devcontainer.json...',
  ])
})

test('un up qui reprend un conteneur existant : image déjà là, conteneur repris', () => {
  const { log, seen } = recorder()
  const steps = upSteps(log)
  steps.log('Start: Run: docker inspect 1a2b')
  steps.finish()
  assert.deepEqual(seen, ['> image', 'Start: Run: docker inspect 1a2b', '> image present', '> container reused'])
})

/** Une horloge qu'on avance à la main. */
function clock() {
  let now = 1_000
  return { now: () => now, advance: (ms: number) => (now += ms) }
}

test('chaque étape se termine avec sa durée et sa sortie, et le fil en fait une liste cochée', () => {
  const events: EnvironmentStepEvent[] = []
  const time = clock()
  let settled: unknown = null
  const steps = new StartupSteps((event) => events.push(event), (timings, status) => (settled = { timings, status }), time.now)
  const log = steps.log('project')
  log.step!('image')
  log('pulling')
  time.advance(4_000)
  log.step!('image', 'pulled')
  log.step!('pod', 'created')
  time.advance(1_000)
  log.step!('cli')
  time.advance(500)
  steps.enter('session', 'agent')
  time.advance(2_000)
  steps.ready()

  const done = events.filter((event) => event.status === 'done')
  assert.deepEqual(
    done.map((event) => [event.step, event.detail, event.durationMs]),
    [
      ['image', 'pulled', 4_000],
      ['pod', 'created', 1_000],
      ['cli', undefined, 500],
      ['agent', undefined, 2_000],
    ],
  )
  assert.equal(done[0]!.output, 'pulling')
  assert.deepEqual(settled, {
    status: 'done',
    timings: [
      { scope: 'project', step: 'image', detail: 'pulled', durationMs: 4_000, status: 'done' },
      { scope: 'project', step: 'pod', detail: 'created', durationMs: 1_000, status: 'done' },
      { scope: 'project', step: 'cli', durationMs: 500, status: 'done' },
      { scope: 'session', step: 'agent', durationMs: 2_000, status: 'done' },
    ],
  })

  let state = emptyChatState()
  events.forEach((event, index) => (state = applyEvent(state, index + 1, 10_000 + index, event)))
  const item = state.items.find((candidate) => candidate.kind === 'startup') as StartupItem
  assert.equal(item.status, 'done')
  assert.deepEqual(
    item.steps.map((step) => [step.step, step.status, step.detail]),
    [
      ['image', 'done', 'pulled'],
      ['pod', 'done', 'created'],
      ['cli', 'done', undefined],
      ['agent', 'done', undefined],
    ],
  )
})

test('un démarrage où rien ne démarre ne s’affiche pas', () => {
  const events: EnvironmentStepEvent[] = []
  const steps = new StartupSteps((event) => events.push(event), undefined, Date.now, 60_000)
  steps.log('project').step!('cli')
  steps.enter('session', 'agent')
  steps.ready()
  assert.deepEqual(events, [])
})

test('un échec s’affiche toujours, sur l’étape où il a eu lieu', () => {
  const events: EnvironmentStepEvent[] = []
  const steps = new StartupSteps((event) => events.push(event), undefined, Date.now, 60_000)
  steps.log('project').step!('cli')
  steps.failed('download refused')
  assert.deepEqual(
    events.map((event) => [event.step, event.status, event.message]),
    [
      ['cli', 'running', undefined],
      ['cli', 'failed', 'download refused'],
    ],
  )
  let state = emptyChatState()
  events.forEach((event, index) => (state = applyEvent(state, index + 1, 10_000 + index, event)))
  assert.equal((state.items[0] as StartupItem).status, 'failed')
})

test('un échec entre deux étapes revient au lancement de l’agent', () => {
  const events: EnvironmentStepEvent[] = []
  const steps = new StartupSteps((event) => events.push(event))
  steps.log('project').step!('pod', 'reused')
  steps.pause()
  steps.failed('no CLI')
  assert.deepEqual(
    events.map((event) => [event.step, event.status]),
    [
      ['pod', 'running'],
      ['pod', 'done'],
      ['agent', 'failed'],
    ],
  )
})

test('un up de session confinée part du conteneur, sur l’image du projet', () => {
  const { log, seen } = recorder()
  const steps = upSteps(log, { image: false })
  steps.log('Running the postCreateCommand from devcontainer.json...')
  steps.finish()
  assert.deepEqual(seen, ['> container created', '> lifecycle postCreateCommand', 'Running the postCreateCommand from devcontainer.json...'])
})

test('des services docker-compose ne disent pas leur image déjà là', () => {
  const { log, seen } = recorder()
  const steps = upSteps(log)
  steps.log('Start: Run: docker compose -f a.yml up -d')
  steps.finish()
  assert.deepEqual(seen, ['> image', '> services', 'Start: Run: docker compose -f a.yml up -d'])
})

test('une étape reprise garde sa place dans le fil et cumule sa durée', () => {
  const events: EnvironmentStepEvent[] = []
  const time = clock()
  let timings: unknown = null
  const steps = new StartupSteps((event) => events.push(event), (seen) => (timings = seen), time.now)
  const log = steps.log('session')
  log.step!('container', 'created')
  time.advance(1_000)
  log.step!('services')
  time.advance(5_000)
  log.step!('container', 'created')
  time.advance(2_000)
  steps.ready()

  assert.deepEqual(timings, [
    { scope: 'session', step: 'container', detail: 'created', durationMs: 3_000, status: 'done' },
    { scope: 'session', step: 'services', durationMs: 5_000, status: 'done' },
  ])
  let state = emptyChatState()
  // Le journal date chaque événement de l'horloge du test, rejouée ici.
  const dates = [1_000, 2_000, 2_000, 7_000, 7_000, 9_000]
  events.forEach((event, index) => (state = applyEvent(state, index + 1, dates[index]!, event)))
  const item = state.items[0] as StartupItem
  assert.deepEqual(
    item.steps.map((step) => [step.step, step.durationMs]),
    [
      ['container', 3_000],
      ['services', 5_000],
    ],
  )
})

test('une étape révélée tard compte son temps depuis son vrai début', async () => {
  const events: EnvironmentStepEvent[] = []
  const time = clock()
  const steps = new StartupSteps((event) => events.push(event), undefined, time.now, 5)
  steps.log('project').step!('cli')
  time.advance(3_000)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(events[0]?.durationMs, 3_000)
  const state = applyEvent(emptyChatState(), 1, 50_000, events[0]!)
  assert.equal((state.items[0] as StartupItem).steps[0]!.startedAt, 47_000)
})

test('une étape en cours ne fige pas sa durée : le rendu la compte depuis son début', () => {
  let state = applyEvent(emptyChatState(), 1, 10_000, {
    type: 'environment.step', startupId: 's', scope: 'project', step: 'image', status: 'running', durationMs: 0,
  })
  state = applyEvent(state, 2, 14_000, {
    type: 'environment.step', startupId: 's', scope: 'project', step: 'image', status: 'running', durationMs: 4_000, line: 'Pulling',
  })
  const running = (state.items[0] as StartupItem).steps[0]!
  assert.equal(running.durationMs, undefined)
  assert.equal(running.startedAt, 10_000)
  state = applyEvent(state, 3, 19_000, {
    type: 'environment.step', startupId: 's', scope: 'project', step: 'image', status: 'done', durationMs: 9_000,
  })
  assert.equal((state.items[0] as StartupItem).steps[0]!.durationMs, 9_000)
})

test('les services du pod se cochent après le lancement de l’agent, sans le retenir', () => {
  const events: EnvironmentStepEvent[] = []
  const time = clock()
  let reported: unknown = null
  const steps = new StartupSteps((event) => events.push(event), (timings, status) => (reported = { status, steps: timings.map((timing) => timing.step) }), time.now)
  const log = steps.log('project')
  log.step!('pod', 'created')
  const services = log.background!('services')
  time.advance(1_000)
  log.step!('checks')
  steps.enter('session', 'agent')
  time.advance(1_000)
  steps.ready()
  // Le démarrage est fini, mais ses durées attendent les services.
  assert.equal(reported, null)
  time.advance(3_000)
  services.failed('db exited with code 1')
  assert.deepEqual(reported, { status: 'done', steps: ['pod', 'checks', 'agent', 'services'] })

  let state = emptyChatState()
  events.forEach((event, index) => (state = applyEvent(state, index + 1, 10_000 + index, event)))
  const item = state.items[0] as StartupItem
  // L'agent tourne : le démarrage a réussi, seule l'étape des services le dit en rouge.
  assert.equal(item.status, 'done')
  assert.deepEqual(
    item.steps.map((step) => [step.step, step.status]),
    [
      ['pod', 'done'],
      ['services', 'failed'],
      ['checks', 'done'],
      ['agent', 'done'],
    ],
  )
  assert.equal(item.steps[1]!.durationMs, 5_000)
})

test('une étape en avertissement se clôt avec sa raison, et le démarrage continue jusqu’à l’agent (#742)', () => {
  const events: EnvironmentStepEvent[] = []
  let settled: unknown = null
  const steps = new StartupSteps((event) => events.push(event), (timings, status) => (settled = status), Date.now, 0)
  const log = steps.log('project')
  log.step!('lifecycle', 'postStartCommand')
  log('pnpm dev: not found')
  log.warn!('The postStartCommand of devcontainer.json failed')
  steps.enter('session', 'agent')
  steps.ready()
  const warned = events.find((event) => event.status === 'warning')!
  assert.equal(warned.step, 'lifecycle')
  assert.equal(warned.output, 'pnpm dev: not found')
  assert.match(warned.message!, /postStartCommand/)
  assert.equal(settled, 'done')
  let state = emptyChatState()
  events.forEach((event, index) => (state = applyEvent(state, index + 1, 10_000 + index, event)))
  const item = state.items.find((candidate) => candidate.kind === 'startup') as StartupItem
  assert.equal(item.status, 'done')
  assert.equal(item.steps.find((step) => step.step === 'lifecycle')!.status, 'warning')
})
