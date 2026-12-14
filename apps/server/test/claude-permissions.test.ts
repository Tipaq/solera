import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DEFAULT_CLAUDE_CONFIG } from '@solera/protocol'
import { ClaudeRunner } from '../src/agents/claude/runner.js'
import type { RunnerContext } from '../src/agents/types.js'
import { hostEnvironment } from '../src/environments/host.js'

// Le vrai SDK construit la ligne de commande ; seul le CLI est remplacé, pour vérifier
// le contrat de lancement sans compte Claude ni quota consommé.
const cli = `
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
writeFileSync('launch.json', JSON.stringify(process.argv.slice(2)));
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.type === 'control_request') {
    process.stdout.write(JSON.stringify({
      type: 'control_response',
      response: { subtype: 'success', request_id: message.request_id,
        response: { commands: [], models: [], agents: [], mcpServers: [] } }
    }) + '\\n');
  }
}
`

for (const mode of ['manual', 'bypassPermissions'] as const) {
  for (const resume of [null, '00000000-0000-4000-8000-000000000001']) {
    test(`Claude : lancement ${mode}, reprise=${Boolean(resume)}`, async (t) => {
      const cwd = await mkdtemp(join(tmpdir(), 'solera-claude-permissions-'))
      const binary = join(cwd, 'claude.mjs')
      await writeFile(binary, cli)
      const config = { ...DEFAULT_CLAUDE_CONFIG, permissionMode: mode }
      const ctx: RunnerContext = {
        conversationId: 'test', cwd, binary, environment: hostEnvironment, config, resumeSessionId: resume,
        attachmentsRoot: cwd, prototypesDir: null,
        projectOverview: () => null, maskedInstructionRoots: () => [], memoryDir: () => null,
        resolveMcpServers: () => ({ servers: [], failures: [] }), skillRoots: () => [],
        emit: () => {}, setStatus: () => {}, setAgentSessionId: () => {},
        updateConfig: () => {}, openPermissionRequest: () => 'permission', closePermissionRequest: () => {},
      }
      const runner = new ClaudeRunner(ctx)
      t.after(async () => {
        await runner.stop()
        await rm(cwd, { recursive: true, force: true })
      })
      await runner.start()
      let args: string[] | null = null
      const deadline = Date.now() + 5000
      while (!args && Date.now() < deadline) {
        args = await readFile(join(cwd, 'launch.json'), 'utf8').then(JSON.parse).catch(() => null)
        if (!args) await new Promise((resolve) => setTimeout(resolve, 10))
      }
      assert.ok(args, 'le SDK doit lancer le CLI')
      assert.ok(args.includes(`--permission-mode=${mode === 'manual' ? 'default' : mode}`))
      assert.equal(args.includes('--allow-dangerously-skip-permissions'), mode === 'bypassPermissions')
      assert.equal(args.includes(`--resume=${resume}`), resume !== null)

      // Dans les deux sens, changer de mode doit relancer le CLI : pas d'application à
      // chaud sur la seule foi d'une réponse de contrôle.
      const nextMode = mode === 'manual' ? 'bypassPermissions' : 'manual'
      assert.equal(await runner.applyConfig({ ...config, permissionMode: nextMode }), false)
      assert.equal(runner.appliedConfig.permissionMode, mode)
    })
  }
}

// Un CLI qui démarre dans un autre mode que l'auto mode demandé, comme le ferait Claude
// Code pour un compte ou un modèle qui n'y a pas droit.
const fallbackCli = `
import { createInterface } from 'node:readline';
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.type === 'control_request') {
    process.stdout.write(JSON.stringify({
      type: 'control_response',
      response: { subtype: 'success', request_id: message.request_id,
        response: { commands: [], models: [], agents: [], mcpServers: [] } }
    }) + '\\n');
  } else if (message.type === 'user') {
    process.stdout.write(JSON.stringify({
      type: 'system', subtype: 'init', session_id: '00000000-0000-4000-8000-000000000002',
      permissionMode: 'default', model: 'claude-test', claude_code_version: '0.0.0',
      cwd: process.cwd(), tools: [], mcp_servers: [], slash_commands: [], apiKeySource: 'none',
      output_style: 'default', skills: [], plugins: [], uuid: '00000000-0000-4000-8000-000000000003'
    }) + '\\n');
  }
}
`

for (const autonomous of [true, false]) {
  test(`Claude : auto mode refusé par le CLI, session ${autonomous ? 'seule arrêtée' : 'ouverte par une personne laissée'} (D15)`, async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), 'solera-claude-auto-'))
    const binary = join(cwd, 'claude.mjs')
    await writeFile(binary, fallbackCli)
    const errors: string[] = []
    const ctx: RunnerContext = {
      conversationId: 'test', cwd, binary, environment: hostEnvironment,
      config: { ...DEFAULT_CLAUDE_CONFIG, permissionMode: 'auto' }, resumeSessionId: null, autonomous,
      attachmentsRoot: cwd, prototypesDir: null,
      projectOverview: () => null, maskedInstructionRoots: () => [], memoryDir: () => null,
      resolveMcpServers: () => ({ servers: [], failures: [] }), skillRoots: () => [],
      emit: (event) => {
        if (event.type === 'error') errors.push(event.code)
      },
      setStatus: () => {}, setAgentSessionId: () => {},
      updateConfig: () => {}, openPermissionRequest: () => 'permission', closePermissionRequest: () => {},
    }
    const runner = new ClaudeRunner(ctx)
    t.after(async () => {
      await runner.stop()
      await rm(cwd, { recursive: true, force: true })
    })
    await runner.start()
    await runner.send('Bonjour', [], [], [])
    const deadline = Date.now() + 3000
    while (errors.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
    assert.deepEqual(errors, autonomous ? ['auto_mode_unavailable'] : [])
  })
}
