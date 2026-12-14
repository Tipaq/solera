import assert from 'node:assert/strict'
import test from 'node:test'
import type { ThreadItem } from '@solera/codex-bindings/v2'
import type { ToolPart } from '@solera/opencode-bindings'
import { completedItem } from '../src/agents/codex/item-events.js'
import { describeEdit as describeCodexEdit } from '../src/agents/codex/file-edits.js'
import { toOpencodeConfig } from '../src/agents/opencode/config.js'
import { describePermission, fileEdits } from '../src/agents/opencode/tools.js'
import { fileUrlInside } from '../src/agents/paths.js'
import { DevcontainerEnvironment, type RunningContainer } from '../src/environments/devcontainer/environment.js'
import { ephemeralMounts } from '../src/environments/devcontainer/ephemeral.js'
import type { EnvironmentProvider } from '../src/environments/provider.js'

function container(overrides: Partial<RunningContainer> = {}): RunningContainer {
  return {
    id: 'c0ffee',
    user: 'node',
    loginShell: '/bin/bash',
    workspace: '/home/me/project',
    remoteWorkspaceFolder: '/workspaces/project',
    solerasMounts: true,
    env: {},
    agents: new Map(),
    hostAddress: 'host.docker.internal',
    ...overrides,
  }
}

test("le dev container voit les dossiers de l'hôte à leur chemin, ou le seul projet là où il le monte", () => {
  const environment = new DevcontainerEnvironment(container(), 'docker', {})
  assert.equal(environment.pathInside('/home/me/project/src'), '/home/me/project/src')
  assert.equal(environment.pathOutside('/home/me/project/src/a.ts'), '/home/me/project/src/a.ts')

  // Sans les montages de Solera, seul le dossier du projet existe, là où le devcontainer.json le monte.
  const foreign = new DevcontainerEnvironment(container({ solerasMounts: false }), 'docker', {})
  assert.equal(foreign.pathInside('/home/me/project/src'), '/workspaces/project/src')
  assert.equal(foreign.pathInside('/home/me/other'), '/home/me/other', 'hors du projet : tel quel')
  assert.equal(foreign.pathOutside('/workspaces/project/src/a.ts'), '/home/me/project/src/a.ts')
  assert.equal(foreign.pathOutside('/opt/solera/agents/claude'), '/opt/solera/agents/claude', 'sans équivalent : tel quel')
  assert.equal(foreign.pathOutside('src/a.ts'), 'src/a.ts', 'un chemin relatif reste relatif')
})

test("le conteneur d'une session confinée monte ses dossiers à leur chemin de l'hôte", () => {
  const plan = { writable: ['/data/worktrees/feat'], readable: ['/data/memory'], protected: [], homeLinks: [], env: {}, placeholders: [] }
  const mounts = ephemeralMounts(plan, '/data/worktrees/feat', { source: '/data/agents', target: '/opt/solera/agents' })
  assert.equal(mounts.workspaceMount, 'type=bind,source=/data/worktrees/feat,target=/data/worktrees/feat')
  assert.ok(mounts.mounts.includes('type=bind,source=/data/memory,target=/data/memory,readonly'))
  assert.ok(mounts.mounts.includes('type=bind,source=/data/agents,target=/opt/solera/agents,readonly'))
})

/** Un environnement qui voit l'hôte du test sous `/inside`, comme un CLI dans un autre système de fichiers. */
const mounted = {
  pathInside: (path: string) => `/inside${path}`,
  pathOutside: (path: string) => (path.startsWith('/inside/') ? path.slice('/inside'.length) : path),
} as EnvironmentProvider

test('un fichier mentionné part au CLI en URL file:// de son environnement', () => {
  assert.equal(fileUrlInside(mounted, '/data/a b.md'), 'file:///inside/data/a%20b.md')
})

test("Codex : un fichier édité ou une image vue dans le conteneur sont ramenés sur l'hôte", () => {
  const item = {
    type: 'fileChange',
    id: 'patch',
    status: 'completed',
    changes: [{ path: '/inside/projet/src/a.ts', kind: { type: 'update', move_path: null }, diff: '@@ -1 +1 @@\n-a\n+b\n' }],
  } as unknown as ThreadItem
  const events = completedItem(item, '/projet', 10, null, mounted.pathOutside)
  const edited = events.find((event) => event.type === 'file.edited')
  assert.deepEqual(edited && 'path' in edited ? edited.path : null, 'src/a.ts')
  // Relu dans le journal, sans environnement : le chemin reste celui du CLI.
  assert.equal(describeCodexEdit({ item }, '/inside/projet', 'src/a.ts').kind, 'patch')
})

test("OpenCode : configuration en chemins du conteneur, permissions et éditions en chemins de l'hôte", () => {
  const config = toOpencodeConfig({
    config: { agent: 'opencode', permissions: {}, additionalDirectories: [] } as never,
    mcpServers: [],
    skillRoots: ['/skills/global'],
    extraDirs: ['/extra', '/attachments'],
    inside: mounted.pathInside,
  })
  assert.deepEqual(Object.keys(config.permission && typeof config.permission === 'object' ? (config.permission as { external_directory: object }).external_directory : {}), [
    '/inside/extra/**',
    '/inside/attachments/**',
    '/inside/skills/global/**',
  ])
  assert.deepEqual((config as { skills?: { paths: string[] } }).skills?.paths, ['/inside/skills/global/skills'])

  const permission = describePermission('edit', [], { filepath: '/inside/projet/src/a.ts' }, '/projet', mounted.pathOutside)
  assert.equal((permission.input as { file_path: string }).file_path, 'src/a.ts')

  const part = {
    type: 'tool',
    tool: 'write',
    callID: 'w',
    state: { status: 'completed', input: { filePath: '/inside/projet/b.ts', content: 'x' }, metadata: { exists: false } },
  } as unknown as ToolPart
  assert.deepEqual(fileEdits(part, '/projet', mounted.pathOutside).map((event) => 'path' in event && event.path), ['b.ts'])
})
