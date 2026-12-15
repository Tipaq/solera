import assert from 'node:assert/strict'
import { test } from 'node:test'
import { agentKindSchema, isolationProfileSchema, toolchainSchema, type AgentKind } from '@solera/protocol'
import { ALL_ENGINE_MODULES, currentOs, ENGINES, satisfies, type PlatformFacts, type ResolveRequest } from '../src/environments/engines.js'
import { resolve } from '../src/environments/resolver.js'

/** Les plateformes de la matrice : les quatre systèmes, et le cluster. */
const PLATFORMS: Record<string, Omit<PlatformFacts, 'nativeConfinement' | 'devcontainer'>> = {
  linux: { os: 'linux', cluster: false },
  wsl: { os: 'wsl', cluster: false },
  macos: { os: 'macos', cluster: false },
  windows: { os: 'windows', cluster: false },
  k8s: { os: 'linux', cluster: true },
}

/**
 * Ce que chaque plateforme fait de chaque demande, pour un projet qui a un dev container
 * et une machine où le confinement natif démarre. `pod:` : un moteur de pod, qui ne
 * porte que Claude. `sealed` : sur l'hôte, Linux et WSL (#630), dans un cluster, un pod
 * de session (#631), et sous Docker Engine, un conteneur de session (#740) ; pas encore
 * macOS, ni sur l'hôte (seatbelt) ni sous Docker Desktop.
 */
const EXPECTED: Record<string, Record<string, string>> = {
  linux: {
    'machine.open': 'process',
    'machine.workspace': 'bwrap',
    'machine.sealed': 'bwrap-sealed',
    'devcontainer.open': 'docker-project',
    'devcontainer.workspace': 'docker-session',
    'devcontainer.sealed': 'docker-session-sealed',
  },
  wsl: {
    'machine.open': 'process',
    'machine.workspace': 'bwrap',
    'machine.sealed': 'bwrap-sealed',
    'devcontainer.open': 'docker-project',
    'devcontainer.workspace': 'docker-session',
    'devcontainer.sealed': 'docker-session-sealed',
  },
  macos: {
    'machine.open': 'process',
    'machine.workspace': 'seatbelt',
    'machine.sealed': '!sealed_platform',
    'devcontainer.open': 'docker-project',
    'devcontainer.workspace': 'docker-session',
    'devcontainer.sealed': '!sealed_docker_desktop',
  },
  windows: {
    'machine.open': 'process',
    'machine.workspace': '!confinement_platform',
    'machine.sealed': '!confinement_platform',
    'devcontainer.open': '!devcontainer_windows',
    'devcontainer.workspace': '!devcontainer_windows',
    'devcontainer.sealed': '!devcontainer_windows',
  },
  // Rien ne tourne dans le pod de Solera (#408).
  k8s: {
    'machine.open': '!machine_in_cluster',
    'machine.workspace': '!machine_in_cluster',
    'machine.sealed': '!machine_in_cluster',
    'devcontainer.open': 'pod:pod-project',
    'devcontainer.workspace': 'pod:pod-session',
    'devcontainer.sealed': 'pod:pod-session-sealed',
  },
}

function facts(name: string, over: Partial<PlatformFacts> = {}): PlatformFacts {
  return { ...PLATFORMS[name]!, devcontainer: true, nativeConfinement: () => null, ...over }
}

function request(key: string, agent: AgentKind | null = 'claude', modules = ALL_ENGINE_MODULES): ResolveRequest {
  const [toolchain, profile] = key.split('.') as [ResolveRequest['toolchain'], ResolveRequest['profile']]
  return { toolchain, profile, agent, modules }
}

function outcome(key: string, platform: PlatformFacts, agent: AgentKind | null = 'claude'): string {
  const resolution = resolve(request(key, agent), platform)
  return 'engine' in resolution ? resolution.engine.id : `!${resolution.refusal.code}`
}

test('resolve: toute la matrice plateforme × CLI × chaîne d\'outils × profil', () => {
  for (const platform of Object.keys(PLATFORMS)) {
    for (const agent of agentKindSchema.options) {
      for (const toolchain of toolchainSchema.options) {
        for (const profile of isolationProfileSchema.options) {
          const key = `${toolchain}.${profile}`
          let expected = EXPECTED[platform]![key]!
          if (expected.startsWith('pod:')) expected = agent === 'claude' ? expected.slice(4) : '!pod_agent_unsupported'
          assert.equal(outcome(key, facts(platform), agent), expected, `${platform} × ${agent} × ${key}`)
        }
      }
    }
  }
})

test('resolve: un moteur retenu tient toujours le profil demandé', () => {
  for (const platform of Object.keys(PLATFORMS)) {
    for (const toolchain of toolchainSchema.options) {
      for (const profile of isolationProfileSchema.options) {
        const resolution = resolve(request(`${toolchain}.${profile}`), facts(platform))
        if ('engine' in resolution) {
          assert.equal(resolution.engine.toolchain, toolchain)
          assert.ok(satisfies(resolution.engine.guarantees, profile), `${platform} ${toolchain}.${profile} → ${resolution.engine.id}`)
        }
      }
    }
  }
})

test('resolve: une session open ne passe jamais par un moteur confinant, et ne sonde pas le confinement', () => {
  let probed = 0
  const platform = facts('linux', { nativeConfinement: () => (probed++, { code: 'confinement_bwrap_missing' }) })
  assert.equal(outcome('machine.open', platform), 'process')
  assert.equal(probed, 0)
})

test('resolve: un confinement natif qui ne démarre pas refuse avec sa raison, sans retomber sur un processus nu', () => {
  const platform = facts('wsl', { nativeConfinement: () => ({ code: 'confinement_userns_blocked', fix: 'sudo …', detail: 'AppArmor' }) })
  const resolution = resolve(request('machine.workspace'), platform)
  assert.ok('refusal' in resolution)
  assert.equal(resolution.refusal.code, 'confinement_userns_blocked')
  assert.deepEqual(resolution.refusal.params, { fix: 'sudo …', detail: 'AppArmor' })
})

test('resolve: sans dev container, la chaîne dev container est refusée partout', () => {
  for (const platform of Object.keys(PLATFORMS)) {
    for (const profile of ['open', 'workspace']) {
      const expected = platform === 'windows' ? '!devcontainer_windows' : '!devcontainer_missing'
      assert.equal(outcome(`devcontainer.${profile}`, facts(platform, { devcontainer: false })), expected, platform)
    }
  }
})

test('resolve: dans le cluster, la machine est refusée même sans confinement à sonder (#408)', () => {
  let probed = 0
  const platform = facts('k8s', { nativeConfinement: () => (probed++, null) })
  assert.equal(outcome('machine.open', platform, null), '!machine_in_cluster')
  assert.equal(outcome('machine.workspace', platform, null), '!machine_in_cluster')
  assert.equal(probed, 0)
})

test('resolve: un terminal (sans CLI) passe dans un pod', () => {
  assert.equal(outcome('devcontainer.workspace', facts('k8s'), null), 'pod-session')
})

test('resolve: un pod refuse un autre CLI que Claude par son propre code, en le nommant', () => {
  for (const key of ['devcontainer.open', 'devcontainer.workspace']) {
    const resolution = resolve(request(key, 'codex'), facts('k8s'))
    assert.ok('refusal' in resolution, key)
    assert.equal(resolution.refusal.code, 'pod_agent_unsupported')
    assert.deepEqual(resolution.refusal.params, { agent: 'Codex' })
  }
})

test('resolve: un module absent retire ses moteurs, sans repli', () => {
  const modules = new Set(['core', 'kubernetes'] as const)
  const resolution = resolve(request('machine.workspace', 'claude', modules), facts('linux'))
  assert.ok('refusal' in resolution)
  assert.equal(resolution.refusal.code, 'confinement_platform')
})

test('ENGINES: des id uniques, et des versions entières', () => {
  assert.equal(new Set(ENGINES.map((engine) => engine.id)).size, ENGINES.length)
  for (const engine of ENGINES) assert.ok(Number.isInteger(engine.version) && engine.version >= 1)
})

test('currentOs: WSL se reconnaît à son noyau', () => {
  assert.equal(currentOs('linux', '5.15.153.1-microsoft-standard-WSL2'), 'wsl')
  assert.equal(currentOs('linux', '6.8.0-155-generic'), 'linux')
  assert.equal(currentOs('darwin', '24.0.0'), 'macos')
  assert.equal(currentOs('win32', '10.0.22631'), 'windows')
})
