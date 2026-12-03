import assert from 'node:assert/strict'
import { test } from 'node:test'
import { eq } from 'drizzle-orm'
import { agentRequests, conversations, users } from '@solera/db'
import type { Config } from '../src/config.js'
import { PORTED_TOOLS } from '../src/mcp/catalog.js'
import type { AgentRequests } from '../src/sessions/agent-requests.js'
import { harness, reviewer, sameCall, sameCatalog } from './mcp-side-by-side.js'
import { sessionScope } from './session-mcp-support.js'

/**
 * Les outils de session portés dans le serveur (#359, ADR 0004) rendent ce que rendait
 * l'ancien `.mjs` passé par `agent_requests`.
 */
test('outils de session portés : le même catalogue que l ancien serveur, portée par portée', async (t) => {
  const h = await harness(t)
  h.conversation('author')
  h.conversation('reviewer')
  h.conversation('free', { projectId: null })
  reviewer(h.db)

  const author = await sameCatalog(h.session(sessionScope({ projectId: 'project', conversationId: 'author', projectFiling: true, decisions: true })))
  assert.deepEqual(
    [...author].sort(),
    [
      'add_card_note', 'broadcast_session_message', 'create_project', 'edit_instructions', 'list_models', 'move_conversation',
      'notify_when_done', 'read_session_messages', 'rename_session', 'request_decision', 'request_review',
      'send_session_message', 'set_project_image', 'share_artifact', 'start_session', 'write_instructions',
    ],
  )
  const plain = await sameCatalog(h.session(sessionScope({ projectId: 'project', conversationId: 'author' })))
  const peers = ['add_card_note', 'broadcast_session_message', 'notify_when_done', 'read_session_messages', 'send_session_message']
  assert.deepEqual([...plain].sort(), [
    ...peers, 'edit_instructions', 'list_models', 'rename_session', 'request_review', 'set_project_image', 'share_artifact',
    'start_session', 'write_instructions',
  ].sort())
  const review = await sameCatalog(h.session(sessionScope({ projectId: 'project', conversationId: 'reviewer' })))
  assert.deepEqual([...review].sort(), [
    ...peers, 'edit_instructions', 'list_models', 'rename_session', 'set_project_image', 'share_artifact', 'start_session',
    'submit_review', 'write_instructions',
  ].sort())
  const free = await sameCatalog(h.session(sessionScope({ conversationId: 'free', projectFiling: true, decisions: true })))
  assert.deepEqual([...free].sort(), [
    'create_project', 'edit_instructions', 'move_conversation', 'rename_session', 'share_artifact', 'write_instructions',
  ])
  const global = await sameCatalog(h.global, 'global')
  assert.deepEqual([...global].sort(), ['interrupt_session', 'reply_session', 'send_session_message'])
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
