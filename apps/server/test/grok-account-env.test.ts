import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { conversations, openDatabase, runMigrations, users, type ConversationRow } from '@solera/db'
import { DEFAULT_GROK_CONFIG, type AgentConfig } from '@solera/protocol'
import type { CliLauncher } from '../src/agents/cli-binary.js'
import type { AgentRegistry } from '../src/agents/registry.js'
import type { Config } from '../src/config.js'
import { EventLog } from '../src/events/event-log.js'
import { apiKeyAuth, GrokAccountHomes, grokSessionDir } from '../src/grok-accounts/homes.js'
import { GrokLoginService } from '../src/grok-accounts/login.js'
import { GrokAccountStore } from '../src/grok-accounts/store.js'
import type { SecretStore } from '../src/secrets/store.js'
import { SessionManager } from '../src/sessions/session-manager.js'
import { writeAppSettings } from '../src/settings/app-settings.js'

/**
 * Le masquage de la clé de Grok (#679) : une session confinée d'un compte à clé d'API part
 * sur le home masqué du compte, dont l'`auth.json` ne porte que la sentinelle, et sa clé
 * par la variable que le masquage remplace. Un compte connecté par grok.com, non.
 */

const SESSION = '01a276bb-1bd9-70f0-8aa7-b839a603b627'
const SENTINEL = /^xai-solera-sentinel-[\w-]{43}$/u

async function harness(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'solera-grok-account-env-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { db, sqlite } = openDatabase(join(dir, 'test.sqlite'))
  runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
  t.after(() => sqlite.close())
  db.insert(users).values({ id: 'tim', username: 'tim', displayName: 'tim', passwordHash: '', createdAt: 1 }).run()

  const previous = process.env.GROK_HOME
  process.env.GROK_HOME = join(dir, 'user-grok')
  t.after(() => { if (previous === undefined) delete process.env.GROK_HOME; else process.env.GROK_HOME = previous })

  const store = new GrokAccountStore(db)
  const homes = new GrokAccountHomes(join(dir, 'grok-accounts'))
  const config = { paths: { threads: join(dir, 'threads') }, limits: { maxConcurrentSessions: 1, sessionIdleTimeoutMin: 30 } } as unknown as Config
  const sessions = new SessionManager(db, new EventLog(db), config, {} as AgentRegistry, {} as SecretStore, {} as never, {} as never, { store, homes })

  const row = {
    toolchain: 'machine', profile: 'open',
    id: 'conv', projectId: null, worktreeId: null, cardId: null, userId: 'tim', title: 'conv',
    titleSetByUser: false, agent: 'grok', agentSessionId: SESSION, forkedFromId: null,
    handoffFromId: null, createdByTokenId: null, originLabel: null, scheduleId: null,
    config: JSON.stringify(DEFAULT_GROK_CONFIG), status: 'idle',
    backgroundCount: 0, loopCount: 0, lastSeq: 0, lastNotableSeq: 0, turnCount: 0,
    journalBytes: 0, contextUsedTokens: null, contextMaxTokens: null, model: null,
    costUsd: 0, inputTokens: 0, outputTokens: 0, pinned: false, position: 0,
    archivedAt: null, createdAt: 1, updatedAt: 1,
  } as ConversationRow
  db.insert(conversations).values(row).run()

  const accountEnv = (account: string): Record<string, string> =>
    (sessions as unknown as { accountEnv(row: ConversationRow, config: AgentConfig): Record<string, string> })
      .accountEnv(row, { ...DEFAULT_GROK_CONFIG, account })
  const account = (label: string, auth: Record<string, unknown>) => {
    const created = store.create('tim', label)
    store.setIdentity(created.id, { authMode: 'xai::api_key' in auth ? 'apiKey' : 'grok', email: null, plan: null })
    mkdirSync(homes.path(created.id), { recursive: true })
    writeFileSync(join(homes.path(created.id), 'auth.json'), JSON.stringify(auth))
    return created.id
  }
  /** La conversation confinée (`workspace`) ou non, le masquage de Grok actif ou non. */
  const confine = (masking: boolean) => {
    row.profile = 'workspace'
    writeAppSettings(db, { credentialMasking: { grok: masking } })
  }
  const writeSession = (home: string, content: string) => {
    const session = join(home, 'sessions', '%2Fw', SESSION)
    mkdirSync(session, { recursive: true })
    writeFileSync(join(session, 'messages.jsonl'), content)
  }
  const session = (home: string) => {
    const found = grokSessionDir(home, SESSION)
    return found ? readFileSync(join(found, 'messages.jsonl'), 'utf8') : null
  }
  return { store, homes, accountEnv, account, confine, writeSession, session }
}

const API_KEY = apiKeyAuth('xai-la-vraie-cle')
/** Une connexion grok.com : son entrée porte le nom de l'émetteur, et un jeton qui se rafraîchit. */
const SIGNED_IN = { 'https://auth.x.ai::client': { key: 'jeton', auth_mode: 'oidc', refresh_token: 'r', create_time: '2026-12-14T00:00:00Z', user_id: 'u' } }

test('masquage (#679) : confinée sur un compte à clé d’API, la session part sur le home masqué, qui ne porte que la sentinelle', async (t) => {
  const { homes, accountEnv, account, confine, writeSession, session } = await harness(t)
  const cle = account('Clé', API_KEY)
  writeSession(homes.path(cle), 'née sans masquage')
  confine(true)

  const env = accountEnv(cle)
  assert.equal(env.GROK_HOME, homes.masked(cle))
  assert.equal(env.SOLERA_GROK_API_KEY, 'xai-la-vraie-cle')
  const auth = JSON.parse(readFileSync(join(homes.masked(cle), 'auth.json'), 'utf8')) as Record<string, { key: string; auth_mode: string }>
  assert.deepEqual(Object.keys(auth), ['xai::api_key'])
  assert.equal(auth['xai::api_key']!.auth_mode, 'api_key')
  assert.match(auth['xai::api_key']!.key, SENTINEL)
  assert.equal(homes.maskedSentinel(cle), auth['xai::api_key']!.key)
  assert.ok(!readFileSync(join(homes.masked(cle), 'auth.json'), 'utf8').includes('xai-la-vraie-cle'))
  assert.equal(session(homes.masked(cle)), 'née sans masquage', 'la session suit dans le home masqué')
  // La même sentinelle d'un lancement à l'autre : les sessions du compte partagent ce fichier.
  accountEnv(cle)
  assert.equal(homes.maskedSentinel(cle), auth['xai::api_key']!.key)

  // La session avance masquée, puis repart sans masquage : elle revient dans le home du compte.
  writeSession(homes.masked(cle), 'avancée masquée')
  confine(false)
  const open = accountEnv(cle)
  assert.deepEqual(open, { GROK_HOME: homes.path(cle) })
  assert.equal(session(homes.path(cle)), 'avancée masquée')
})

test('masquage (#679) : ce que l’agent écrit dans le home masqué est retiré, la sentinelle connue reste', async (t) => {
  const { homes, accountEnv, account, confine } = await harness(t)
  const cle = account('Clé', API_KEY)
  confine(true)
  accountEnv(cle)
  const sentinel = homes.maskedSentinel(cle)!
  // Une connexion ajoutée à côté : Grok la ferait passer devant la clé. Retirée, sans
  // changer la sentinelle que les sessions déjà lancées relisent à chaud.
  writeFileSync(join(homes.masked(cle), 'auth.json'), JSON.stringify({ ...apiKeyAuth(sentinel), ...SIGNED_IN }))
  accountEnv(cle)
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(homes.masked(cle), 'auth.json'), 'utf8')) as object), ['xai::api_key'])
  assert.equal(homes.maskedSentinel(cle), sentinel)
  // Une valeur que Solera n'a pas tirée est remplacée.
  writeFileSync(join(homes.masked(cle), 'auth.json'), JSON.stringify(apiKeyAuth('xai-autre')))
  accountEnv(cle)
  assert.match(homes.maskedSentinel(cle) ?? '', SENTINEL)
  assert.notEqual(homes.maskedSentinel(cle), sentinel)
})

test('masquage (#679) : un compte connecté par grok.com, qui rafraîchit son jeton, ne reçoit ni home masqué ni clé', async (t) => {
  const { homes, accountEnv, account, confine } = await harness(t)
  const connecte = account('Connecté', SIGNED_IN)
  // Une clé à côté d'une connexion ne compte pas : la connexion passe devant elle.
  const lesDeux = account('Les deux', { ...API_KEY, ...SIGNED_IN })
  confine(true)
  assert.deepEqual(accountEnv(connecte), { GROK_HOME: homes.path(connecte) })
  assert.deepEqual(accountEnv(lesDeux), { GROK_HOME: homes.path(lesDeux) })
  assert.equal(existsSync(homes.masked(connecte)), false)
})

test('masquage (#679) : supprimer un compte garde aussi les sessions de son home masqué, et le retire', async (t) => {
  const { homes, accountEnv, account, confine, writeSession, session } = await harness(t)
  const cle = account('Clé', API_KEY)
  confine(true)
  accountEnv(cle)
  writeSession(homes.masked(cle), 'née masquée')
  const login = new GrokLoginService(homes, {} as GrokAccountStore, {} as CliLauncher)
  await login.forget(cle, 'tim')
  assert.equal(session(homes.kept('tim')), 'née masquée')
  assert.equal(existsSync(homes.masked(cle)), false)
})
