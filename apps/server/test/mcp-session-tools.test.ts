import assert from 'node:assert/strict'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { test } from 'node:test'
import { eq } from 'drizzle-orm'
import { agentRequests, users } from '@solera/db'
import { createAction } from '../src/actions/actions.js'
import type { Config } from '../src/config.js'
import { MCP_TOOLS } from '../src/mcp/catalog.js'
import type { AgentRequests } from '../src/sessions/agent-requests.js'
import { directCall, harness, reviewer, sameCall, sameCatalog, sameMerged } from './mcp-legacy-responses.js'
import { sessionScope } from './session-mcp-support.js'

/**
 * Les outils de session portés dans le serveur (#359, #361, ADR 0004) rendent ce que
 * rendait l'ancien `.mjs` passé par `agent_requests`.
 */

/** Ce que toute session d'un projet voit, hors revue. */
const PROJECT_TOOLS = [
  'create_worktree', 'list_models', 'notify_when_done', 'read_session_messages',
  'manage_actions', 'rename_session', 'run_action', 'send_session_message', 'set_project_image',
  'share_artifact', 'start_session', 'update_instructions',
  // Les lectures (#363).
  'list_cards', 'list_sessions', 'read_card', 'read_conversation',
  'read_instructions', 'search_history',
]

test('outils de session portés : le même catalogue que l ancien serveur, portée par portée', async (t) => {
  const h = await harness(t)
  h.conversation('author')
  h.conversation('reviewer')
  h.conversation('free', { projectId: null })
  reviewer(h.db)

  const author = await sameCatalog(h.session(sessionScope({ projectId: 'project', conversationId: 'author', projectFiling: true, decisions: true })))
  assert.deepEqual(
    [...author].sort(),
    [...PROJECT_TOOLS, 'create_project', 'move_conversation', 'request_decision', 'request_review'].sort(),
  )
  const plain = await sameCatalog(h.session(sessionScope({ projectId: 'project', conversationId: 'author' })))
  assert.deepEqual([...plain].sort(), [...PROJECT_TOOLS, 'request_review'].sort())
  const review = await sameCatalog(h.session(sessionScope({ projectId: 'project', conversationId: 'reviewer' })))
  assert.deepEqual([...review].sort(), [...PROJECT_TOOLS, 'submit_review'].sort())
  const free = await sameCatalog(h.session(sessionScope({ conversationId: 'free', projectFiling: true, decisions: true })))
  assert.deepEqual([...free].sort(), [
    'create_project', 'move_conversation', 'read_instructions', 'rename_session', 'share_artifact', 'update_instructions',
  ])
  // Tout le catalogue global est porté (#364), `create_card` comparé à part, la mémoire coupée ici.
  const global = await sameCatalog(h.global, 'global')
  assert.deepEqual([...global].sort(), [
    'interrupt_session', 'list_cards', 'list_models', 'list_projects', 'list_sessions',
    'read_card', 'read_conversation', 'read_instructions', 'reply_session', 'schedule_task', 'search_history',
    'send_session_message', 'start_session', 'update_instructions', 'add_card_note',
  ].sort())
})

test('outils de session portés : les mêmes réponses que par agent_requests', async (t) => {
  const h = await harness(t)
  h.conversation('author')
  h.conversation('reviewer')
  reviewer(h.db)
  const author = h.session(sessionScope({ projectId: 'project', conversationId: 'author', projectFiling: true, decisions: true }))

  // rename_session : le titre posé, puis les refus.
  assert.match((await sameCall(author, 'rename_session', { title: 'Titre neuf' })).text, /Titre neuf/)
  await sameCall(author, 'rename_session', { title: '   ' })
  await sameCall(author, 'rename_session', { title: 'x'.repeat(61) })

  // list_models : tout le catalogue, puis un seul CLI.
  await sameCall(author, 'list_models', {})
  await sameCall(author, 'list_models', { agent: 'codex' })

  // start_session : une session lancée, et le refus d'une mission vide.
  const launched = await sameCall(author, 'start_session', { prompt: 'Corriger le titre tronqué.', title: 'Titre tronqué' })
  assert.match(launched.text, /Session lancée : « Titre tronqué », id <id>/)
  const rows = h.db.select().from(agentRequests).where(eq(agentRequests.kind, 'start_session')).all()
  assert.equal(rows.length, 1, 'la ligne du lancement reste, pour la chaîne et la cadence')
  assert.ok(rows.every((row) => row.launchedConversationId && row.settledAt && !row.isError))
  await sameCall(author, 'start_session', { prompt: '  ' })
  await sameCall(author, 'start_session', { prompt: 'x'.repeat(20001) })

  // Les refus du service, rendus tels quels.
  await sameCall(author, 'request_decision', { question: 'On fusionne ?' })
  await sameCall(author, 'request_decision', { question: ' ' })
  await sameCall(author, 'create_project', { path: '/nulle/part' })
  await sameCall(author, 'create_project', { path: ' ' })
  await sameCall(author, 'move_conversation', { conversation: 'fantome' })
  await sameCall(author, 'request_review', { pr: '12' })
  await sameCall(author, 'request_review', { pr: ' ' })
  await sameCall(author, 'request_review', { pr: 12 })
  const reviewerSide = h.session(sessionScope({ projectId: 'project', conversationId: 'reviewer' }))
  await sameCall(reviewerSide, 'submit_review', { verdict: 'approve', summary: 'Rien à redire.' })

  // Rien ne reste en attente du balayage.
  assert.equal(h.db.select().from(agentRequests).all().filter((row) => row.settledAt === null).length, 0)
})

test('mode global : les gestes sur une session rendent les mêmes réponses', async (t) => {
  const h = await harness(t)
  h.conversation('idle')
  h.conversation('busy', { status: 'running' })
  h.conversation('archived', { archivedAt: 1 })
  h.db.insert(users).values({ id: 'other', username: 'other', displayName: 'Other', passwordHash: '', createdAt: 2 }).run()
  h.conversation('theirs', { userId: 'other' })

  await sameCall(h.global, 'interrupt_session', { session: 'idle' })
  await sameCall(h.global, 'interrupt_session', { session: 'fantome' })
  await sameCall(h.global, 'interrupt_session', { session: 'theirs' })
  await sameCall(h.global, 'interrupt_session', { session: 'archived' })
  await sameCall(h.global, 'interrupt_session', { session: 'busy' })
  await sameCall(h.global, 'send_session_message', { to: 'busy', body: 'Reprends la carte 3.' })
  await sameCall(h.global, 'send_session_message', { to: 'idle', body: ' ' })
  await sameCall(h.global, 'reply_session', { session: 'idle' })
  assert.deepEqual(h.gestures, ['interrupt busy', 'steer busy Reprends la carte 3.'])
})

test('un outil porté rend la main à son délai quand le service tarde, et à l abandon du client', async (t) => {
  const h = await harness(t)
  h.conversation('author')
  const tool = MCP_TOOLS.find((entry) => entry.name === 'start_session')!
  let release: () => void = () => {}
  const slow = {
    perform: () =>
      new Promise((resolve) => {
        release = () => resolve({ text: 'fini', isError: false })
      }),
  } as unknown as AgentRequests
  const abort = new AbortController()
  const caller = {
    kind: 'session' as const,
    grant: { id: 'g', conversationId: 'author', scope: sessionScope({ projectId: 'project', conversationId: 'author' }) },
  }
  const pending = tool.handler({ prompt: 'Mission' }, { caller, app: { db: h.db, config: {} as Config }, services: { agentRequests: slow }, signal: abort.signal })
  abort.abort()
  const result = await pending
  assert.equal(result.isError, true)
  assert.match((result.content[0] as { text: string }).text, /pas encore fini de lancer la session/)
  release()
})

test('un appel déjà abandonné ne lance rien et rend la main tout de suite', async (t) => {
  const h = await harness(t)
  const tool = MCP_TOOLS.find((entry) => entry.name === 'request_review')!
  let performed = 0
  const counting = {
    perform: async () => {
      performed += 1
      return { text: 'fait', isError: false }
    },
  } as unknown as AgentRequests
  const abort = new AbortController()
  abort.abort()
  const caller = {
    kind: 'session' as const,
    grant: { id: 'g', conversationId: 'author', scope: sessionScope({ projectId: 'project', conversationId: 'author' }) },
  }
  const started = Date.now()
  const result = await tool.handler({ pr: '12' }, { caller, app: { db: h.db, config: {} as Config }, services: { agentRequests: counting }, signal: abort.signal })
  assert.equal(result.isError, true)
  assert.equal(performed, 0)
  assert.ok(Date.now() - started < 1000)
})

test('worktrees, actions et tâches planifiées : les mêmes réponses que par agent_requests', async (t) => {
  const h = await harness(t)
  h.conversation('author')
  const author = h.session(sessionScope({ projectId: 'project', conversationId: 'author' }))

  // La boucle d'événements pendant les appels servis : le git et les attentes y sont
  // asynchrones, aucun ne doit la tenir (ADR 0004). Et aucune ligne d'`agent_requests` :
  // ces genres n'attendent personne.
  const loop = monitorEventLoopDelay({ resolution: 10 })
  let worst = { name: '', ms: 0 }
  const rowCount = () => h.db.select().from(agentRequests).all().length
  const served = author.served.call
  author.served.call = async (name, args) => {
    const before = rowCount()
    loop.enable()
    try {
      return await served(name, args)
    } finally {
      loop.disable()
      const ms = Math.round(loop.max / 1e6)
      if (ms >= worst.ms) worst = { name, ms }
      loop.reset()
      assert.equal(rowCount(), before, `${name} a écrit dans agent_requests`)
    }
  }

  // create_worktree : une branche neuve, puis un arbre qui existe déjà.
  assert.match((await sameMerged(author, 'list_worktrees', {}, 'list_sessions', { worktrees: true })).text, /Aucun worktree/)
  assert.match((await sameCall(author, 'create_worktree', { branch: 'feat/mcp' })).text, /Branche neuve, partie de main/)
  assert.match((await sameCall(author, 'create_worktree', { branch: 'feat/mcp' })).text, /existait déjà/)
  await sameCall(author, 'create_worktree', { branch: ' ' })
  await sameCall(author, 'create_worktree', { branch: 'feat/autre', base: '--orphan' })
  assert.match((await sameMerged(author, 'list_worktrees', {}, 'list_sessions', { worktrees: true })).text, /`feat\/mcp`/)

  // register_action : une création, une modification, les refus du service.
  const created = await sameCall(author, 'register_action', { label: 'Tests', kind: 'task', command: 'pnpm test' })
  assert.match(created.text, /proposée/)
  const action = createAction(h.db, 'project', { label: 'Serveur', kind: 'task', command: 'exit 0' }, null)
  await sameCall(author, 'register_action', { id: action.id, label: 'Serveur de dev' })
  await sameCall(author, 'register_action', { id: action.id, schedule: null })
  await sameCall(author, 'register_action', { label: 'X', kind: 'task', command: 'ls', subdir: '../ailleurs' })
  await sameCall(author, 'register_action', { label: 'X', kind: 'task', command: 'ls', schedule: { every_minutes: 1 } })
  await sameCall(author, 'register_action', { id: 'fantome', label: 'X' })

  // run_action : un lancement, l'argument refusé, une action inconnue.
  await sameCall(author, 'run_action', { id: action.id })
  await sameCall(author, 'run_action', { id: action.id, args: ['--only', 'x'] })
  await sameCall(author, 'run_action', { id: 'fantome' })
  await sameCall(author, 'run_action', { id: ' ' })

  // manage_actions, type `remove` : supprimée, puis un identifiant vide.
  await directCall(author, 'register_action', { id: action.id, remove: true }, { text: 'Action « Serveur de dev » supprimée.' })
  await directCall(author, 'register_action', { id: ' ', remove: true }, {
    isError: true,
    text: 'Le paramètre `id` est requis pour supprimer une action (voir manage_actions, type `list`).',
  })
  assert.deepEqual(h.gestures, ['run', 'forget'])

  // schedule_task : une tâche, puis les refus.
  const task = { name: 'Veille', prompt: 'Vérifie les versions des CLI.', cron: '0 9 * * 1' }
  assert.match((await sameCall(author, 'schedule_task', task)).text, /Veille/)
  await sameCall(author, 'schedule_task', { ...task, cron: undefined, every_minutes: 5 })
  await sameCall(author, 'schedule_task', { ...task, cron: undefined, on_demand: false })
  await sameCall(author, 'schedule_task', { ...task, name: ' ' })
  await sameCall(author, 'schedule_task', { ...task, prompt: 'x'.repeat(20001) })
  await sameCall(author, 'schedule_task', { ...task, check_script: 'x'.repeat(20001) })

  // manage_actions (#771) : une liste de changements typés, chacun par le geste d'avant.
  const managed = await author.served.call('manage_actions', {
    changes: [
      { type: 'list' },
      { type: 'command', label: 'Lint', kind: 'task', command: 'pnpm lint' },
      { type: 'agent', name: 'Audit', prompt: 'Audite les dépendances.', cron: '0 9 * * 1' },
    ],
  })
  assert.ok(!managed.isError, managed.text)
  assert.match(managed.text, /1\. list : .*\n2\. command : .*proposée.*\n3\. agent : .*Audit/s)
  // `list` rend les commandes et les tâches planifiées, avec leur identifiant (#790).
  const listed = await author.served.call('manage_actions', { changes: [{ type: 'list' }] })
  assert.match(listed.text, /Lint.*\n.*\n- « Audit » \(tâche planifiée, \w+, id `([^`]+)`\)/s)
  const auditId = /« Audit » \(tâche planifiée, \w+, id `([^`]+)`\)/.exec(listed.text)![1]!
  // Avec `id`, `agent` modifie la tâche au lieu d'en créer une seconde.
  const edited = await author.served.call('manage_actions', {
    changes: [{ type: 'agent', id: auditId, prompt: 'Audite aussi les devDependencies.', enabled: false }],
  })
  assert.ok(!edited.isError, edited.text)
  assert.match(edited.text, /Audit.*modifiée/)
  const after = await author.served.call('manage_actions', { changes: [{ type: 'list' }] })
  assert.equal((after.text.match(/« Audit »/g) ?? []).length, 1)
  assert.match(after.text, /en pause\n  Audite aussi les devDependencies/)
  const unknown = await author.served.call('manage_actions', { changes: [{ type: 'agent', id: 'fantome', prompt: 'x' }] })
  assert.ok(unknown.isError)
  assert.match(unknown.text, /Aucune tâche planifiée `fantome`/)
  const refused = await author.served.call('manage_actions', {
    changes: [
      { type: 'agent', name: 'Court', prompt: 'x', every_minutes: 1 },
      { type: 'list' },
    ],
  })
  assert.ok(refused.isError)
  assert.match(refused.text, /Intervalle trop court.*\nLes changements suivants n’ont pas été appliqués/s)

  // Une mesure, pas une assertion : la machine des tests est partagée.
  t.diagnostic(`plus long blocage de la boucle pendant un appel servi : ${worst.ms} ms (${worst.name})`)
})
