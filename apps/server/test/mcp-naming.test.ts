import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BUILTIN_MCP_SERVER_NAME, type McpServer } from '@solera/protocol'
import { BUILTIN_MCP_SERVER_ID, BUILTIN_MCP_TOOL_TIMEOUT_SEC, builtinMcpServer } from '../src/agents/mcp-builtin.js'
import { MAX_WAIT_SECONDS } from '../src/conversations/global-read-mcp-tools.js'
import { LONGEST_REQUEST_WAIT_MS } from '../src/mcp/requests.js'
import { toCodexThreadConfig } from '../src/agents/codex/mcp.js'
import { toOpencodeConfig } from '../src/agents/opencode/config.js'

test('Codex nomme sa session sans accord, et rien d’autre ne passe ainsi', () => {
  const builtin = builtinMcpServer({ baseUrl: 'http://127.0.0.1:7517', token: 'solera_mcp_x' })
  // C'est l'identifiant du serveur intégré qui compte : un serveur tiers n'en profite pas.
  const thirdParty: McpServer = { ...builtin, id: 'external', name: 'external' }
  const servers = toCodexThreadConfig([builtin, thirdParty]).mcp_servers as Record<string, Record<string, unknown>>
  assert.deepEqual(servers[BUILTIN_MCP_SERVER_NAME]!.tools, { rename_session: { approval_mode: 'approve' } })
  assert.equal(servers[BUILTIN_MCP_SERVER_NAME]!.default_tools_approval_mode, undefined)
  assert.equal(servers.external!.tools, undefined)
  // Le serveur intégré part en HTTP, jeton en en-tête.
  assert.equal(servers[BUILTIN_MCP_SERVER_NAME]!.url, 'http://127.0.0.1:7517/api/v1/mcp')
  assert.deepEqual(servers[BUILTIN_MCP_SERVER_NAME]!.http_headers, { Authorization: 'Bearer solera_mcp_x' })
  assert.equal(builtin.id, BUILTIN_MCP_SERVER_ID)
})

test('Codex attend les outils du serveur intégré plus longtemps que le relais', () => {
  const builtin = builtinMcpServer({ baseUrl: 'http://127.0.0.1:7517', token: 'solera_mcp_x' })
  const thirdParty: McpServer = { ...builtin, id: 'external', name: 'external' }
  const servers = toCodexThreadConfig([builtin, thirdParty]).mcp_servers as Record<string, Record<string, unknown>>
  assert.equal(servers[BUILTIN_MCP_SERVER_NAME]!.tool_timeout_sec, BUILTIN_MCP_TOOL_TIMEOUT_SEC)
  assert.ok(BUILTIN_MCP_TOOL_TIMEOUT_SEC * 1000 > LONGEST_REQUEST_WAIT_MS)
  assert.ok(BUILTIN_MCP_TOOL_TIMEOUT_SEC > MAX_WAIT_SECONDS)
  // Un serveur tiers garde le défaut de Codex.
  assert.equal(servers.external!.tool_timeout_sec, undefined)
})

test('opencode attend les outils du serveur intégré plus longtemps que leurs propres délais', () => {
  const builtin = builtinMcpServer({ baseUrl: 'http://127.0.0.1:7517', token: 'solera_mcp_x' })
  const thirdParty: McpServer = { ...builtin, id: 'external', name: 'external' }
  const config = toOpencodeConfig({
    config: { agent: 'opencode', permissions: {}, additionalDirectories: [] } as never,
    mcpServers: [builtin, thirdParty],
    skillRoots: [],
    extraDirs: [],
    inside: (path) => path,
  })
  const servers = config.mcp as Record<string, { timeout?: number }>
  assert.equal(servers[BUILTIN_MCP_SERVER_NAME]!.timeout, BUILTIN_MCP_TOOL_TIMEOUT_SEC * 1000)
  // Un serveur tiers garde le défaut d'opencode.
  assert.equal(servers.external!.timeout, undefined)
})
