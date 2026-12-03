import assert from 'node:assert/strict'
import { join } from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { test } from 'node:test'
import { eq } from 'drizzle-orm'
import { agentRequests, conversations, projectActions, scheduledTasks, users, worktrees } from '@solera/db'
import { createAction } from '../src/actions/actions.js'
import type { Config } from '../src/config.js'
import { PORTED_TOOLS } from '../src/mcp/catalog.js'
import type { AgentRequests } from '../src/sessions/agent-requests.js'
import { git, harness, reviewer, sameCall, sameCatalog } from './mcp-side-by-side.js'
import { sessionScope } from './session-mcp-support.js'

/**
 * Les outils de session portés dans le serveur (#359, #361, ADR 0004) rendent ce que
 * rendait l'ancien `.mjs` passé par `agent_requests`.
 */

/** Ce que toute session d'un projet voit, hors revue. */
const PROJECT_TOOLS = [
  'add_card_note', 'broadcast_session_message', 'create_worktree', 'edit_instructions', 'list_models', 'list_worktrees',
  'notify_when_done', 'read_session_messages', 'register_action', 'remove_action', 'rename_session', 'run_action',
  'schedule_task', 'send_session_message', 'set_project_image', 'share_artifact', 'start_session', 'write_instructions',
  // Les lectures (#363).
  'count_active_sessions', 'find_file_edits', 'list_actions', 'list_cards', 'list_sessions', 'read_card', 'read_conversation',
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
    'create_project', 'edit_instructions', 'move_conversation', 'read_instructions', 'rename_session', 'share_artifact', 'write_instructions',
  ])
  // Tout le catalogue global est porté (#364), `create_card` comparé à part, la mémoire coupée ici.
  const global = await sameCatalog(h.global, 'global')
  assert.deepEqual([...global].sort(), [
    'count_active_sessions', 'edit_instructions', 'interrupt_session', 'list_cards', 'list_models', 'list_projects', 'list_sessions',
    'list_worktrees', 'read_card', 'read_conversation', 'read_instructions', 'reply_session', 'schedule_task', 'search_history',
    'send_session_message', 'start_session', 'write_instructions', 'add_card_note',
  ].sort())
})

test('outils de session portés : les mêmes réponses que par agent_requests', async (t) => {
  const h = await harness(t)
  h.conversation('author')
  h.conversation('reviewer')
  reviewer(h.db)
  const author = h.session(sessionScope({ projectId: 'project', conversationId: 'author', projectFiling: true, decisions: true }))

  // rename_session : le titre posé, puis les refus.
  const resetTitle = () => h.db.update(conversations).set({ title: 'Session author' }).where(eq(conversations.id, 'author')).run()
  assert.match((await sameCall(author, 'rename_session', { title: 'Titre neuf' }, resetTitle)).text, /Titre neuf/)
  await sameCall(author, 'rename_session', { title: '   ' })
  await sameCall(author, 'rename_session', { title: 'x'.repeat(61) })

  // list_models : tout le catalogue, puis un seul CLI.
  await sameCall(author, 'list_models', {})
  await sameCall(author, 'list_models', { agent: 'codex' })

  // start_session : une session lancée de chaque côté, et le refus d'une mission vide.
  const launched = await sameCall(author, 'start_session', { prompt: 'Corriger le titre tronqué.', title: 'Titre tronqué' })
  assert.match(launched.text, /Session lancée : « Titre tronqué », id <id>/)
  const rows = h.db.select().from(agentRequests).where(eq(agentRequests.kind, 'start_session')).all()
  assert.equal(rows.length, 2, 'la ligne du lancement reste, pour la chaîne et la cadence')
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
  assert.deepEqual(h.gestures, [
    'interrupt busy',
    'interrupt busy',
    'steer busy Reprends la carte 3.',
    'steer busy Reprends la carte 3.',
  ])
})

test('un outil porté rend la main à son délai quand le service tarde, et à l abandon du client', async (t) => {
  const h = await harness(t)
  h.conversation('author')
  const tool = PORTED_TOOLS.find((entry) => entry.name === 'start_session')!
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
    secret: '',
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
  const tool = PORTED_TOOLS.find((entry) => entry.name === 'request_review')!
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
    secret: '',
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
  // asynchrones, aucun ne doit la tenir (ADR 0004). Et aucune ligne d'`agent_requests`,
  // que seul l'ancien `.mjs` écrit pour ces genres.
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

  // create_worktree : une branche neuve de chaque côté, puis un arbre qui existe déjà.
  const path = join(h.dir, 'worktrees', 'project', 'feat__mcp')
  const forget = () => {
    git(h.repo, 'worktree', 'remove', '--force', path)
    git(h.repo, 'branch', '-D', 'feat/mcp')
    h.db.delete(worktrees).run()
  }
  assert.match((await sameCall(author, 'list_worktrees', {})).text, /Aucun worktree/)
  assert.match((await sameCall(author, 'create_worktree', { branch: 'feat/mcp' }, forget)).text, /Branche neuve, partie de main/)
  assert.match((await sameCall(author, 'create_worktree', { branch: 'feat/mcp' })).text, /existait déjà/)
  await sameCall(author, 'create_worktree', { branch: ' ' })
  await sameCall(author, 'create_worktree', { branch: 'feat/autre', base: '--orphan' })
  assert.match((await sameCall(author, 'list_worktrees', {})).text, /`feat\/mcp`/)

  // register_action : une création de chaque côté, une modification, les refus du service.
  const dropNew = () => h.db.delete(projectActions).where(eq(projectActions.label, 'Tests')).run()
  const created = await sameCall(author, 'register_action', { label: 'Tests', kind: 'task', command: 'pnpm test' }, dropNew)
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

  // remove_action : supprimée d'un côté, remise pour l'autre.
  const current = h.db.select().from(projectActions).where(eq(projectActions.id, action.id)).get()!
  const restore = () => h.db.insert(projectActions).values(current).run()
  await sameCall(author, 'remove_action', { id: action.id }, restore)
  await sameCall(author, 'remove_action', { id: ' ' })
  assert.deepEqual(h.gestures, ['run', 'run', 'forget', 'forget'])

  // schedule_task : une tâche de chaque côté, puis les refus.
  const dropTasks = () => h.db.delete(scheduledTasks).run()
  const task = { name: 'Veille', prompt: 'Vérifie les versions des CLI.', cron: '0 9 * * 1' }
  assert.match((await sameCall(author, 'schedule_task', task, dropTasks)).text, /Veille/)
  await sameCall(author, 'schedule_task', { ...task, cron: undefined, every_minutes: 5 })
  await sameCall(author, 'schedule_task', { ...task, cron: undefined, on_demand: false })
  await sameCall(author, 'schedule_task', { ...task, name: ' ' })
  await sameCall(author, 'schedule_task', { ...task, prompt: 'x'.repeat(20001) })
  await sameCall(author, 'schedule_task', { ...task, check_script: 'x'.repeat(20001) })

  // Une mesure, pas une assertion : la machine des tests est partagée.
  t.diagnostic(`plus long blocage de la boucle pendant un appel servi : ${worst.ms} ms (${worst.name})`)
})
