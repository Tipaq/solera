import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { MACHINE_WORKSPACE_ENVIRONMENT, type AgentKind } from '@solera/protocol'
import { transcriptFolderName, transcriptPath, type TranscriptHome } from '../../agents/claude/transcript.js'
import { gitIdentityEnv } from '../../git/exec.js'
import { AGENT_NAMES } from '../engines.js'
import { EnvironmentUnavailableError } from '../provider.js'
import { maskedSentinelOf } from '../../codex-accounts/homes.js'
import { maskedGrokSentinelOf } from '../../grok-accounts/homes.js'
import { claudeMaskedCredential, CODEX_API_KEY_VARIABLE, codexMaskedCredential, GROK_API_KEY_VARIABLE, grokMaskedCredential } from './egress/masking.js'
import { enclosingRepo } from './git.js'
import type { ConfinementScope } from './plan.js'
import { assertNoRunLaterLink } from './run-later.js'

/**
 * Ce que git reçoit dans le bac à sable : l'identité de l'utilisateur, et pas
 * d'entretien automatique, qui réécrirait `packed-refs` dans un dossier commun en
 * lecture seule et se plaindrait à chaque commit.
 */
function gitEnv(cwd: string): Record<string, string> {
  return {
    ...gitIdentityEnv(cwd),
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'gc.auto',
    GIT_CONFIG_VALUE_0: '0',
    GIT_CONFIG_KEY_1: 'maintenance.auto',
    GIT_CONFIG_VALUE_1: 'false',
  }
}

/**
 * Refuse un dossier de travail situé dans un dépôt sans en être la racine (un projet
 * en sous-dossier) : l'agent pourrait y faire `git init` et poser une config que git
 * exécuterait sur l'hôte, et le `.git` vide qui l'en empêche ailleurs ferait aussi
 * refuser le dossier au git de l'hôte.
 */
function assertConfinable(cwd: string): void {
  if (existsSync(join(cwd, '.git')) || !enclosingRepo(cwd)) return
  throw new EnvironmentUnavailableError(
    MACHINE_WORKSPACE_ENVIRONMENT,
    'A confined session cannot run in a subfolder of a git repository.',
    { code: 'confinement_subfolder' },
  )
}

export interface SessionScopeInput {
  agent: AgentKind
  cwd: string
  /** Les worktrees liés à la session, que le CLI reçoit comme dossiers en plus. */
  workTrees: string[]
  /** Ce que `accountEnv` a posé : le jeton de Claude, le home du compte Codex ou Grok. */
  accountEnv: Record<string, string>
  memoryDir: string | null
  skillRoots: string[]
  prototypesDir: string | null
  /** Où vivent les transcripts de Claude : ceux de l'hôte, ou dans le cluster ceux du volume de données (#312). */
  transcripts?: TranscriptHome
  /** Les secrets que le projet laisse voir à ses agents (#403), déjà lus de l'hôte par `agentSecrets`. */
  secrets?: Record<string, string>
  /** Le masquage du jeton de compte est-il actif pour ce CLI (D12, #423) ? */
  masking?: boolean
}

function withoutKeys(env: Record<string, string>, taken: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !(key in taken)))
}

/** Ce que Claude lit de l'utilisateur dans `~/.claude`, sans connexion ni secret. */
const CLAUDE_USER_FILES = ['CLAUDE.md', 'skills', 'agents', 'commands', 'output-styles']


function refuse(code: string, agent: AgentKind, message: string): never {
  throw new EnvironmentUnavailableError(MACHINE_WORKSPACE_ENVIRONMENT, message, { code, params: { agent: AGENT_NAMES[agent] } })
}

/** Ce que le masquage demande à chaque CLI à home de compte. */
const MASKED_ACCOUNTS = {
  codex: { variable: CODEX_API_KEY_VARIABLE, login: 'ChatGPT', sentinelOf: maskedSentinelOf, credential: codexMaskedCredential },
  grok: { variable: GROK_API_KEY_VARIABLE, login: 'grok.com', sentinelOf: maskedGrokSentinelOf, credential: grokMaskedCredential },
}

/**
 * Le jeton masqué d'un compte Codex ou Grok, ou le refus : une clé d'API, que
 * `accountEnv` passe avec le home masqué du compte, dont l'`auth.json` ne porte que la
 * sentinelle (#678, #679). Une connexion ChatGPT ou grok.com, qui rafraîchit son jeton,
 * ne se masque pas.
 */
function maskedAccount(agent: 'codex' | 'grok', home: string, accountEnv: Record<string, string>) {
  const masked = MASKED_ACCOUNTS[agent]
  if (!accountEnv[masked.variable]) {
    throw new EnvironmentUnavailableError(
      MACHINE_WORKSPACE_ENVIRONMENT,
      'Credential masking is on for {agent}, and this account signs in with {login}, whose token refreshes and cannot be masked: the session is refused rather than run with its token in the clear.',
      { code: 'credential_masking_refreshing_account', params: { agent: AGENT_NAMES[agent], login: masked.login } },
    )
  }
  const sentinel = masked.sentinelOf(home)
  if (!sentinel) {
    const detail = `the masked home ${home} holds no sentinel`
    throw new EnvironmentUnavailableError(MACHINE_WORKSPACE_ENVIRONMENT, detail, { code: 'credential_masking_failed', params: { detail } })
  }
  return masked.credential(sentinel)
}

/**
 * Ce qu'une session confinée voit de l'hôte, selon son agent. Lève quand elle ne peut
 * pas tourner confinée : elle ne retombe jamais sur la connexion du CLI de l'hôte, qui
 * vit dans un dossier personnel que le confinement cache.
 *
 * - Claude : son jeton passe par variable ; ses transcripts de ce dossier de travail,
 *   montés depuis l'hôte, survivent au home privé (la reprise et la resynchronisation
 *   les lisent là) ; les consignes et les skills de l'utilisateur sont lisibles.
 * - Codex et Grok : le home du compte, monté en écriture (le CLI y rafraîchit sa
 *   connexion et y écrit ses fils), et lui seul (#139) ; jeton masqué, le home masqué
 *   du compte, sans la vraie clé (#678, #679).
 * - OpenCode : pas encore de compte isolé, donc pas de confinement.
 *
 * Masquage actif (D12, #423) : le jeton de Claude et la clé d'API de Codex et de Grok
 * passent par une passerelle, et un compte qui ne se masque pas (une connexion ChatGPT
 * ou grok.com) est refusé, jamais lancé avec son jeton.
 */
export function sessionScope(input: SessionScopeInput): ConfinementScope {
  const { agent, accountEnv } = input
  assertConfinable(input.cwd)
  for (const dir of [input.cwd, ...input.workTrees]) assertNoRunLaterLink(dir)
  const writable = [...(input.memoryDir ? [input.memoryDir] : []), ...(input.prototypesDir ? [input.prototypesDir] : [])]
  // Pas les pièces jointes : leur dossier mêle tous les projets (voir `shareAttachments`).
  const readable = [...input.skillRoots]
  const homeLinks: ConfinementScope['homeLinks'] = []
  const masked: NonNullable<ConfinementScope['masked']> = []
  if (agent === 'opencode') {
    refuse('confinement_agent_unsupported', agent, 'OpenCode has no isolated account yet: it cannot run confined.')
  }
  if (agent === 'claude') {
    if (!accountEnv.CLAUDE_CODE_OAUTH_TOKEN && !accountEnv.ANTHROPIC_API_KEY) {
      refuse('confinement_account_required', agent, 'A confined session needs one of your Solera accounts, not the CLI login.')
    }
    const credential = input.masking ? claudeMaskedCredential(accountEnv) : null
    if (credential) masked.push(credential)
    const transcripts = dirname(transcriptPath(input.cwd, 'session', input.transcripts))
    const configDir = dirname(dirname(transcripts))
    mkdirSync(transcripts, { recursive: true })
    writable.push(transcripts)
    homeLinks.push({ path: join('.claude', 'projects', transcriptFolderName(input.cwd)), target: transcripts })
    for (const name of CLAUDE_USER_FILES) {
      const path = join(configDir, name)
      if (!existsSync(path)) continue
      readable.push(path)
      homeLinks.push({ path: join('.claude', name), target: path })
    }
  } else {
    const variable = agent === 'codex' ? 'CODEX_HOME' : 'GROK_HOME'
    const home = accountEnv[variable]
    if (!home) {
      refuse('confinement_account_required', agent, 'A confined session needs one of your Solera accounts, not the CLI login.')
    }
    // La clé passée par `accountEnv` se masque même si la bascule s'est éteinte depuis :
    // elle n'entre jamais en clair dans le bac à sable.
    if (input.masking || accountEnv[MASKED_ACCOUNTS[agent].variable]) masked.push(maskedAccount(agent, home, accountEnv))
    writable.push(home)
  }
  return {
    workspaces: [input.cwd, ...input.workTrees],
    writable,
    readable,
    homeLinks,
    // Sous ce que Solera pose : le compte de la session et l'identité git priment.
    env: { ...withoutKeys(input.secrets ?? {}, accountEnv), ...gitEnv(input.cwd) },
    ...(masked.length > 0 ? { masked } : {}),
  }
}
