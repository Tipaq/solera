import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DEFAULT_CLAUDE_CONFIG, type McpServer } from '@solera/protocol'
import { ClaudeRunner } from '../src/agents/claude/runner.js'
import type { RunnerContext } from '../src/agents/types.js'
import { hostEnvironment } from '../src/environments/host.js'

// Le vrai SDK construit la ligne de commande et le canal de contrôle ; seul le CLI est
// remplacé. Il note son argv et chaque requête de contrôle reçue.
const cli = `
import { appendFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
writeFileSync('launch.json', JSON.stringify(process.argv.slice(2)));
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.type === 'control_request') {
    appendFileSync('control.jsonl', JSON.stringify(message.request) + '\\n');
    process.stdout.write(JSON.stringify({
      type: 'control_response',
      response: { subtype: 'success', request_id: message.request_id,
        response: { commands: [], models: [], agents: [], mcpServers: [], added: [], removed: [], errors: {} } }
    }) + '\\n');
  }
}
`

const TOKEN = 'solera_mcp_jeton-de-test'
const server: McpServer = {
  id: 'builtin',
  name: 'solera',
  enabled: true,
  transport: { type: 'http', url: 'http://127.0.0.1:7517/api/v1/mcp', headers: { Authorization: `Bearer ${TOKEN}` } },
  createdAt: 0,
  updatedAt: 0,
}

test('Claude : les serveurs MCP partent par le canal de contrôle, jamais dans l\'argv (#708)', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'solera-claude-mcp-'))
  const binary = join(cwd, 'claude.mjs')
  await writeFile(binary, cli)
  const ctx: RunnerContext = {
    conversationId: 'test', cwd, binary, environment: hostEnvironment, config: DEFAULT_CLAUDE_CONFIG, resumeSessionId: null,
    attachmentsRoot: cwd, prototypesDir: null,
    projectOverview: () => null, maskedInstructionRoots: () => [], memoryDir: () => null,
    resolveMcpServers: () => ({ servers: [server], failures: [] }), skillRoots: () => [],
    emit: () => {}, setStatus: () => {}, setAgentSessionId: () => {},
    updateConfig: () => {}, openPermissionRequest: () => 'permission', closePermissionRequest: () => {},
  }
  const runner = new ClaudeRunner(ctx)
  t.after(async () => {
    await runner.stop()
    await rm(cwd, { recursive: true, force: true })
  })
  await runner.start()

  // Envoyée sans être attendue par `start` : le CLI la traite avant le premier message.
  type Request = { subtype: string, servers?: unknown }
  let set: Request | undefined
  const deadline = Date.now() + 5000
  while (!set && Date.now() < deadline) {
    const requests = (await readFile(join(cwd, 'control.jsonl'), 'utf8').catch(() => ''))
      .trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Request)
    set = requests.find((request) => request.subtype === 'mcp_set_servers')
    if (!set) await new Promise((resolve) => setTimeout(resolve, 10))
  }
  const args = JSON.parse(await readFile(join(cwd, 'launch.json'), 'utf8')) as string[]
  assert.ok(!args.join(' ').includes(TOKEN), 'le jeton ne doit pas figurer dans l\'argv')
  assert.ok(!args.some((arg) => arg.startsWith('--mcp-config')))
  assert.deepEqual(set?.servers, {
    solera: { type: 'http', url: 'http://127.0.0.1:7517/api/v1/mcp', headers: { Authorization: `Bearer ${TOKEN}` } },
  })
})
