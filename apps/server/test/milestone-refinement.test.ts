import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import Fastify from 'fastify'
import multipart from '@fastify/multipart'
import { eq } from 'drizzle-orm'
import { agentRequests, cards, conversations, openDatabase, projects, runMigrations, users } from '@solera/db'
import {
  DEFAULT_CLAUDE_CONFIG,
  type AgentConfig,
  type CardDraft,
  type CardDto,
  type CardRefinementDto,
  type ConversationDto,
} from '@solera/protocol'
import { projectOverview } from '../src/agents/overview.js'
import { createDraftCards } from '../src/cards/drafts.js'
import type { AgentRegistry } from '../src/agents/registry.js'
import { AttachmentStore } from '../src/attachments/store.js'
import type { Config } from '../src/config.js'
import { Environments } from '../src/environments/environments.js'
import { EventLog } from '../src/events/event-log.js'
import { registerErrorHandler } from '../src/http/errors.js'
import { registerCardRoutes } from '../src/http/routes/cards.js'
import { registerConversationRoutes } from '../src/http/routes/conversations.js'
import type { SessionManager } from '../src/sessions/session-manager.js'
import type { WebhookService } from '../src/webhooks/service.js'

/**
 * La session de découpage d'une carte (#184) : une conversation `split` posée sur la
 * carte, que la carte compte parmi ses sessions (#474). Le mode de l'affinage et sa
 * lecture hors du fil sont retirés (#474).
 *
 * Aucun CLI ne tourne : l'envoi du premier message est une doublure qui le retient, et
 * les demandes de l'agent sont posées en base et dans le journal comme le daemon les
 * aurait posées.
 */
async function harness(t: TestContext, as: 'owner' | 'stranger' = 'owner') {
  const dir = await mkdtemp(join(tmpdir(), 'solera-milestone-refinement-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { db, sqlite } = openDatabase(join(dir, 'test.sqlite'))
  runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
  t.after(() => sqlite.close())

  for (const id of ['owner', 'stranger']) {
    db.insert(users).values({ id, username: id, displayName: id, passwordHash: '', createdAt: 1 }).run()
  }
  db.insert(projects)
    .values({ id: 'project', name: 'Test', workspacePath: dir, ownerId: 'owner', visibility: 'private', createdAt: 1 })
    .run()

  const card = (id: string, number: number, options: { parentId?: string } = {}) =>
    db.insert(cards)
      .values({
        id, projectId: 'project', number, title: `Carte ${number}`, column: 'todo', parentId: options.parentId ?? null,
        acceptedAt: 1, createdBy: 'owner', createdAt: 1, updatedAt: 1,
      })
      .run()
  const session = (
    id: string,
    splitCardId: string | null,
    options: { createdAt?: number; archivedAt?: number; status?: 'idle' | 'running' | 'awaiting_input'; purpose?: 'split' | null } = {},
  ) =>
    db.insert(conversations)
      .values({
        id, projectId: 'project', userId: 'owner', title: `Session ${id}`, agent: 'claude', cardId: null,
        purpose: options.purpose === undefined ? 'split' : options.purpose, splitCardId,
        config: JSON.stringify(DEFAULT_CLAUDE_CONFIG), status: options.status ?? 'idle',
        archivedAt: options.archivedAt ?? null, createdAt: options.createdAt ?? 1, updatedAt: options.createdAt ?? 1,
      })
      .run()

  const log = new EventLog(db)
  const sent: { conversationId: string; text: string }[] = []
  const sessions = {
    statusBus: new EventEmitter(),
    resolveDefaults: async (config: AgentConfig) => config,
    environments: new Environments(db),
    sendMessage: async (conversationId: string, _clientMessageId: string, text: string) => {
      sent.push({ conversationId, text })
    },
  } as unknown as SessionManager
  const registry = { adapter: () => ({ resolveDefaults: async (config: AgentConfig) => config }) } as unknown as AgentRegistry
  const ctx = { db, config: {} as Config }

  const app = Fastify()
  await app.register(multipart)
  app.addHook('preHandler', async (request) => {
    request.user = db.select().from(users).where(eq(users.id, as)).get()
  })
  registerErrorHandler(app)
  registerConversationRoutes(app, ctx, log, sessions, registry, { claim: () => {} } as unknown as AttachmentStore, {} as WebhookService)
  registerCardRoutes(app, ctx, new AttachmentStore(db, join(dir, 'attachments')))
  t.after(() => app.close())

  /** Une demande de l'agent déjà traitée par le daemon, et qui attend le clic. */
  const request = (conversationId: string, kind: 'propose_cards' | 'request_card_change', payload: unknown, settled = true) => {
    const id = randomUUID()
    db.insert(agentRequests)
      .values({
        id, projectId: 'project', conversationId, kind, payload: JSON.stringify(payload),
        createdAt: Date.now(), settledAt: settled ? Date.now() : null,
      })
      .run()
    return id
  }
  const createSession = (payload: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: '/api/projects/project/conversations',
      payload: { agent: 'claude', config: DEFAULT_CLAUDE_CONFIG, ...payload },
    })
  const cardOf = async (id: string): Promise<CardDto> =>
    ((await app.inject('/api/projects/project/cards')).json() as CardDto[]).find((card) => card.id === id)!
  const briefing = (conversationId: string, cardFiling = true) =>
    projectOverview(db, { projectId: 'project', conversationId, soleraMcp: true, cardFiling }) ?? ''

  return { app, db, log, sent, card, session, request, createSession, cardOf, briefing }
}

const DRAFT: CardDraft = {
  parent: { kind: 'new', title: 'Le chantier', description: '', dueAt: null },
  cards: [
    { key: 'a', title: 'Le serveur', description: '', after: [], blockedBy: [], related: [] },
    { key: 'b', title: 'Le web', description: '', after: ['a'], blockedBy: [], related: [] },
  ],
}

// --- Création -------------------------------------------------------------------------

test('un découpage ouvert sur une carte : session split posée sur elle, sans mode, premier message envoyé', async (t) => {
  const h = await harness(t)
  const milestone = randomUUID()
  h.card(milestone, 7)

  const text = '/prepare-card #7\n\nLe brief.'
  const response = await h.createSession({
    purpose: 'split', splitCardId: milestone,
    firstMessage: { clientMessageId: randomUUID(), text, attachmentIds: [], mentions: [], skills: [] },
  })
  assert.equal(response.statusCode, 201, response.body)
  const dto = response.json() as ConversationDto

  const row = h.db.select().from(conversations).where(eq(conversations.id, dto.id)).get()!
  // L'affinage et son mode sont retirés (#474) : la colonne ne reçoit plus que NULL.
  assert.deepEqual([row.purpose, row.splitCardId, row.cardId, row.splitMode], ['split', milestone, null, null])
  assert.deepEqual(h.sent, [{ conversationId: dto.id, text }])
  assert.deepEqual(dto.parentCard, { id: milestone, number: 7, title: 'Carte 7' })
})

// --- Consigne -------------------------------------------------------------------------

test('la consigne d’une session de préparation cite le skill, le cap et l’outil de question', async (t) => {
  const h = await harness(t)
  h.db.update(projects).set({ cap: 'Livrer la page projet v2 avant décembre.' }).run()
  h.card('milestone', 7)
  h.session('asks', 'milestone')

  const asks = h.briefing('asks')
  assert.match(asks, /prepare-card/)
  assert.match(asks, /#7 « Carte 7 »/)
  assert.match(asks, /Livrer la page projet v2 avant décembre\./)
  assert.match(asks, /outil de question/)
  assert.match(asks, /toutes à la fois/)
  assert.match(asks, /`parent: 7`/)
  assert.doesNotMatch(asks, /découpage direct|[Mm]ode \*\*/)
  // La consigne du découpage ordinaire fait finir le tour sur des questions en texte :
  // la page du jalon ne les verrait pas.
  assert.doesNotMatch(asks, /pose tes questions dans ta réponse/)
  assert.doesNotMatch(asks, /`link_card`/)
})

test('un ajout au jalon se range en nouvelles cartes, plus en sous-tâches (#185, #450)', async (t) => {
  const h = await harness(t)
  h.card('milestone', 7)
  h.session('refine', 'milestone')

  for (const briefing of [h.briefing('refine'), h.briefing('refine', false)]) {
    assert.match(briefing, /Ajout à la carte : … » se range en nouvelles étapes \(`propose_cards`, `blocked_by`/)
    assert.doesNotMatch(briefing, /subtasks|sous-tâche/)
  }
})

test('sans cap, la consigne d’affinage ne parle pas de cap ; le découpage d’une enfant garde la consigne ordinaire', async (t) => {
  const h = await harness(t)
  h.card('milestone', 7)
  h.card('plain', 8, { parentId: 'milestone' })
  h.session('refine', 'milestone')
  h.session('split', 'plain')

  assert.doesNotMatch(h.briefing('refine'), /[Cc]ap du projet/)
  const split = h.briefing('split')
  assert.match(split, /découper un chantier en cartes/)
  assert.doesNotMatch(split, /prepare-card/)
})

// --- CardDto.refinement ---------------------------------------------------------------

test('sans session d’affinage, la carte n’a pas d’affinage, et une session de travail n’en est pas une', async (t) => {
  const h = await harness(t)
  h.card('milestone', 7)
  h.session('worker', null, { purpose: null })
  h.db.update(conversations).set({ cardId: 'milestone' }).where(eq(conversations.id, 'worker')).run()

  assert.equal((await h.cardOf('milestone')).refinement, null)
})

test('l’affinage est la session split non archivée la plus récente de la carte', async (t) => {
  const h = await harness(t)
  h.card('milestone', 7)
  h.card('other', 8)
  h.session('old', 'milestone', { createdAt: 10 })
  h.session('recent', 'milestone', { createdAt: 20, status: 'running' })
  h.session('archived', 'milestone', { createdAt: 30, archivedAt: 31 })
  h.session('elsewhere', 'other', { createdAt: 40 })

  const refinement = (await h.cardOf('milestone')).refinement
  assert.deepEqual(refinement, {
    conversationId: 'recent', title: 'Session recent', status: 'running', createdAt: 20,
    draft: null, change: null,
  } satisfies CardRefinementDto)
  assert.equal((await h.cardOf('other')).refinement?.conversationId, 'elsewhere')
})

test('le brouillon et le changement en attente de la session sont comptés ; tranchés ou en échec, ils sortent', async (t) => {
  const h = await harness(t)
  h.card('milestone', 7)
  h.card('sibling', 9)
  h.session('refine', 'milestone')
  h.session('stranger-split', 'sibling')

  const draft = h.request('refine', 'propose_cards', { cards: [{ title: 'A' }, { title: 'B' }, { title: 'C' }] })
  const change = h.request('refine', 'request_card_change', { changes: [{ card: 9, reason: 'r', column: 'done' }] })
  // Une demande que le daemon n'a pas encore traitée, ou d'une autre session, ne compte pas.
  h.request('refine', 'propose_cards', { cards: [{ title: 'Z' }] }, false)
  h.request('stranger-split', 'propose_cards', { cards: [{ title: 'Y' }] })

  let refinement = (await h.cardOf('milestone')).refinement!
  assert.deepEqual(refinement.draft, { requestId: draft, count: 3 })
  assert.deepEqual(refinement.change, { requestId: change, count: 1 })

  h.db.update(agentRequests).set({ resolvedAt: Date.now() }).where(eq(agentRequests.id, draft)).run()
  h.db.update(agentRequests).set({ isError: true }).where(eq(agentRequests.id, change)).run()
  refinement = (await h.cardOf('milestone')).refinement!
  assert.equal(refinement.draft, null)
  assert.equal(refinement.change, null)
})

// --- CardDto.conversations (#474) ----------------------------------------------------

test('les sessions qui découpent une carte sont parmi ses sessions ; une session ordinaire sans carte n’y est pas', async (t) => {
  const h = await harness(t)
  h.card('milestone', 7)
  h.session('refine', 'milestone', { createdAt: 10 })
  h.session('archived', 'milestone', { createdAt: 20, archivedAt: 21 })
  h.session('plain', null, { purpose: null })
  h.db.update(conversations).set({ splitCardId: 'milestone' }).where(eq(conversations.id, 'plain')).run()

  const sessions = (await h.cardOf('milestone')).conversations
  assert.deepEqual(sessions.map((entry) => [entry.id, entry.archivedAt, entry.split]), [['refine', null, true], ['archived', 21, true]])
  // Une session de travail sur la carte n'est pas un découpage.
  h.session('worker', null, { purpose: null })
  h.db.update(conversations).set({ cardId: 'milestone' }).where(eq(conversations.id, 'worker')).run()
  assert.equal((await h.cardOf('milestone')).conversations.find((entry) => entry.id === 'worker')?.split, false)
})

test('un découpage parti de rien devient celui de sa parente neuve, et figure parmi ses sessions', async (t) => {
  const h = await harness(t)
  h.session('split', null)
  h.session('worker', null, { purpose: null })

  const { parent } = createDraftCards(h.db, { projectId: 'project', userId: 'owner', conversationId: 'split', draft: DRAFT })
  assert.ok(parent)
  const row = h.db.select().from(conversations).where(eq(conversations.id, 'split')).get()!
  assert.equal(row.splitCardId, parent.cardId)
  const created = await h.cardOf(parent.cardId)
  assert.deepEqual(created.conversations.map((entry) => entry.id), ['split'])
  assert.equal(created.refinement?.conversationId, 'split')

  // Une session qui n'est pas un découpage ne devient pas celui de la carte qu'elle crée.
  const other = createDraftCards(h.db, { projectId: 'project', userId: 'owner', conversationId: 'worker', draft: DRAFT })
  assert.equal(h.db.select().from(conversations).where(eq(conversations.id, 'worker')).get()!.splitCardId, null)
  assert.deepEqual((await h.cardOf(other.parent!.cardId)).conversations, [])
})

// --- ConversationDto.parentCard -------------------------------------------------------

test('la carte mère d’une session d’affinage est la carte qu’elle affine, dans les listes et la route d’un fil', async (t) => {
  const h = await harness(t)
  h.card('milestone', 7)
  h.session('refine', 'milestone')

  const expected = { id: 'milestone', number: 7, title: 'Carte 7' }
  for (const url of ['/api/conversations', '/api/projects/project/conversations']) {
    const listed = (await h.app.inject(url)).json() as ConversationDto[]
    assert.deepEqual(listed.find((dto) => dto.id === 'refine')?.parentCard, expected, url)
  }
  const one = (await h.app.inject('/api/conversations/refine')).json() as ConversationDto
  assert.deepEqual(one.parentCard, expected)
  assert.equal(one.card, null)
})

test('sans drapeau (#449), un découpage parti de n’importe quelle carte l’a pour carte mère', async (t) => {
  const h = await harness(t)
  h.card('top', 7)
  h.card('plain', 8, { parentId: 'top' })
  h.session('split', 'plain')

  const expected = { id: 'plain', number: 8, title: 'Carte 8' }
  for (const url of ['/api/conversations', '/api/projects/project/conversations']) {
    const listed = (await h.app.inject(url)).json() as ConversationDto[]
    assert.deepEqual(listed.find((dto) => dto.id === 'split')?.parentCard, expected, url)
  }
  assert.deepEqual(((await h.app.inject('/api/conversations/split')).json() as ConversationDto).parentCard, expected)
})
