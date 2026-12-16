import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import type { TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  cardReviews,
  cards,
  conversations,
  openDatabase,
  projects,
  runMigrations,
  users,
  type Db,
} from '@solera/db'
import type { AgentConfig, AgentModelDto } from '@solera/protocol'
import type { ActionRunner } from '../src/actions/actions.js'
import type { McpSessionScope } from '../src/agents/mcp-builtin.js'
import { McpSessionTokens } from '../src/agents/mcp-session-tokens.js'
import type { AgentRegistry } from '../src/agents/registry.js'
import { ArtifactStore } from '../src/artifacts/store.js'
import { CARD_TOOLS } from '../src/cards/mcp-tools.js'
import { createApiToken } from '../src/auth/api-tokens.js'
import type { Config } from '../src/config.js'
import type { Backend } from '../src/environments/confined/backend.js'
import { Environments } from '../src/environments/environments.js'
import { EventLog } from '../src/events/event-log.js'
import { MCP_TOOLS } from '../src/mcp/catalog.js'
import { AgentRequests } from '../src/sessions/agent-requests.js'
import type { SessionManager } from '../src/sessions/session-manager.js'
import { WorktreeStatusService } from '../src/worktrees/status-service.js'
import { mcpApp, mcpClient, type ListedTool } from './session-mcp-support.js'

/**
 * Un outil porté dans le serveur (ADR 0004) rend ce que rendait l'ancien `solera-mcp.mjs` :
 * même catalogue, mêmes réponses. Le `.mjs` est retiré (#365) ; la fixture garde, test par
 * test et dans l'ordre, ce qu'il annonçait et répondait, capturé sur les mêmes appels juste
 * avant le retrait. Les textes se comparent une fois masqués les identifiants neufs, le
 * dossier du test et les dates du jour.
 */

interface Recorded {
  /** Les définitions d'outils annoncées, une fois chacune. */
  definitions: Record<string, ListedTool>
  /** Par test (`fichier::nom`), les réponses de l'ancien serveur dans l'ordre des appels. */
  responses: Record<string, ({ tools: string[] } | Result)[]>
}

const RECORDED = JSON.parse(
  await readFile(fileURLToPath(new URL('./fixtures/mcp-legacy-responses.json', import.meta.url)), 'utf8'),
) as Recorded

/** Au-delà, la fixture ne garde que l'empreinte du texte. */
export const LONG_TEXT = 4000

export function normalized(text: string, dir: string): string {
  const plain = text
    .replaceAll(dir, '<dir>')
    .replace(UUID, '<id>')
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, '<date>')
    .replace(/\b\d{2}\/\d{2}\/\d{4}\b/g, '<date>')
    .replace(/\b\d{2}:\d{2}(:\d{2})?\b/g, '<heure>')
  return plain.length > LONG_TEXT ? `${plain.length} caractères, sha256 ${createHash('sha256').update(plain).digest('hex')}` : plain
}
export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

// Les outils de cartes ont leur propre test (`mcp-card-tools.test.ts`), et ceux nés après
// le portage n'ont pas d'ancien serveur à qui ressembler : le broker de push (#417),
// testé par `branch-broker.test.ts`.
// `add_card_note` rejoint `write_cards` en mode session (#769) ; le mode global le garde.
// `manage_actions` (#771) remplace ces trois outils en mode session ; le mode global garde `schedule_task`.
const ACTIONS_MERGED = new Set(['manage_actions', 'list_actions', 'register_action', 'schedule_task'])
const CARDS = new Set([...CARD_TOOLS.map((tool) => tool.name), 'create_card', 'push_branch', 'open_pr'])

/**
 * Les outils fondus dans un autre (#366) : l'ancien nom ne s'annonce plus, l'outil qui le
 * reprend s'annonce à sa place. Leur parité avec l'ancien serveur n'a plus d'objet ; leurs
 * tests appellent le nouvel outil et vérifient sa réponse directement.
 */
export const MERGED: Record<string, string> = {
  edit_instructions: 'update_instructions',
  write_instructions: 'update_instructions',
  delete_memory: 'write_memory',
  broadcast_session_message: 'send_session_message',
  find_file_edits: 'list_sessions',
  count_active_sessions: 'list_sessions',
  list_worktrees: 'list_sessions',
  remove_action: 'register_action',
  read_ds_page: 'read_component',
}

/**
 * Les outils dont la définition a changé avec #366 : ceux qui en reprennent un autre, et
 * ceux dont la description citait un outil fondu. Leur nom se compare, pas leur définition.
 */
const REWORDED = new Set([...Object.values(MERGED), 'run_action', 'list_components', 'read_card', 'list_cards', 'start_session', 'read_conversation', 'create_worktree', 'manage_actions', 'request_review'])

/**
 * Ce que #453 a changé dans les réponses : « session » plutôt que « conversation », et
 * le nombre de sessions de chaque étape dans `read_card`. Appliqué au texte de l'ancien
 * serveur avant de comparer.
 */
const REWORDED_TEXT: [RegExp, string][] = [
  // #786 : les anciens outils d'actions ne sont plus annoncés, les textes renvoient à `manage_actions`.
  [/register_action en crée une/g, 'manage_actions (type `command`) en crée une'],
  [/list_actions donne les identifiants/g, '`manage_actions` (type `list`) donne les identifiants'],
  [/\(voir list_actions\)/g, '(voir manage_actions, type `list`)'],
  [/<- celle de cette conversation/g, '<- celle de cette session'],
  [/\[cette conversation, /g, '[cette session, '],
  [/(Enfants \(la colonne de cette carte se déduit de la leur\) :\n- #1 \[en cours\] Carte 1)\n/g, '$1, 3 session(s)\n'],
]
const reworded = (text: string) => vocabulary463(REWORDED_TEXT.reduce((acc, [from, to]) => acc.replace(from, to), text))

/**
 * Ce que #463 a changé dans le vocabulaire des textes lus par les agents : « session »
 * plutôt que « conversation » ou « fil », « paramètres » plutôt que « réglages », plus de
 * « board ». Les tournures qui ont dû changer avec le mot passent d'abord ; le reste de
 * « conversation » devient « session » mot pour mot, les deux étant féminins. Appliqué
 * aux textes et aux définitions de l'ancien serveur avant de comparer.
 */
const VOCABULARY_463: [string | RegExp, string][] = [
  ["Puis le fil, messages de l'utilisateur et de l'agent sans les appels d'outils ; d'un fil trop long,", "Puis ses messages, de l'utilisateur et de l'agent, sans les appels d'outils ; d'une session trop longue,"],
  ["Lit le fil d'une conversation passée", 'Lit une session passée'],
  ["D'un fil trop long pour tenir d'un coup,", "D'une session trop longue pour tenir d'un coup,"],
  ['Remonte dans le fil :', 'Remonte dans la session :'],
  ["ce fil n'appartient", "cette session n'appartient"],
  ['dans le fil concerné', 'dans la session concernée'],
  ['du board de ce projet', 'des cartes de ce projet'],
  ['compréhensible sans ce fil', 'compréhensible sans cette session'],
  ['à une carte du board,', 'à une carte du projet,'],
  ['cartes du board :', 'cartes du projet :'],
  ['une carte du board à part', 'une carte du projet à part'],
  ['lu sans ce fil.', 'lu sans cette session.'],
  ['Le board est vide, ce', 'ce'],
  ['Liste le board de ce projet : les cartes,', 'Liste les cartes de ce projet,'],
  ['tout le board,', 'toutes les cartes,'],
  ['sur le board', 'sur les cartes'],
  ["il n'y a pas de board où créer une carte.", "il n'y a nulle part où créer une carte."],
  ['retrouver le fil :', 'retrouver la session :'],
  [/\bfils libres\b/g, 'sessions libres'],
  [/\bfil libre\b/g, 'session libre'],
  ['ne connaît rien de ce fil :', 'ne connaît rien de celle-ci :'],
  ['la session ne connaissant rien de ce fil', 'la session ne connaissant rien de la tienne'],
  ["la session n'a pas ce fil.", "la session n'a pas ton historique."],
  ['ne connaît ni ton fil ni', 'ne connaît ni ta session ni'],
  ['et son fil le montre', 'et sa session le montre'],
  ['entre cette conversation et les autres sessions du projet', 'entre cette session et les autres du projet'],
  ['le fil a été archivé', 'la session a été archivée'],
  ["le fil n'existe plus", "la session n'existe plus"],
  ['le fil a changé de projet', 'la session a changé de projet'],
  ["l'aperçu s'ouvre à côté du fil", "l'aperçu s'ouvre à côté de la session"],
  ["en donne le fil", 'en donne les messages'],
  ['dans le fil de cette conversation (image, PDF)', 'dans cette session (image, PDF)'],
  ['dans ses réglages de permissions, et relancer la session.', 'dans ses paramètres de permissions, et la relancer.'],
  [/\bréglage « Automatique »/g, 'paramètre « Automatique »'],
  [/\bréglages par défaut\b/g, 'paramètres par défaut'],
  ['le réglage du projet', 'le paramètre du projet'],
  ['dans ses réglages.', 'dans ses paramètres.'],
  [/\b(dans|lit|demandée dans|corrections dans|pourquoi dans|voit dans) le fil\b/g, '$1 la session'],
  [/\bdans ce fil\b/g, 'dans cette session'],
  [/(?<!\w)conversation(s?)(?!\w)/g, 'session$1'],
  [/(?<!\w)Conversation(s?)(?!\w)/g, 'Session$1'],
  ['que cette session puisse voir', 'que celle-ci puisse voir'],
]
export const vocabulary463 = (text: string) =>
  VOCABULARY_463.reduce((acc, [from, to]) => (typeof from === 'string' ? acc.replaceAll(from, to) : acc.replace(from, to)), text)

export const ported = (mode: 'session' | 'global') =>
  new Set(MCP_TOOLS.filter((tool) => (tool.mode ?? 'session') === mode && !CARDS.has(tool.name)).map((tool) => tool.name))

const model = (value: string, efforts: string[], isDefault = false): AgentModelDto => ({
  value,
  displayName: value.toUpperCase(),
  description: '',
  isDefault,
  efforts: efforts.map((effort) => ({ value: effort, description: '' })),
  defaultEffort: efforts[0] ?? null,
}) as unknown as AgentModelDto

export interface Result {
  text: string
  isError: boolean
}

export async function harness(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'solera-mcp-session-tools-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'test.sqlite')
  const { db, sqlite } = openDatabase(dbPath)
  runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
  t.after(() => sqlite.close())

  db.insert(users).values({ id: 'owner', username: 'owner', displayName: 'Owner', passwordHash: '', createdAt: 1 }).run()
  // Un vrai dépôt, pour les worktrees.
  const repo = join(dir, 'repo')
  await mkdir(repo)
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'user.name', 'Test')
  git(repo, 'config', 'user.email', 'test@example.test')
  await writeFile(join(repo, 'README.md'), 'main\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'root')
  db.insert(projects).values({ id: 'project', name: 'Projet', workspacePath: repo, ownerId: 'owner', visibility: 'private', instructionsMode: 'solera', createdAt: 1 }).run()
  const conversation = (id: string, values: Partial<typeof conversations.$inferInsert> = {}) =>
    db.insert(conversations).values({
      id, projectId: 'project', userId: 'owner', title: `Session ${id}`, agent: 'claude', config: '{}', status: 'idle',
      createdAt: 1, updatedAt: Date.now(), ...values,
    }).run()

  const gestures: string[] = []
  const sessions = {
    async sendMessage(to: string, _id: string, text: string) {
      gestures.push(`message ${to} ${text}`)
    },
    async steer(to: string, _id: string, text: string) {
      gestures.push(`steer ${to} ${text}`)
      return true
    },
    async interrupt(to: string) {
      gestures.push(`interrupt ${to}`)
    },
    statusBus: new EventEmitter(),
    resolveDefaults: async (config: AgentConfig) => config,
    // Une tâche est confinée (D15) : la sonde est remplacée, la réponse ne dépend pas de la machine.
    environments: new Environments(db, null, async () => ({ backend: {} as Backend }), null, 'linux'),
    runnerEnvironment: () => undefined,
  } as unknown as SessionManager
  const catalog: Record<string, AgentModelDto[]> = {
    claude: [model('default', ['low', 'high'], true), model('opus', ['low', 'high', 'max'])],
    codex: [model('gpt-5.5', ['low', 'medium'], true)],
  }
  const registry = {
    adapter: (agent: string) => ({
      models: async () => {
        if (!catalog[agent]) throw new Error('absent')
        return { models: catalog[agent] }
      },
      resolveDefaults: async (config: AgentConfig) => (config.model ? config : { ...config, model: catalog[agent]?.[0]?.value ?? '' }),
    }),
  } as unknown as AgentRegistry
  const config = { paths: { worktrees: join(dir, 'worktrees') }, mcp: { decisions: false } } as unknown as Config
  // Les lancements d'actions, sans terminal ni systemd : le service écrit sa réponse sur ce qu'ils rendent.
  const actions = {
    run: async () => {
      gestures.push('run')
      return { service: null, alreadyRunning: false, terminal: null }
    },
    forget: async () => {
      gestures.push('forget')
    },
  } as unknown as ActionRunner
  const log = new EventLog(db)
  const requests = new AgentRequests({ db, config }, sessions, registry, log, undefined, new WorktreeStatusService(db, log), actions)

  const tokens = new McpSessionTokens()
  const artifacts = new ArtifactStore(db, join(dir, 'artifacts'))
  const { app } = await mcpApp(t, db, dbPath, tokens, MCP_TOOLS, { agentRequests: requests, bus: sessions.statusBus, artifacts, log })

  /** Les réponses de l'ancien serveur pour ce test, dans l'ordre où il les a rendues. */
  const recorded = [...(RECORDED.responses[`${basename(t.filePath ?? '')}::${t.name}`] ?? [])]
  const next = () => {
    const response = recorded.shift()
    assert.ok(response, `${t.name} : plus de réponse enregistrée de l'ancien serveur`)
    return response
  }

  /** Une session : son client sur le serveur, et ce que l'ancien `.mjs` répondait à la même portée. */
  const session = (scope: McpSessionScope) => side(mcpClient(app, tokens.issue(scope.conversationId, scope)))

  const { secret } = createApiToken(db, {
    userId: 'owner', label: 'mcp', scopes: ['mcp'], projectIds: [], agent: 'claude', config: {}, expiresAt: null, webhookUrl: null,
  })
  const global = side(mcpClient(app, secret))

  function side(client: ReturnType<typeof mcpClient>) {
    return {
      dir,
      served: {
        tools: client.tools,
        call: async (name: string, args: object): Promise<Result> => {
          const result = await client.call(name, args)
          return { text: result.text, isError: result.isError === true }
        },
      },
      legacy: {
        tools: async () => (next() as { tools: string[] }).tools.map((key) => RECORDED.definitions[key]!),
        call: async (_name: string, _args: object) => next() as Result,
      },
    }
  }

  return { db, dir, repo, conversation, session, global, gestures, requests, bus: sessions.statusBus, artifacts, log }
}

export const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g
export const masked = (result: Result) => ({ ...result, text: result.text.replace(UUID, '<id>') })

export type Side = ReturnType<Awaited<ReturnType<typeof harness>>['session']>

/**
 * Le même catalogue : les mêmes noms, et les outils portés à l'identique. L'ordre de la
 * liste est celui de `MCP_TOOLS`, qui n'est plus celui du `.mjs`.
 */
export async function sameCatalog(side: Side, mode: 'session' | 'global' = 'session') {
  const PORTED = ported(mode)
  const [served, legacy] = await Promise.all([side.served.tools(), side.legacy.tools()])
  // Le `.mjs` n'avait plus les outils de cartes, sauf `create_card` pour le mode global.
  const names = (tools: ListedTool[]) => [...new Set(tools.map((tool) => MERGED[tool.name] ?? tool.name))].filter((name) => !CARDS.has(name) && !(mode === 'session' && (name === 'add_card_note' || ACTIONS_MERGED.has(name)))).sort()
  assert.deepEqual(names(served), names(legacy))
  for (const tool of served.filter((tool) => PORTED.has(tool.name) && !REWORDED.has(tool.name))) {
    const old = legacy.find((entry) => entry.name === tool.name)!
    assert.equal(tool.description, vocabulary463(old.description), tool.name)
    assert.deepEqual(tool.inputSchema, JSON.parse(JSON.stringify(old.inputSchema), (key, value: unknown) => (key === 'description' && typeof value === 'string' ? vocabulary463(value) : value)), tool.name)
  }
  return served.map((tool) => tool.name).filter((name) => PORTED.has(name))
}

/** Le servi rend ce que rendait l'ancien serveur au même appel, sur le même état. */
/**
 * `read_conversation` pose l'état de la session en tête, en mode session comme en mode
 * global (#788) : l'ancien serveur ne l'avait pas, la parité porte sur le fil qui suit.
 */
const withoutState = (text: string) => text.replace(/^État : [\s\S]*?\n\n(?=[^\n]* \| session:)/, '')

/**
 * L'appel du côté servi. `register_action`, `list_actions` et `schedule_task` n'y sont plus
 * des outils (#786) : leur geste passe par `manage_actions`, dont le texte perd son préfixe
 * de numérotation pour rester comparable à celui de l'ancien serveur.
 */
const ACTION_GESTURES: Record<string, (args: Record<string, unknown>) => object> = {
  list_actions: () => ({ type: 'list' }),
  register_action: ({ remove, ...fields }) => (remove === true ? { type: 'remove', ...fields } : { type: 'command', ...fields }),
  schedule_task: (args) => ({ type: 'agent', ...args }),
}
async function servedCall(side: Side, name: string, args: object) {
  const gesture = ACTION_GESTURES[name]
  if (!gesture) return side.served.call(name, args)
  const result = await side.served.call('manage_actions', { changes: [gesture(args as Record<string, unknown>)] })
  return { ...result, text: result.text.replace(/^1\. [a-z]+ : /, '') }
}

export async function sameCall(side: Side, name: string, args: object) {
  const legacy = await side.legacy.call(name, args)
  const served = await servedCall(side, name, args)
  if (name === 'read_conversation' && !served.isError && !legacy.text.startsWith('État : ')) {
    assert.match(served.text, /^(Toujours au travail.*\n)?État : /, 'read_conversation pose l\'état en tête')
    served.text = withoutState(served.text)
  }
  assert.deepEqual({ ...served, text: normalized(served.text, side.dir) }, { ...legacy, text: reworded(legacy.text) }, `${name} ${JSON.stringify(args)}`)
  return masked(served)
}

/**
 * Un outil fondu qui rend encore ce que rendait l'ancien : l'appel de l'ancien serveur
 * (`legacyName`) se compare à celui du nouvel outil, avec ses nouveaux arguments.
 */
export async function sameMerged(side: Side, legacyName: string, legacyArgs: object, name: string, args: object) {
  const legacy = await side.legacy.call(legacyName, legacyArgs)
  const served = await side.served.call(name, args)
  assert.deepEqual({ ...served, text: normalized(served.text, side.dir) }, { ...legacy, text: reworded(legacy.text) }, `${name} ${JSON.stringify(args)}`)
  return masked(served)
}

export function reviewer(db: Db) {
  db.insert(cards).values({ id: 'card', projectId: 'project', number: 1, title: 'Carte', column: 'in_progress', position: 1, createdBy: 'owner', createdAt: 1, updatedAt: 1 } as typeof cards.$inferInsert).run()
  db.insert(cardReviews).values({
    id: 'review', projectId: 'project', cardId: 'card', authorConversationId: 'author', reviewerConversationId: 'reviewer',
    prNumber: 12, prUrl: 'https://example.test/pr/12', branch: 'feat/x', base: 'main', headSha: 'abc', createdAt: 1, updatedAt: 1,
  }).run()
}

/**
 * Un appel sans pendant dans l'ancien serveur (un outil fondu par #366) : sa réponse se
 * vérifie telle quelle, texte masqué comme pour `sameCall`.
 */
export async function directCall(side: Side, name: string, args: object, expected: { isError?: boolean; text: string | RegExp }) {
  const served = await servedCall(side, name, args)
  const text = normalized(served.text, side.dir)
  assert.equal(served.isError, expected.isError ?? false, `${name} ${JSON.stringify(args)} : ${served.text}`)
  if (typeof expected.text === 'string') assert.equal(text, expected.text, `${name} ${JSON.stringify(args)}`)
  else assert.match(text, expected.text, `${name} ${JSON.stringify(args)}`)
  return masked(served)
}
