import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { asc } from 'drizzle-orm'
import {
  agentRequests,
  cardBlocks,
  cardRelations,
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
import { CARD_TOOLS } from '../src/cards/mcp-tools.js'
import type { Config } from '../src/config.js'
import { EventLog } from '../src/events/event-log.js'
import { MCP_TOOLS } from '../src/mcp/catalog.js'
import { AgentRequests } from '../src/sessions/agent-requests.js'
import type { SessionManager } from '../src/sessions/session-manager.js'
import { mcpApp, mcpClient, sessionScope, type ListedTool } from './session-mcp-support.js'

/**
 * Les outils de cartes portés dans le serveur (#360, ADR 0004) rendent ce que rendait
 * l'ancien `.mjs` passé par `agent_requests`. Ses définitions en sont retirées : la
 * fixture garde ce qu'il annonçait, ce qu'il répondait et l'état du board après chaque
 * appel, capturés sur la même suite d'appels avant le retrait.
 *
 * Depuis #366, `update_cards` reprend `move_card`, `edit_subtasks`,
 * `append_card_description` et `request_card_change`, et `create_card` promeut une
 * sous-tâche (`promote_subtask`) : leurs appels se rejouent sous la forme nouvelle, le board
 * doit rester le même, et les textes qui ont changé s'attendent ici.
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
  move_card: 'update_cards',
  edit_subtasks: 'update_cards',
  append_card_description: 'update_cards',
  request_card_change: 'update_cards',
  promote_subtask: 'create_card',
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
  6: { text: 'Le champ `append_description` est vide.', isError: true },
  10: { text: 'Le paramètre `from_subtask` est le libellé de la sous-tâche.', isError: true },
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
    case 'edit_subtasks':
      return ['update_cards', { changes: [{ subtasks: args }] }]
    case 'request_card_change':
      return ['update_cards', args]
    case 'promote_subtask': {
      const { subtask, ...rest } = args
      return ['create_card', { from_subtask: subtask, ...rest }]
    }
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

test('outils de cartes portés : le même catalogue que l ancien serveur, portée par portée', async (t) => {
  const h = await harness(t)
  const cardTools = (tools: ListedTool[]) => tools.filter((tool) => NAMES.has(tool.name)).sort((a, b) => a.name.localeCompare(b.name))
  // Les mêmes portées, les outils fondus remplacés par celui qui les reprend.
  for (const [scope, names] of Object.entries(legacy.offered)) {
    const expected = [...new Set(names.map((name) => MERGED_INTO[name] ?? name))].sort()
    assert.deepEqual(cardTools(await h.served(scopes[scope]!).tools()).map((tool) => tool.name), expected, scope)
  }
  // `update_cards` s'offre sans la famille cardFiling : c'est la demande qui la requiert.
  assert.ok((await h.served(scopes.plain!).tools()).some((tool) => tool.name === 'update_cards'))
  // Inchangé : `propose_cards`. Les autres citent les outils nouveaux.
  const served = cardTools(await h.served(scopes.author!).tools())
  assert.deepEqual(served.find((tool) => tool.name === 'propose_cards'), legacy.tools.find((tool) => tool.name === 'propose_cards'))
  for (const tool of served) {
    assert.doesNotMatch(tool.description, /\b(move_card|edit_subtasks|append_card_description|request_card_change|promote_subtask)\b/, tool.name)
  }
  const create = served.find((tool) => tool.name === 'create_card')!
  assert.ok(create.inputSchema.properties.from_subtask)
  assert.deepEqual(create.inputSchema.required ?? [], [])
})

test('outils de cartes portés : les mêmes réponses et les mêmes écritures que par agent_requests', async (t) => {
  const h = await harness(t)
  for (const [index, { call: [legacyName, legacyArgs, scope], result, board }] of legacy.steps.entries()) {
    const [name, args] = translated(legacyName, legacyArgs as Record<string, unknown>)
    const label = `${name} ${JSON.stringify(args)}`
    assert.deepEqual(masked(await h.served(scopes[scope]!).call(name, args)), REWORDED_STEPS[index] ?? result, label)
    assert.deepEqual(h.board(), board, label)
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
    changes: [{ column: 'review', subtasks: { check: ['Écrire'] } }, { card: 2, column: 'done' }],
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
  // le geste sur sa carte, et rien de ses sous-tâches ajouté deux fois si l'agent relance.
  const author = h.served(scopes.author!)
  const first = await author.call('update_cards', { changes: [{ card: 2, column: 'done', reason: 'Fusionnée.' }] })
  assert.equal(first.isError, false, first.text)
  const waiting = h.board()
  const pending = await author.call('update_cards', {
    changes: [{ column: 'review', subtasks: { add: ['Relire'] } }, { card: 3, column: 'abandoned', reason: 'Sans objet.' }],
  })
  assert.equal(pending.isError, true)
  assert.match(pending.text, /déjà une proposition de changement de carte en attente.* Rien n’a été changé\.$/)
  // Le refus reste tracé, tranché ; seule la première demande attend.
  assert.deepEqual(h.board().cards, waiting.cards)
  assert.deepEqual(h.board().awaiting.filter((row) => row.endsWith(':false')), ['request_card_change:false'])

  // Un geste invalide sur sa carte (une sous-tâche inconnue) : la demande n'est pas déposée.
  const unknown = await h.served(scopes.plain!).call('update_cards', { changes: [{ column: 'review', subtasks: { check: ['Inconnue'] } }] })
  assert.equal(unknown.isError, true)
  assert.match(unknown.text, /^Aucune sous-tâche « Inconnue » sur #1\./)
  assert.deepEqual(h.board().cards, waiting.cards)

  // La même carte deux fois : refusée, plutôt que deux déplacements à la suite.
  const twice = await author.call('update_cards', { changes: [{ column: 'review' }, { card: 1, subtasks: { add: ['Relire'] } }] })
  assert.equal(twice.isError, true)
  assert.match(twice.text, /^La carte #1 apparaît deux fois/)
  assert.deepEqual(h.board().cards, waiting.cards)
  h.db.delete(agentRequests).run()

  // Seule sur sa carte, la même session range sans la famille.
  const own = await h.served(scopes.plain!).call('update_cards', { changes: [{ column: 'review' }] })
  assert.equal(own.isError, false, own.text)
  assert.equal(h.board().cards[0]!.column, 'review')
})

test('create_card avec from_subtask : la sous-tâche promue, bloquante ou non', async (t) => {
  const h = await harness(t)
  const author = h.served(scopes.author!)

  // `blocks: []` : la carte promue ne bloque pas la sienne, et prend le libellé pour titre.
  const free = await author.call('create_card', { from_subtask: 'Tester', blocks: [] })
  assert.equal(free.isError, false, free.text)
  assert.match(free.text, /^Carte #4 « Tester » créée dans « à faire »/)
  assert.doesNotMatch(free.text, /bloque/)
  let board = h.board()
  assert.deepEqual(board.blocks, [])
  assert.match(board.cards[0]!.description, /- \[ \] #4 Tester/)
  assert.equal(board.cards[3]!.parent, null)

  // Sans `blocks`, elle bloque la carte de la session.
  assert.match((await author.call('create_card', { from_subtask: 'Écrire', title: 'Écrire le module' })).text, /^Carte #5 « Écrire le module » créée dans « à faire », elle bloque #1\./)
  board = h.board()
  assert.deepEqual(board.blocks, ['#5>#1'])

  // Les refus : un autre champ que `title` et `blocks: []`, un `blocks` non vide, une session sans carte à elle.
  const before = h.board()
  for (const args of [
    { from_subtask: 'Un gros morceau', parent: 2 },
    { from_subtask: 'Un gros morceau', subtasks: ['x'] },
    { from_subtask: 'Un gros morceau', blocks: [2] },
  ]) {
    const refused = await author.call('create_card', args)
    assert.equal(refused.isError, true, JSON.stringify(args))
    assert.match(refused.text, /Avec `from_subtask`/)
  }
  assert.equal((await h.served(scopes.loose!).call('create_card', { from_subtask: 'Un gros morceau' })).isError, true)
  assert.deepEqual(h.board(), before)
})
