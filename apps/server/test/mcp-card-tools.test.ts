import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { asc, eq } from 'drizzle-orm'
import {
  agentRequests,
  cardBlocks,
  cardMoves,
  cardNotes,
  cardRefs,
  cardRelations,
  cardReviews,
  cardRunCards,
  cardRuns,
  cards,
  conversations,
  openDatabase,
  projects,
  runMigrations,
  users,
} from '@solera/db'
import { DEFAULT_CLAUDE_CONFIG } from '@solera/protocol'
import type { McpSessionScope } from '../src/agents/mcp-builtin.js'
import { McpSessionTokens } from '../src/agents/mcp-session-tokens.js'
import type { AgentRegistry } from '../src/agents/registry.js'
import { CARD_TOOLS, createCardTool, proposeCardsTool } from '../src/cards/mcp-tools.js'
import type { Config } from '../src/config.js'
import { EventLog } from '../src/events/event-log.js'
import { MCP_TOOLS } from '../src/mcp/catalog.js'
import { listed } from '../src/mcp/tools.js'
import { AgentRequests } from '../src/sessions/agent-requests.js'
import type { SessionManager } from '../src/sessions/session-manager.js'
import { mcpApp, mcpClient, sessionScope, type ListedTool } from './session-mcp-support.js'
import { vocabulary463 } from './mcp-legacy-responses.js'

/**
 * Les outils de cartes portés dans le serveur (#360, ADR 0004) rendent ce que rendait
 * l'ancien `.mjs` passé par `agent_requests`. Ses définitions en sont retirées : la
 * fixture garde ce qu'il annonçait, ce qu'il répondait et l'état du board après chaque
 * appel, capturés sur la même suite d'appels avant le retrait.
 *
 * Depuis #366, `update_cards` reprend `move_card`, `append_card_description` et
 * `request_card_change` : leurs appels se rejouent sous la forme nouvelle, le board doit
 * rester le même, et les textes qui ont changé s'attendent ici.
 *
 * Depuis #450, les cases ne sont plus des sous-tâches : `edit_subtasks` et
 * `promote_subtask` ne se rejouent plus, et le board se compare sans ce qu'ils avaient
 * écrit (`withoutSubtasks`).
 */

interface Result {
  text: string
  isError: boolean
}

interface Legacy {
  tools: ListedTool[]
  offered: Record<'author' | 'plain' | 'free', string[]>
  steps: { call: [string, object, string]; result: Result; board: unknown }[]
}

const legacy = JSON.parse(
  await readFile(fileURLToPath(new URL('./fixtures/mcp-card-tools-legacy.json', import.meta.url)), 'utf8'),
) as Legacy

const NAMES = new Set(CARD_TOOLS.map((tool) => tool.name))
/** Les outils de cartes que `tools/list` annonce : `write_cards` seul, les anciens restent appelables (#769). */
const OFFERED = new Set(['write_cards'])
/** Les seules lignes d'`agent_requests` qui survivent à l'appel : celles qui attendent un clic. */
const AWAITS_CLICK = ['request_card_change', 'propose_cards']

async function harness(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'solera-mcp-card-tools-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'test.sqlite')
  const { db, sqlite } = openDatabase(dbPath)
  runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
  t.after(() => sqlite.close())

  db.insert(users).values({ id: 'owner', username: 'owner', displayName: 'Owner', passwordHash: '', createdAt: 1 }).run()
  db.insert(projects).values({ id: 'project', name: 'Projet', workspacePath: dir, ownerId: 'owner', visibility: 'private', instructionsMode: 'solera', createdAt: 1 }).run()
  const card = (number: number, values: Partial<typeof cards.$inferInsert> = {}) =>
    db.insert(cards).values({
      id: `card-${number}`, projectId: 'project', number, title: `Carte ${number}`, column: 'todo', position: number,
      createdBy: 'owner', createdAt: 1, updatedAt: 1, acceptedAt: 1, ...values,
    } as typeof cards.$inferInsert).run()
  card(1, { column: 'in_progress', description: 'Le travail.\n\n## Sous-tâches\n\n- [ ] Écrire\n- [ ] Tester\n- [ ] Un gros morceau' })
  card(2)
  card(3)
  const conversation = (id: string, values: Partial<typeof conversations.$inferInsert> = {}) =>
    db.insert(conversations).values({
      id, projectId: 'project', userId: 'owner', title: `Session ${id}`, agent: 'claude',
      config: JSON.stringify({ ...DEFAULT_CLAUDE_CONFIG, cardFiling: true, proposeCards: true }), status: 'idle',
      createdAt: 1, updatedAt: Date.now(), ...values,
    }).run()
  conversation('author', { cardId: 'card-1' })
  conversation('loose')
  conversation('free', { projectId: null })

  const sessions = { statusBus: { emit() {} } } as unknown as SessionManager
  const config = { paths: { worktrees: join(dir, 'worktrees') }, mcp: { decisions: false, cardFiling: true } } as unknown as Config
  const requests = new AgentRequests({ db, config }, sessions, {} as AgentRegistry, new EventLog(db))
  const tokens = new McpSessionTokens()
  const { app } = await mcpApp(t, db, dbPath, tokens, MCP_TOOLS, { agentRequests: requests })

  const served = (scope: McpSessionScope) => {
    const client = mcpClient(app, tokens.issue(scope.conversationId, scope))
    return {
      tools: client.tools,
      call: async (name: string, args: object): Promise<Result> => {
        const result = await client.call(name, args)
        return { text: result.text, isError: result.isError === true }
      },
    }
  }

  /** Ce que les outils ont écrit, sans ce qui change d'un tirage à l'autre. */
  const board = () => {
    const rows = db.select().from(cards).orderBy(asc(cards.number)).all()
    const number = (id: string | null) => (id === null ? null : `#${rows.find((row) => row.id === id)?.number}`)
    return {
      cards: rows.map((row) => ({
        number: row.number, title: row.title, column: row.column, parent: number(row.parentId), description: row.description.replace(/\d{4}-\d{2}-\d{2}/g, '<date>'),
      })),
      blocks: db.select().from(cardBlocks).all().map((row) => `${number(row.sourceId)}>${number(row.targetId)}`).sort(),
      relations: db.select().from(cardRelations).all().map((row) => `${number(row.sourceId)} ${row.kind} ${number(row.targetId)}`).sort(),
      links: db.select().from(conversations).orderBy(asc(conversations.id)).all().map((row) => `${row.id}:${number(row.cardId)}`),
      awaiting: db.select().from(agentRequests).all().filter((row) => AWAITS_CLICK.includes(row.kind)).map((row) => `${row.kind}:${row.isError}`).sort(),
    }
  }

  return { db, served, board }
}

/** Les outils de cartes fondus par #366, et celui qui les reprend. */
const MERGED_INTO: Record<string, string> = {
  move_card: 'write_cards',
  append_card_description: 'write_cards',
  request_card_change: 'write_cards',
  update_cards: 'write_cards',
  create_card: 'write_cards',
  link_card: 'write_cards',
  relate_cards: 'write_cards',
  propose_cards: 'write_cards',
}

/** Les gestes retirés avec les cases (#450), sautés au rejeu. */
const RETIRED = new Set(['edit_subtasks', 'promote_subtask'])

/** La carte que `promote_subtask` créait dans la fixture, et qui n'existe donc plus. */
const PROMOTED = '#5'

type Board = {
  cards: { number: number; title: string; column: string; parent: string | null; description: string }[]
  blocks: string[]
  relations: string[]
  links: string[]
  awaiting: string[]
}

/** Une description sans ses cases ni leur section : ce que les gestes retirés écrivaient. */
const withoutCases = (text: string) =>
  text
    .split('\n')
    .filter((line) => !/^\s*[-*+]\s+\[[ xX]\]/.test(line) && line.trim() !== '## Sous-tâches')
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

/** Un board sans ce que les gestes retirés y avaient mis : les cases, et la carte promue. */
function withoutSubtasks(board: Board): Board {
  return {
    ...board,
    cards: board.cards.filter((card) => `#${card.number}` !== PROMOTED).map((card) => ({ ...card, description: withoutCases(card.description) })),
    blocks: board.blocks.filter((link) => !link.split('>').includes(PROMOTED)),
  }
}

/**
 * Les réponses qui ont changé avec #366, par rang dans la fixture : le board, lui, reste
 * celui de l'ancien serveur.
 */
const REWORDED_STEPS: Record<number, Result> = {
  // Terminé sur sa carte : c'est une demande, et une demande veut une raison.
  2: {
    text: "Le champ `reason` est requis pour #1 : ce changement attend le clic d'une personne. Dis ce que tu as constaté, en une phrase. Une demande sans raison n'est pas une proposition.",
    isError: true,
  },
  // Les sous-tâches de `create_card` sont retirées avec les cases (#450).
  3: {
    text: 'Carte #4 « Bug croisé » créée dans « à faire » (enfant de #1, bloque #3). Pour la faire traiter tout de suite : start_session avec card=4.',
    isError: false,
  },
  6: { text: 'Le champ `append_description` est vide.', isError: true },
  12: {
    text: "#3 « Carte 3 » est désormais doublon de #2 « Carte 2 ». La fiche de #3 propose de l'abandonner ; c'est un clic de l'utilisateur, ou une demande par update_cards.",
    isError: false,
  },
  21: { text: 'Le paramètre `changes` est requis : au moins une carte, et ce qu’il faut y changer.', isError: true },
  22: { text: 'Colonne inconnue pour #2 : todo, in_progress, review, done, abandoned, to_clarify.', isError: true },
  23: {
    text: "Le champ `reason` est requis pour #2 : ce changement attend le clic d'une personne. Dis ce que tu as constaté, en une phrase. Une demande sans raison n'est pas une proposition.",
    isError: true,
  },
  24: { text: 'Trop de cartes à la fois (21, 20 au plus). Garde ce qui se décide ensemble.', isError: true },
}

/** Un appel de l'ancien serveur, tel qu'il s'écrit depuis la fusion des outils de cartes (#366). */
function translated(name: string, args: Record<string, unknown>): [string, object] {
  switch (name) {
    case 'move_card':
      return ['update_cards', { changes: [args] }]
    case 'append_card_description':
      return ['update_cards', { changes: [{ append_description: args.text }] }]
    case 'request_card_change':
      return ['update_cards', args]
    case 'create_card': {
      const { subtasks: _subtasks, ...rest } = args
      return ['create_card', rest]
    }
    case 'propose_cards':
      return ['propose_cards', { ...args, cards: (args.cards as Record<string, unknown>[]).map(({ subtasks: _subtasks, ...card }) => card) }]
    default:
      return [name, args]
  }
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g
const masked = (result: Result) => ({ ...result, text: result.text.replace(UUID, '<id>') })

const scopes: Record<string, McpSessionScope> = {
  author: sessionScope({ projectId: 'project', conversationId: 'author', cardFiling: true, proposeCards: true }),
  plain: sessionScope({ projectId: 'project', conversationId: 'author' }),
  free: sessionScope({ conversationId: 'free', cardFiling: true, proposeCards: true }),
  loose: sessionScope({ projectId: 'project', conversationId: 'loose' }),
}

test('write_cards : l\'ordre de la liste est tenu, une ligne entre deux update les sépare', async (t) => {
  const h = await harness(t)
  const author = h.served(scopes.author!)
  const result = await author.call('write_cards', {
    changes: [
      { type: 'update', column: 'review', reason: 'PR ouverte.' },
      { type: 'note', body: 'Entre deux.' },
      { type: 'update', card: 2, column: 'done', reason: 'Fusionnée.' },
    ],
  })
  assert.match(result.text, /^1\. update : /m)
  assert.match(result.text, /^2\. note : /m)
  assert.match(result.text, /^3\. update : /m)
  // Une note en erreur au milieu : l'update d'après n'est pas appliqué, et le message dit vrai.
  const before = h.board()
  const refused = await author.call('write_cards', {
    changes: [{ type: 'note', body: ' ' }, { type: 'update', card: 2, column: 'done', reason: 'Jamais.' }],
  })
  assert.equal(refused.isError, true)
  assert.match(refused.text, /pas été appliqués/)
  assert.deepEqual(h.board().awaiting, before.awaiting)
})

test('outils de cartes portés : le même catalogue que l ancien serveur, portée par portée', async (t) => {
  const h = await harness(t)
  const cardTools = (tools: ListedTool[]) => tools.filter((tool) => OFFERED.has(tool.name)).sort((a, b) => a.name.localeCompare(b.name))
  // Les mêmes portées, les outils fondus remplacés par celui qui les reprend.
  for (const [scope, names] of Object.entries(legacy.offered)) {
    const expected = [...new Set(names.filter((name) => !RETIRED.has(name)).map((name) => MERGED_INTO[name] ?? name))].sort()
    assert.deepEqual(cardTools(await h.served(scopes[scope]!).tools()).map((tool) => tool.name), expected, scope)
  }
  // `write_cards` s'offre sans la famille cardFiling : c'est la demande qui la requiert.
  assert.ok((await h.served(scopes.plain!).tools()).some((tool) => tool.name === 'write_cards'))
  // Les anciens outils ne sont plus annoncés, mais restent appelables (#769).
  const names = (await h.served(scopes.author!).tools()).map((tool) => tool.name)
  for (const name of ['update_cards', 'create_card', 'link_card', 'relate_cards', 'propose_cards']) assert.ok(!names.includes(name), name)
  // `propose_cards` : les mêmes cartes, sans sous-tâches (#450) ; la parente neuve n'est plus un jalon (#453).
  const legacyPropose = legacy.tools.find((tool) => tool.name === 'propose_cards')!
  const propose = listed(proposeCardsTool)
  const properties = (tool: ListedTool) => Object.keys(tool.inputSchema.properties).sort()
  assert.deepEqual(properties(propose), properties(legacyPropose).map((name) => (name === 'milestone' ? 'new_parent' : name)).sort())
  const cardFields = (tool: ListedTool) => Object.keys((tool.inputSchema.properties.cards as { items: { properties: object } }).items.properties).sort()
  assert.deepEqual(cardFields(propose), cardFields(legacyPropose).filter((name) => name !== 'subtasks'))
  assert.doesNotMatch(JSON.stringify(propose), /jalon|milestone/)
  const served = cardTools(await h.served(scopes.author!).tools())
  for (const tool of served) {
    assert.doesNotMatch(tool.description, /\b(move_card|edit_subtasks|append_card_description|request_card_change|promote_subtask|from_subtask)\b/, tool.name)
    assert.doesNotMatch(JSON.stringify(tool.inputSchema), /subtask/, tool.name)
  }
  const create = listed(createCardTool)
  assert.deepEqual(create.inputSchema.required ?? [], ['title'])
})

test('write_cards : une liste typée, une ligne de réponse par changement, les droits du code', async (t) => {
  const h = await harness(t)
  const author = h.served(scopes.author!)
  const result = await author.call('write_cards', {
    changes: [
      { type: 'create', title: 'Dette repérée', description: 'Un bug croisé.' },
      { type: 'note', body: 'Essayé X.' },
      { type: 'update', column: 'done', reason: 'Fini.' },
    ],
  })
  assert.match(result.text, /^1\. create : /m)
  assert.match(result.text, /^2\. note : /m)
  assert.match(result.text, /^3\. update : /m)
  // Une ligne refusée arrête la suite, et le dit.
  const refused = await author.call('write_cards', { changes: [{ type: 'note', body: ' ' }, { type: 'create', title: 'Jamais' }] })
  assert.equal(refused.isError, true)
  assert.match(refused.text, /pas été appliqués/)
  // Un type inconnu est refusé par le schéma.
  assert.equal((await author.call('write_cards', { changes: [{ type: 'nope' }] })).isError, true)
})

test('write_cards : les changements s’appliquent dans l’ordre, un `update` ne passe pas devant une note', async (t) => {
  const h = await harness(t)
  const author = h.served(scopes.author!)
  const result = await author.call('write_cards', {
    changes: [
      { type: 'update', column: 'review' },
      { type: 'note', body: ' ' },
      { type: 'update', column: 'in_progress' },
    ],
  })
  assert.equal(result.isError, true)
  assert.match(result.text, /^1\. update : /m)
  assert.match(result.text, /pas été appliqués/)
  assert.doesNotMatch(result.text, /^3\. update/m)
})

test('outils de cartes portés : les mêmes réponses et les mêmes écritures que par agent_requests', async (t) => {
  const h = await harness(t)
  for (const [index, { call: [legacyName, legacyArgs, scope], result, board }] of legacy.steps.entries()) {
    if (RETIRED.has(legacyName)) continue
    const [name, args] = translated(legacyName, legacyArgs as Record<string, unknown>)
    const label = `${name} ${JSON.stringify(args)}`
    assert.deepEqual(masked(await h.served(scopes[scope]!).call(name, args)), REWORDED_STEPS[index] ?? { ...result, text: vocabulary463(result.text) }, label)
    assert.deepEqual(withoutSubtasks(h.board()), withoutSubtasks(board as Board), label)
  }
})

test('update_cards : un geste sur sa carte et une demande sur une autre, dans le même appel', async (t) => {
  const h = await harness(t)
  const author = h.served(scopes.author!)
  const result = await author.call('update_cards', {
    changes: [
      { column: 'review', reason: 'PR #34 ouverte' },
      { card: 2, column: 'done', reason: 'Fusionnée avec la #1.' },
    ],
  })
  assert.equal(result.isError, false, result.text)
  // La demande d'abord : ses refus arrêtent tout avant le premier geste.
  const lines = result.text.split('\n')
  const [filed, moved] = [lines[0], lines.at(-1)]
  assert.equal(moved, 'Carte #1 « Carte 1 » passée de « en cours » à « à vérifier ». Une note sur la carte le dit.')
  assert.equal(filed, 'Demande déposée pour #2 : vers « terminé ».')
  const board = h.board()
  assert.deepEqual(board.cards.slice(0, 2).map((card) => `#${card.number}:${card.column}`), ['#1:review', '#2:todo'])
  assert.deepEqual(board.awaiting, ['request_card_change:false'])
  const row = h.db.select().from(agentRequests).all().find((request) => request.kind === 'request_card_change')!
  // En attente du clic : ni accordée, ni tranchée.
  assert.equal(row.acceptedAt, null)
  assert.equal(row.resolvedAt, null)
  assert.deepEqual(JSON.parse(row.payload), { changes: [{ column: 'done', card: 2, reason: 'Fusionnée avec la #1.' }] })
})

test('update_cards : une demande refusée ne laisse rien appliquer, geste de sa carte compris', async (t) => {
  const h = await harness(t)
  const unchanged = h.board()

  // Sans raison, la demande est refusée avant le premier geste.
  const noReason = await h.served(scopes.author!).call('update_cards', {
    changes: [{ column: 'review', append_description: 'Une précision.' }, { card: 2, column: 'done' }],
  })
  assert.equal(noReason.isError, true)
  assert.match(noReason.text, /^Le champ `reason` est requis pour #2/)
  assert.deepEqual(h.board(), unchanged)

  // Sans la famille cardFiling, de même : la demande n'a pas lieu, le geste non plus.
  const noFiling = await h.served(scopes.plain!).call('update_cards', {
    changes: [{ column: 'review' }, { card: 2, column: 'done', reason: 'Fusionnée.' }],
  })
  assert.equal(noFiling.isError, true)
  assert.match(noFiling.text, /ne peut pas proposer de changement sur #2 .* Rien n'a été changé\.$/)
  assert.deepEqual(h.board(), unchanged)
  assert.equal(h.db.select().from(agentRequests).all().length, 0)

  // Une demande refusée par le service (une autre attend déjà) : ni la demande, ni
  // le geste sur sa carte, et rien de sa description ajouté deux fois si l'agent relance.
  const author = h.served(scopes.author!)
  const first = await author.call('update_cards', { changes: [{ card: 2, column: 'done', reason: 'Fusionnée.' }] })
  assert.equal(first.isError, false, first.text)
  const waiting = h.board()
  const pending = await author.call('update_cards', {
    changes: [{ column: 'review', append_description: 'Relire.' }, { card: 3, column: 'abandoned', reason: 'Sans objet.' }],
  })
  assert.equal(pending.isError, true)
  assert.match(pending.text, /déjà une proposition de changement de carte en attente.* Rien n’a été changé\.$/)
  // Le refus reste tracé, tranché ; seule la première demande attend.
  assert.deepEqual(h.board().cards, waiting.cards)
  assert.deepEqual(h.board().awaiting.filter((row) => row.endsWith(':false')), ['request_card_change:false'])

  // Un geste invalide sur sa carte (une précision trop longue) : la demande n'est pas déposée.
  const unknown = await h.served(scopes.plain!).call('update_cards', { changes: [{ column: 'review', append_description: 'x'.repeat(5000) }] })
  assert.equal(unknown.isError, true)
  assert.match(unknown.text, /^Ajout trop long/)
  assert.deepEqual(h.board().cards, waiting.cards)

  // La même carte deux fois : refusée, plutôt que deux déplacements à la suite.
  const twice = await author.call('update_cards', { changes: [{ column: 'review' }, { card: 1, append_description: 'Relire.' }] })
  assert.equal(twice.isError, true)
  assert.match(twice.text, /^La carte #1 apparaît deux fois/)
  assert.deepEqual(h.board().cards, waiting.cards)
  h.db.delete(agentRequests).run()

  // Seule sur sa carte, la même session range sans la famille.
  const own = await h.served(scopes.plain!).call('update_cards', { changes: [{ column: 'review' }] })
  assert.equal(own.isError, false, own.text)
  assert.equal(h.board().cards[0]!.column, 'review')
})

test('create_card : sans `from_subtask` ni `subtasks`, une étape est une carte enfant (#450)', async (t) => {
  const h = await harness(t)
  const author = h.served(scopes.author!)
  const before = h.board()
  const refused = await author.call('create_card', { from_subtask: 'Tester' })
  assert.equal(refused.isError, true)
  assert.deepEqual(h.board(), before)

  const child = await author.call('create_card', { title: 'Tester', parent: 1 })
  assert.equal(child.isError, false, child.text)
  assert.match(child.text, /^Carte #4 « Tester » créée dans « à faire » \(enfant de #1\)/)
  // La description de la carte mère ne bouge pas : l'étape vit dans sa propre carte.
  assert.equal(h.board().cards[0]!.description, before.cards[0]!.description)
})

test('update_cards : la session mère range seule, jusqu’à « terminé », une étape sans session (#451)', async (t) => {
  const h = await harness(t)
  const card = (number: number, values: Partial<typeof cards.$inferInsert>) =>
    h.db.insert(cards).values({
      id: `card-${number}`, projectId: 'project', number, title: `Étape ${number}`, column: 'todo', position: number,
      createdBy: 'owner', createdAt: 1, updatedAt: 1, acceptedAt: 1, ...values,
    } as typeof cards.$inferInsert).run()
  card(10, { parentId: 'card-1' })
  card(11, { parentId: 'card-10' })
  card(12, { parentId: 'card-1' })
  h.db.insert(conversations).values({
    id: 'step-12', projectId: 'project', userId: 'owner', title: 'Étape 12', agent: 'claude',
    config: JSON.stringify(DEFAULT_CLAUDE_CONFIG), status: 'idle', cardId: 'card-12', createdAt: 1, updatedAt: 1,
  }).run()
  const author = h.served(scopes.author!)
  const columns = () => Object.fromEntries(h.board().cards.map((row) => [row.number, row.column]))

  // Une petite-fille sans session se termine sans raison ni clic ; celle qui a sa session
  // reste une demande.
  const result = await author.call('update_cards', {
    changes: [{ card: 11, column: 'done' }, { card: 12, column: 'done', reason: 'Faite dans la mère.' }],
  })
  assert.equal(result.isError, false, result.text)
  const lines = result.text.split('\n')
  assert.equal(lines[0], 'Demande déposée pour #12 : vers « terminé ».')
  assert.equal(lines.at(-1), 'Étape #11 « Étape 11 » passée de « à faire » à « terminé ». Une note sur l\'étape le dit.')
  // La sous-mère de l'étape suit, par la colonne déduite.
  assert.deepEqual([columns()[11], columns()[10], columns()[12], columns()[1]], ['done', 'in_progress', 'todo', 'in_progress'])
  assert.deepEqual(h.board().awaiting, ['request_card_change:false'])
  const move = h.db.select().from(cardMoves).all().find((row) => row.cardId === 'card-11')
  assert.equal(move?.conversationId, 'author')
  const note = h.db.select().from(cardNotes).all().find((row) => row.cardId === 'card-11')
  assert.equal(note?.body, 'Terminée par la session de sa carte mère.')

  // Une étape qui a ses propres sous-cartes, ou « abandonné », restent des demandes : sans
  // raison, refusées.
  for (const change of [{ card: 10, column: 'done' }, { card: 11, column: 'abandoned' }]) {
    const refused = await author.call('update_cards', { changes: [change] })
    assert.equal(refused.isError, true)
    assert.match(refused.text, /^Le champ `reason` est requis/)
  }

  // Le geste direct revérifie : pas une carte hors de l'arbre, ni une étape en lancement.
  const requests = new AgentRequests(
    { db: h.db, config: { mcp: {} } as unknown as Config },
    { statusBus: { emit() {} } } as unknown as SessionManager,
    {} as AgentRegistry,
    new EventLog(h.db),
  )
  const step = (card: number, column = 'done') =>
    requests.perform({ conversationId: 'author', projectId: 'project', userId: null }, 'move_step_card', { card, column })
  const outside = await step(2)
  assert.equal(outside.isError, true)
  assert.match(outside.text, /#2 n'est pas une étape de ta carte/)
  card(13, { parentId: 'card-1' })
  h.db.insert(cardRuns).values({
    id: 'run', projectId: 'project', cardId: 'card-1', state: 'running', mode: 'auto', concurrency: 1, config: '{}',
    startedBy: 'owner', createdAt: 1, updatedAt: 1,
  } as typeof cardRuns.$inferInsert).run()
  h.db.insert(cardRunCards).values({ runId: 'run', cardId: 'card-13', launch: 'launching', updatedAt: 1 } as typeof cardRunCards.$inferInsert).run()
  const launching = await step(13)
  assert.equal(launching.isError, true)
  assert.match(launching.text, /en train d'être lancée/)
  assert.equal(columns()[13], 'todo')

  // Une étape encore en file dans le pilotage n'en sort que terminée : « en cours », le
  // pilotage la lancerait quand même (#468). `update_cards` le propose donc par un clic.
  card(14, { parentId: 'card-1' })
  h.db.insert(cardRunCards).values({ runId: 'run', cardId: 'card-14', launch: 'queued', updatedAt: 1 } as typeof cardRunCards.$inferInsert).run()
  const queued = await step(14, 'in_progress')
  assert.equal(queued.isError, true)
  assert.match(queued.text, /attend son tour dans le pilotage/)
  const proposed = await author.call('update_cards', { changes: [{ card: 14, column: 'in_progress' }] })
  assert.match(proposed.text, /^Le champ `reason` est requis/)
  assert.equal((await step(14)).isError, false)
  assert.equal(columns()[14], 'done')

  // Une étape « à préciser » se termine, mais la réponse et la note le disent.
  card(15, { parentId: 'card-1', toClarifySince: 1 })
  const clarifying = await author.call('update_cards', { changes: [{ card: 15, column: 'done' }] })
  assert.equal(clarifying.isError, false, clarifying.text)
  assert.match(clarifying.text, /Elle était « à préciser » : ses questions restaient sans réponse\./)
  const clarifyingNote = h.db.select().from(cardNotes).all().find((row) => row.cardId === 'card-15')
  assert.match(clarifyingNote?.body ?? '', /Elle était « à préciser »/)

  // La session qui relit la PR de la mère y est rattachée sans la traiter : elle ne range
  // pas ses étapes (#468).
  card(16, { parentId: 'card-1' })
  h.db.insert(conversations).values({
    id: 'reviewer', projectId: 'project', userId: 'owner', title: 'Revue', agent: 'claude',
    config: JSON.stringify(DEFAULT_CLAUDE_CONFIG), status: 'idle', cardId: 'card-1', createdAt: 1, updatedAt: 1,
  }).run()
  h.db.insert(cardReviews).values({
    id: 'review', projectId: 'project', cardId: 'card-1', authorConversationId: 'author', reviewerConversationId: 'reviewer',
    prNumber: 1, prUrl: 'https://example.test/pr/1', branch: 'feat/mere', base: 'main', headSha: 'abc', createdAt: 1, updatedAt: 1,
  }).run()
  const byReviewer = await requests.perform({ conversationId: 'reviewer', projectId: 'project', userId: null }, 'move_step_card', { card: 16, column: 'done' })
  assert.equal(byReviewer.isError, true)
  assert.match(byReviewer.text, /Une session de revue ne range pas les étapes/)
  // Et elle ne fait pas de 16 une étape « qui a sa session » pour la mère.
  assert.equal((await step(16)).isError, false)
})

test('update_cards : titre et description de sa carte se réécrivent tant qu’elle est « à préciser » (#453)', async (t) => {
  const h = await harness(t)
  const author = h.served(scopes.author!)
  const before = h.board()

  // En cours : refusé, et rien d'autre n'est appliqué.
  const early = await author.call('update_cards', { changes: [{ title: 'Neuf', column: 'review' }] })
  assert.equal(early.isError, true)
  assert.match(early.text, /ne se réécrivent que tant qu'elle est « à préciser »/)
  assert.deepEqual(h.board(), before)
  // Ni sur une autre carte, ni avec un ajout dans la même ligne.
  assert.match((await author.call('update_cards', { changes: [{ card: 2, title: 'x' }] })).text, /que sur ta carte/)
  assert.match((await author.call('update_cards', { changes: [{ description: 'x', append_description: 'y' }] })).text, /pas les deux/)

  h.db.update(cards).set({ column: 'todo', toClarifySince: 1 }).where(eq(cards.id, 'card-1')).run()
  const rewritten = await author.call('update_cards', {
    changes: [{ title: 'Le vrai travail', description: 'Ce qui est décidé, voir #2.', column: 'todo' }],
  })
  assert.equal(rewritten.isError, false, rewritten.text)
  assert.match(rewritten.text, /#1 réécrite : « Le vrai travail »/)
  const row = h.board().cards[0]!
  assert.deepEqual([row.title, row.description, row.column], ['Le vrai travail', 'Ce qui est décidé, voir #2.', 'todo'])
  const note = h.db.select().from(cardNotes).all().find((n) => n.cardId === 'card-1' && n.body.startsWith('Carte réécrite'))!
  assert.match(note.body, /Ancien titre : « Carte 1 »/)
  assert.match(note.body, /> Le travail\./)
  assert.equal(h.db.select().from(cardRefs).all().some((ref) => ref.sourceId === 'card-1' && ref.targetId === 'card-2'), true)
})

test('update_cards : une session de découpage sans carte prépare celle d’où elle part (#453)', async (t) => {
  const h = await harness(t)
  h.db.insert(cards).values({
    id: 'card-20', projectId: 'project', number: 20, title: 'Idée floue', column: 'todo', position: 20,
    createdBy: 'owner', createdAt: 1, updatedAt: 1, acceptedAt: 1, description: 'Vite écrit.',
  } as typeof cards.$inferInsert).run()
  h.db.insert(cards).values({
    id: 'card-21', projectId: 'project', number: 21, title: 'Étape', column: 'todo', position: 21, parentId: 'card-20',
    createdBy: 'owner', createdAt: 1, updatedAt: 1, acceptedAt: 1,
  } as typeof cards.$inferInsert).run()
  h.db.insert(conversations).values({
    id: 'prep', projectId: 'project', userId: 'owner', title: 'Préparer #20', agent: 'claude',
    config: JSON.stringify({ ...DEFAULT_CLAUDE_CONFIG, cardFiling: true }), status: 'idle',
    purpose: 'split', splitCardId: 'card-20', createdAt: 1, updatedAt: Date.now(),
  }).run()
  const prep = h.served(sessionScope({ projectId: 'project', conversationId: 'prep', cardFiling: true }))
  const row = () => h.db.select().from(cards).where(eq(cards.id, 'card-20')).get()!

  // « À préciser », réécrite, puis rendue « à faire » : tout seul, sans demande.
  const clarify = await prep.call('update_cards', { changes: [{ column: 'to_clarify' }] })
  assert.equal(clarify.isError, false, clarify.text)
  assert.equal(typeof row().toClarifySince, 'number')
  const rewritten = await prep.call('update_cards', { changes: [{ title: 'Idée claire', description: 'La cible.', column: 'todo' }] })
  assert.equal(rewritten.isError, false, rewritten.text)
  assert.deepEqual([row().title, row().description, row().column, row().toClarifySince], ['Idée claire', 'La cible.', 'todo', null])
  assert.deepEqual(h.board().awaiting, [])

  // Préparer n'est pas traiter : ni « en cours », ni les étapes, qui restent des demandes.
  for (const change of [{ column: 'in_progress' }, { card: 21, column: 'done' }]) {
    const refused = await prep.call('update_cards', { changes: [change] })
    assert.equal(refused.isError, true)
    assert.match(refused.text, /^Le champ `reason` est requis/)
  }
})
