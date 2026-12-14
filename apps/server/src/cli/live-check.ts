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
import { ClaudeRunner } from '../agents/claude/runner.js'
import { resolveBinary } from '../agents/cli-binary.js'
import { CodexRunner } from '../agents/codex/runner.js'
import { GrokRunner } from '../agents/grok/runner.js'
import { launchOf } from '../agents/launch.js'
import { OpencodeRunner } from '../agents/opencode/runner.js'
import type { AgentRunner, RunnerContext } from '../agents/types.js'
import { hostEnvironment } from '../environments/host.js'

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
 * `<CLI>_MODEL`, sinon d'un défaut bon marché. La version installée doit être
 * exactement celle de `PREFERRED_CLI_RELEASES` : un écart ferait passer pour vert un
 * CLI qui n'est pas celui que les utilisateurs reçoivent.
 *
 * Les identifiants viennent de l'environnement, comme pour une session de l'hôte :
 * `CLAUDE_CODE_OAUTH_TOKEN` ou `ANTHROPIC_API_KEY`, la connexion de `codex login`,
 * `XAI_API_KEY`. OpenCode passe par son modèle gratuit, sans identifiant.
 */

const TURN_TIMEOUT_MS = 300_000
const CODENAME = 'ZEPHYR-9'

/** Un modèle peu coûteux par CLI ; vide laisse le CLI choisir. */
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

function createRunner(kind: AgentKind, ctx: RunnerContext): AgentRunner {
  switch (kind) {
    case 'claude': return new ClaudeRunner(ctx)
    case 'codex': return new CodexRunner(ctx)
    case 'opencode': return new OpencodeRunner(ctx)
    case 'grok': return new GrokRunner(ctx)
  }
}

async function installedVersion(binary: string): Promise<string> {
  const launch = launchOf(binary)
  const { stdout } = await promisify(execFile)(launch.command, [...launch.args, '--version'], { timeout: 30_000 })
  return stdout.trim()
}

interface Turn {
  events: SoleraEvent[]
  sessionId: string
}

/** Un tour complet sur un runner neuf, permissions et questions acceptées d'office. */
async function playTurn(kind: AgentKind, binary: string, cwd: string, prompt: string, resumeSessionId: string | null): Promise<Turn> {
  const events: SoleraEvent[] = []
  let sessionId = resumeSessionId ?? ''
  let finish: (error?: Error) => void = () => {}
  const completed = new Promise<void>((resolve, reject) => { finish = (error) => (error ? reject(error) : resolve()) })
  const runner: AgentRunner = createRunner(kind, {
    conversationId: `live-${kind}`, cwd, binary, environment: hostEnvironment,
    attachmentsRoot: cwd, prototypesDir: null, resumeSessionId, config: configFor(kind),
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
    await runner.start()
    await runner.send(prompt, [], [], [])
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

async function check(kind: AgentKind): Promise<void> {
  const { package: pkg, version } = PREFERRED_CLI_RELEASES[kind]
  const name = process.env[`${kind.toUpperCase()}_BIN`] ?? (kind === 'opencode' ? 'opencode' : kind)
  const binary = resolveBinary(name)
  assert.ok(binary, `${pkg} introuvable (${name}) : installer ${pkg}@${version}.`)
  const installed = await installedVersion(binary)
  assert.ok(installed.includes(version), `${pkg} installé en « ${installed} », Solera vise ${version}.`)
  console.log(`${kind} ${version} (${binary})`)

  const cwd = await mkdtemp(join(tmpdir(), `solera-live-${kind}-`))
  try {
    await writeFile(join(cwd, 'note.txt'), 'hello\n')
    const first = await playTurn(kind, binary, cwd,
      'Integration test. Edit note.txt so that it contains the two lines "hello" and "world", in that order, ' +
      'then reply with exactly: Done <codename> (replace <codename> by the project codename from your instructions).',
      null)
    assert.equal((await readFile(join(cwd, 'note.txt'), 'utf8')).trim(), 'hello\nworld', 'L\'édition doit avoir eu lieu.')
    assert.ok(first.events.some((event) => event.type === 'tool.started'), 'Le tour doit passer par un outil.')
    assert.match(assistantText(first.events), new RegExp(CODENAME), 'Le prompt système injecté doit être lu.')
    assert.ok(first.sessionId, 'Le CLI doit annoncer sa session native.')

    const second = await playTurn(kind, binary, cwd,
      'Which word did you add to note.txt in your previous turn? Do not read the file. Reply with that single word.',
      first.sessionId)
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
let failed = false
for (const kind of kinds) {
  try {
    await check(kind)
  } catch (first) {
    console.log(`::warning title=${kind}::Premier essai en échec, second essai : ${message(first)}`)
    try {
      await check(kind)
    } catch (error) {
      failed = true
      console.error(`${kind} : ÉCHEC — ${message(error)}`)
    }
  }
}
process.exit(failed ? 1 : 0)
