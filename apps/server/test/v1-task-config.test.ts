import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ApiTokenRow, ProjectRow } from '@solera/db'
import { DEFAULT_CLAUDE_CONFIG, DEFAULT_CODEX_CONFIG, EMPTY_CONFIG_LAYER, type AgentConfig, type CreateTaskBody } from '@solera/protocol'
import type { AgentRegistry } from '../src/agents/registry.js'
import { HttpError } from '../src/http/errors.js'
import { resolveTaskConfig } from '../src/http/v1/config.js'

const registry = { adapter: () => ({ resolveDefaults: async (config: AgentConfig) => config }) } as unknown as AgentRegistry
const project = { defaultConfig: null } as ProjectRow
const token = (config: AgentConfig) =>
  ({ agent: config.agent, config: JSON.stringify(config), scopes: JSON.stringify(['tasks:write', 'tasks:autonomous']) }) as ApiTokenRow
const body = { prompt: 'Range.' } as CreateTaskBody
const refused = (err: unknown) => err instanceof HttpError && err.code === 'config_bypass_forbidden'

test('D15 : une tâche de l’API ne tourne jamais en bypass, même avec la portée tasks:autonomous', async () => {
  const bypass = { ...DEFAULT_CLAUDE_CONFIG, permissionMode: 'bypassPermissions' as const }
  for (const confined of [false, true]) {
    await assert.rejects(resolveTaskConfig(registry, token(bypass), project, body, EMPTY_CONFIG_LAYER, confined), refused)
  }
  // Codex sans bac à sable ni demande : seulement confiné, où celui de Solera le remplace.
  const codex = { ...DEFAULT_CODEX_CONFIG, askForApproval: 'never' as const, sandbox: 'danger-full-access' as const }
  await assert.rejects(resolveTaskConfig(registry, token(codex), project, body, EMPTY_CONFIG_LAYER, false), refused)
  assert.equal((await resolveTaskConfig(registry, token(codex), project, body, EMPTY_CONFIG_LAYER, true)).agent, 'codex')
  // L'auto mode passe.
  const auto = { ...DEFAULT_CLAUDE_CONFIG, permissionMode: 'auto' as const }
  assert.equal((await resolveTaskConfig(registry, token(auto), project, body, EMPTY_CONFIG_LAYER, false)).agent, 'claude')
})
