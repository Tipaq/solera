import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import {
  DEFAULT_CLAUDE_CONFIG,
  DEFAULT_CODEX_CONFIG,
  DEFAULT_GROK_CONFIG,
  DEFAULT_OPENCODE_CONFIG,
  PREFERRED_CLI_RELEASES,
  agentKindSchema,
  soleraEventSchema,
  type AgentConfig,
  type AgentKind,
  type SoleraEvent,
} from '@solera/protocol'
import { resolveBinary } from '../agents/cli-binary.js'
import { launchOf } from '../agents/launch.js'
import { createAgentRegistry, type AgentAdapter } from '../agents/registry.js'
import type { AgentRunner } from '../agents/types.js'
import { loadConfig } from '../config.js'
import { startCredentialGateway } from '../environments/confined/egress/gateway.js'
import { baseUrlArguments, baseUrlValue, claudeMaskedCredential, codexMaskedCredential, grokMaskedCredential } from '../environments/confined/egress/masking.js'
import { HostEnvironment, hostEnvironment } from '../environments/host.js'
import type { EnvironmentProvider, SpawnRequest } from '../environments/provider.js'
import type { Process } from '../environments/process.js'
import { CodexAccountHomes } from '../codex-accounts/homes.js'
import { GrokAccountHomes } from '../grok-accounts/homes.js'

/**
 * Le test de nuit : les vrais CLI, à la version que Solera vise, joués par leurs
 * runners comme une conversation le ferait (carte #420).
 *
 * Les suites de `test/` parlent à de faux binaires qui imitent un protocole relevé un
 * jour ; ce script vérifie que le relevé tient encore. Par CLI, deux tours : une
 * édition sous permission avec une consigne lue dans le prompt système, puis une
 * reprise de la session native qui doit se souvenir du premier tour.
 *
 *   tsx src/cli/live-check.ts <claude|codex|opencode|grok>…
 *   tsx src/cli/live-check.ts --pin <cli>   # le paquet@version à installer
 *
 * Le binaire se cherche sur le PATH, ou dans `<CLI>_BIN` ; le modèle vient de
 * `<CLI>_MODEL`, sinon d'un défaut bon marché, sinon de l'adaptateur, qui remplace un
 * modèle vide par celui que le CLI annonce comme à la création d'une conversation. La version installée doit être
 * exactement celle de `PREFERRED_CLI_RELEASES` : un écart ferait passer pour vert un
 * CLI qui n'est pas celui que les utilisateurs reçoivent.
 *
 * Les identifiants viennent de l'environnement, comme pour une session de l'hôte :
 * `CLAUDE_CODE_OAUTH_TOKEN` ou `ANTHROPIC_API_KEY`, la connexion de `codex login`,
 * `XAI_API_KEY`. OpenCode passe par son modèle gratuit, sans identifiant.
 *
 * Claude, Codex et Grok jouent en plus une seconde fois jeton masqué (D12, #423, #678,
 * #679) : le CLI ne reçoit qu'une sentinelle et l'URL d'une passerelle de Solera, qui pose
 * le vrai jeton. C'est l'essai de bout en bout qui permet d'activer leur masquage par
 * défaut. Codex masqué demande `OPENAI_API_KEY`, la clé que `codex login` a reçue ; Grok
 * masqué, `XAI_API_KEY`.
 */

const TURN_TIMEOUT_MS = 300_000
const CODENAME = 'ZEPHYR-9'

/** Un modèle peu coûteux par CLI ; vide laisse l'adaptateur le résoudre. */
function configFor(kind: AgentKind): AgentConfig {
  const model = process.env[`${kind.toUpperCase()}_MODEL`]
  switch (kind) {
    case 'claude':
      return { ...DEFAULT_CLAUDE_CONFIG, model: model ?? 'haiku', effort: 'low', soleraMcp: false, skillLibrary: false, agentMemory: false }
    case 'codex':
      return { ...DEFAULT_CODEX_CONFIG, model: model ?? '', reasoningEffort: 'low', soleraMcp: false, skillLibrary: false, agentMemory: false }
    case 'opencode':
      return { ...DEFAULT_OPENCODE_CONFIG, model: model ?? 'opencode/big-pickle', soleraMcp: false, skillLibrary: false, agentMemory: false }
    case 'grok':
      return { ...DEFAULT_GROK_CONFIG, model: model ?? '', webSearch: false, soleraMcp: false, skillLibrary: false, agentMemory: false }
  }
}

/** L'adaptateur tel que le serveur le construit, sur le binaire trouvé. */
function adapterFor(kind: AgentKind, binary: string): AgentAdapter {
  const config = loadConfig()
  config.agents[kind].binary = binary
  return createAgentRegistry(config).adapter(kind)
}

/** Le numéro seul : `codex-cli 0.163.0`, `grok 1.0.62 (1474f9c)`, `2.1.301 (Claude Code)`. */
async function installedVersion(binary: string): Promise<string> {
  const launch = launchOf(binary)
  const { stdout } = await promisify(execFile)(launch.command, [...launch.args, '--version'], { timeout: 30_000 })
  return /\d+\.\d+\.\d+/.exec(stdout)?.[0] ?? stdout.trim()
}

interface Turn {
  events: SoleraEvent[]
  sessionId: string
}

/** Un tour complet sur un runner neuf, permissions et questions acceptées d'office. */
async function playTurn(adapter: AgentAdapter, config: AgentConfig, cwd: string, prompt: string, resumeSessionId: string | null, environment: EnvironmentProvider): Promise<Turn> {
  const events: SoleraEvent[] = []
  let sessionId = resumeSessionId ?? ''
  let finish: (error?: Error) => void = () => {}
  const completed = new Promise<void>((resolve, reject) => { finish = (error) => (error ? reject(error) : resolve()) })
  // Une erreur peut arriver pendant `start()` ou `send()`, avant qu'on attende `completed` :
  // sans ce gestionnaire, Node tuerait le process sur un rejet non géré.
  completed.catch(() => {})
  const runner: AgentRunner = adapter.createRunner({
    conversationId: `live-${adapter.kind}`, cwd, binary: adapter.binary, environment,
    attachmentsRoot: cwd, prototypesDir: null, resumeSessionId, config,
    projectOverview: () => `The project codename is ${CODENAME}.`,
    maskedInstructionRoots: () => [], memoryDir: () => null, skillRoots: () => [],
    resolveMcpServers: () => ({ servers: [], failures: [] }),
    setAgentSessionId: (id) => { sessionId = id }, updateConfig: () => {}, setStatus: () => {},
    openPermissionRequest: () => `live-permission-${events.length}`, closePermissionRequest: () => {},
    emit: (event) => {
      const parsed = soleraEventSchema.safeParse(event)
      if (!parsed.success) return finish(new Error(`Événement hors schéma (${event.type}) : ${parsed.error.message}`))
      events.push(event)
      if (!event.type.endsWith('.delta')) console.log(`  ${event.type}${'name' in event ? ` ${String(event.name)}` : ''}${'code' in event ? ` ${String(event.code)}` : ''}`)
      if (event.type === 'permission.requested') {
        setImmediate(() => runner.resolvePermission(event.requestId, { decision: 'allowed', scope: 'once', decidedBy: null }))
      }
      if (event.type === 'question.requested') {
        setImmediate(() => void runner.answerQuestion(event.requestId, { status: 'cancelled', answers: {}, decidedBy: null }))
      }
      if (event.type === 'error') finish(new Error(`Erreur du runner : ${event.code} ${'message' in event ? String(event.message) : ''}`))
      if (event.type === 'turn.completed') finish()
    },
  })
  const timeout = setTimeout(() => finish(new Error(`Tour sans fin après ${TURN_TIMEOUT_MS / 1000} s`)), TURN_TIMEOUT_MS)
  try {
    // Chaque étape fait la course avec `completed` : une erreur ou le délai coupent aussi
    // un `start()` ou un `send()` bloqués.
    await Promise.race([runner.start(), completed])
    await Promise.race([runner.send(prompt, [], [], []), completed])
    await completed
  } finally {
    clearTimeout(timeout)
    await runner.stop()
  }
  assert.ok(!events.some((event) => event.type === 'agent.notice' && event.code === 'translation_failed'), 'Un message natif n\'a pas pu être traduit.')
  const done = events.find((event) => event.type === 'turn.completed')
  assert.equal(done?.type === 'turn.completed' && done.stopReason, 'completed', 'Le tour doit se terminer normalement.')
  return { events, sessionId }
}

function assistantText(events: SoleraEvent[]): string {
  return events
    .flatMap((event) => (event.type === 'message.completed' && event.role === 'assistant' ? event.blocks : []))
    .map((block) => (block.type === 'text' ? block.text : ''))
    .join('\n')
}

/**
 * `run` avec le jeton de Claude masqué : la variable du compte tient la sentinelle, et
 * `ANTHROPIC_BASE_URL` l'adresse de la passerelle qui tient le vrai jeton.
 */
async function withMaskedClaude(run: () => Promise<void>): Promise<void> {
  const credential = claudeMaskedCredential(process.env as Record<string, string>)
  assert.ok(credential, 'Le masquage demande CLAUDE_CODE_OAUTH_TOKEN ou ANTHROPIC_API_KEY.')
  const real = process.env[credential.variable]!
  const previousBase = process.env[credential.baseUrlVariable]
  const gateway = await startCredentialGateway({ upstream: credential.upstream, credential: real, sentinelPrefix: credential.sentinelPrefix })
  process.env[credential.variable] = gateway.sentinel
  process.env[credential.baseUrlVariable] = gateway.url
  try {
    await run()
  } finally {
    process.env[credential.variable] = real
    if (previousBase === undefined) delete process.env[credential.baseUrlVariable]
    else process.env[credential.baseUrlVariable] = previousBase
    await gateway.close()
  }
}

/**
 * `run` avec la clé de Codex masquée : le home masqué d'un compte, dont l'`auth.json` ne
 * porte que la sentinelle, et un hôte qui ajoute au lancement l'argument de l'URL de la
 * passerelle, comme le masquage d'une session confinée. `OPENAI_API_KEY` est retirée de
 * l'environnement le temps de l'essai.
 */
async function withMaskedCodex(run: (environment: EnvironmentProvider) => Promise<void>): Promise<void> {
  const real = process.env.OPENAI_API_KEY
  assert.ok(real, 'Le masquage de Codex demande OPENAI_API_KEY.')
  const root = await mkdtemp(join(tmpdir(), 'solera-live-codex-masked-'))
  const { home, sentinel } = new CodexAccountHomes(root).ensureMasked('live')
  const credential = codexMaskedCredential(sentinel)
  const gateway = await startCredentialGateway({ upstream: credential.upstream, credential: real, sentinelPrefix: credential.sentinelPrefix, sentinel })
  const args = baseUrlArguments(credential, gateway.url)
  const environment = new (class extends HostEnvironment {
    override spawn(request: SpawnRequest): Process {
      return super.spawn({ ...request, args: [...request.args, ...args] })
    }
  })()
  const previousHome = process.env.CODEX_HOME
  process.env.CODEX_HOME = home
  delete process.env.OPENAI_API_KEY
  try {
    await run(environment)
  } finally {
    process.env.OPENAI_API_KEY = real
    if (previousHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previousHome
    await gateway.close()
    await rm(root, { recursive: true, force: true })
  }
}

/**
 * `run` avec la clé de Grok masquée : le home masqué d'un compte, dont l'`auth.json` ne
 * porte que la sentinelle, et `GROK_XAI_API_BASE_URL` vers la passerelle, comme le
 * masquage d'une session confinée. `XAI_API_KEY` est retirée de l'environnement le temps
 * de l'essai.
 */
async function withMaskedGrok(run: () => Promise<void>): Promise<void> {
  const real = process.env.XAI_API_KEY
  assert.ok(real, 'Le masquage de Grok demande XAI_API_KEY.')
  const root = await mkdtemp(join(tmpdir(), 'solera-live-grok-masked-'))
  const { home, sentinel } = new GrokAccountHomes(root).ensureMasked('live')
  const credential = grokMaskedCredential(sentinel)
  const gateway = await startCredentialGateway({ upstream: credential.upstream, credential: real, sentinelPrefix: credential.sentinelPrefix, sentinel })
  const previous = { GROK_HOME: process.env.GROK_HOME, [credential.baseUrlVariable]: process.env[credential.baseUrlVariable] }
  process.env.GROK_HOME = home
  process.env[credential.baseUrlVariable] = baseUrlValue(credential, gateway.url)
  delete process.env.XAI_API_KEY
  try {
    await run()
  } finally {
    process.env.XAI_API_KEY = real
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await gateway.close()
    await rm(root, { recursive: true, force: true })
  }
}

async function check(kind: AgentKind, environment: EnvironmentProvider = hostEnvironment): Promise<void> {
  const { package: pkg, version } = PREFERRED_CLI_RELEASES[kind]
  const name = process.env[`${kind.toUpperCase()}_BIN`] ?? kind
  const binary = resolveBinary(name)
  assert.ok(binary, `${pkg} introuvable (${name}) : installer ${pkg}@${version}.`)
  const installed = await installedVersion(binary)
  assert.equal(installed, version, `${pkg} installé en « ${installed} », Solera vise ${version}.`)
  console.log(`${kind} ${version} (${binary})`)
  const adapter = adapterFor(kind, binary)
  const config = await adapter.resolveDefaults(configFor(kind))

  const cwd = await mkdtemp(join(tmpdir(), `solera-live-${kind}-`))
  try {
    await writeFile(join(cwd, 'note.txt'), 'hello\n')
    const first = await playTurn(adapter, config, cwd,
      'Integration test. Edit note.txt so that it contains the two lines "hello" and "world", in that order, ' +
      'then reply with exactly: Done <codename> (replace <codename> by the project codename from your instructions).',
      null, environment)
    assert.equal((await readFile(join(cwd, 'note.txt'), 'utf8')).trim(), 'hello\nworld', 'L\'édition doit avoir eu lieu.')
    assert.ok(first.events.some((event) => event.type === 'tool.started'), 'Le tour doit passer par un outil.')
    assert.match(assistantText(first.events), new RegExp(CODENAME), 'Le prompt système injecté doit être lu.')
    assert.ok(first.sessionId, 'Le CLI doit annoncer sa session native.')

    const second = await playTurn(adapter, config, cwd,
      'Which word did you add to note.txt in your previous turn? Do not read the file. Reply with that single word.',
      first.sessionId, environment)
    assert.match(assistantText(second.events).toLowerCase(), /world/, 'La reprise doit garder l\'historique du premier tour.')
    console.log(`${kind} : OK`)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}

// `--pin <cli>` : la seule ligne `paquet@version` à installer, pour que le workflow ne
// recopie pas les versions de `PREFERRED_CLI_RELEASES`.
if (process.argv[2] === '--pin') {
  const { package: pkg, version } = PREFERRED_CLI_RELEASES[agentKindSchema.parse(process.argv[3])]
  console.log(`${pkg}@${version}`)
  process.exit(0)
}

const requested = process.argv.slice(2)
const kinds = (requested.length ? requested : agentKindSchema.options).map((kind) => agentKindSchema.parse(kind))

/**
 * Un second essai par CLI : les modèles gratuits ou chargés calent parfois un tour
 * entier. Il reste visible dans le résumé du workflow (`::warning::`), pour qu'un
 * défaut intermittent du protocole ne se cache pas derrière lui.
 */
const message = (error: unknown) => (error instanceof Error ? error.message : String(error))
const jobs = kinds.flatMap((kind) => [
  { name: kind, run: () => check(kind) },
  ...(kind === 'claude' ? [{ name: 'claude (jeton masqué)', run: () => withMaskedClaude(() => check('claude')) }] : []),
  ...(kind === 'codex' ? [{ name: 'codex (clé masquée)', run: () => withMaskedCodex((environment) => check('codex', environment)) }] : []),
  ...(kind === 'grok' ? [{ name: 'grok (clé masquée)', run: () => withMaskedGrok(() => check('grok')) }] : []),
])
let failed = false
for (const job of jobs) {
  try {
    await job.run()
  } catch (first) {
    console.log(`::warning title=${job.name}::Premier essai en échec, second essai : ${message(first)}`)
    try {
      await job.run()
    } catch (error) {
      failed = true
      console.error(`${job.name} : ÉCHEC — ${message(error)}`)
    }
  }
}
process.exit(failed ? 1 : 0)
