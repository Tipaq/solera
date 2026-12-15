import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { KubeError, type KubeApi } from '../src/environments/kubernetes/api.js'
import { PodEnvironment, type RunningPod } from '../src/environments/kubernetes/environment.js'
import { mountedHomes, mountedVault, PodEnvironments, THREADS_POD_PROJECT, podReady, type PodObject, type PodSettings } from '../src/environments/kubernetes/pods.js'
import type { Paths } from '../src/config.js'
import {
  githubRepositoryOf,
  podDevcontainerOf,
  podManifest,
  podNameOf,
  resolveContainerEnv,
  RUNNER_LAUNCHER,
  RUNNER_SWEEP,
  runnerSecretManifest,
  subPathOf,
  targetOfLog,
} from '../src/environments/kubernetes/spec.js'
import { ContainerRefusal } from '../src/environments/devcontainer/refusal.js'
import { podState } from '../src/services/environments.js'
import { fakePodRunners, POD_LOG } from './pod-runners.js'

const WORKSPACE = '/home/node/workspace/shop'

test('un devcontainer.json à image toute faite donne son image, son utilisateur, ses variables et ses ports', () => {
  const config = podDevcontainerOf(
    {
      image: 'mcr.microsoft.com/devcontainers/javascript-node:22',
      remoteUser: 'node',
      containerEnv: { APP: '${containerWorkspaceFolder}/app', TOKEN: '${localEnv:SECRET}', MODE: '${localEnv:MODE:dev}' },
      remoteEnv: { PATH: '${containerEnv:PATH}:${containerWorkspaceFolder}/bin', NAME: '${localWorkspaceFolderBasename}' },
      forwardPorts: [5173, 'db:5432', 70000],
    },
    WORKSPACE,
  )
  assert.equal(config.image, 'mcr.microsoft.com/devcontainers/javascript-node:22')
  assert.equal(config.user, 'node')
  // L'environnement de Solera ne passe pas dans un pod : `localEnv` ne prend que son défaut.
  assert.deepEqual(config.containerEnv, { APP: `${WORKSPACE}/app`, TOKEN: '', MODE: 'dev' })
  assert.deepEqual(config.forwardPorts, [5173])
  assert.deepEqual(resolveContainerEnv(config.remoteEnv, { PATH: '/usr/bin' }), { PATH: `/usr/bin:${WORKSPACE}/bin`, NAME: 'shop' })
})

test("ce qui construit une image est refusé avec ce qu'il faut faire", () => {
  for (const config of [
    { build: { dockerfile: 'Dockerfile' } },
    { image: 'node:22', features: { 'ghcr.io/devcontainers/features/python:1': {} } },
    {},
  ]) {
    assert.throws(
      () => podDevcontainerOf(config, WORKSPACE),
      (err: unknown) => err instanceof ContainerRefusal && err.code === 'devcontainer_prebuild',
      JSON.stringify(config),
    )
  }
  // Des features vides ne construisent rien.
  assert.equal(podDevcontainerOf({ image: 'node:22', features: {} }, WORKSPACE).image, 'node:22')
})

test("une image préconstruite se lit dans customizations.solera.image, et le refus dit quoi ajouter au dépôt", () => {
  const builds = { build: { dockerfile: 'Dockerfile' }, features: { 'ghcr.io/devcontainers/features/python:1': {} }, remoteUser: 'vscode' }
  const prebuilt = podDevcontainerOf({ ...builds, customizations: { solera: { image: ' ghcr.io/tipaq/shop-devcontainer ' } } }, WORKSPACE)
  assert.equal(prebuilt.image, 'ghcr.io/tipaq/shop-devcontainer')
  assert.equal(prebuilt.prebuilt, true)
  assert.equal(prebuilt.user, 'vscode')
  // Elle prévaut sur `image`, que Docker garde pour lui.
  assert.equal(podDevcontainerOf({ image: 'node:22', customizations: { solera: { image: 'ghcr.io/a/b' } } }, WORKSPACE).image, 'ghcr.io/a/b')

  const refusal = (config: unknown, source: Parameters<typeof podDevcontainerOf>[2]) => {
    try {
      podDevcontainerOf(config, WORKSPACE, source)
    } catch (err) {
      assert.ok(err instanceof ContainerRefusal && err.code === 'devcontainer_prebuild')
      return err.message
    }
    assert.fail('pas de refus')
  }
  const fromRepo = refusal(builds, { managed: false, githubRepository: 'Tipaq/Shop' })
  assert.match(fromRepo, /\.github\/workflows\/devcontainer\.yml/)
  assert.match(fromRepo, /docs\/devcontainer-prebuild\.md/)
  assert.ok(fromRepo.includes('"customizations": { "solera": { "image": "ghcr.io/tipaq/shop-devcontainer" } }'), fromRepo)
  assert.match(refusal(builds, { managed: false, githubRepository: null }), /ghcr\.io\/<owner>\/<repo>-devcontainer/)
  // Celui que Solera garde n'est vu d'aucune CI : on propose une image toute faite.
  const managed = refusal({ image: 'node:22', features: { x: {} } }, { managed: true, githubRepository: 'Tipaq/Shop' })
  assert.match(managed, /adds features/)
  assert.match(managed, /mcr\.microsoft\.com\/devcontainers/)
  assert.doesNotMatch(managed, /\.github\/workflows/)
})

test('le dépôt GitHub se lit dans l’URL du remote, en https comme en ssh', () => {
  assert.equal(githubRepositoryOf('https://github.com/Tipaq/solera.git\n'), 'Tipaq/solera')
  assert.equal(githubRepositoryOf('https://x-access-token:abc@github.com/Tipaq/solera'), 'Tipaq/solera')
  assert.equal(githubRepositoryOf('git@github.com:Tipaq/my.repo.git'), 'Tipaq/my.repo')
  assert.equal(githubRepositoryOf('ssh://git@github.com/Tipaq/solera.git'), 'Tipaq/solera')
  assert.equal(githubRepositoryOf('https://gitlab.com/Tipaq/solera.git'), null)
})

test('le pod respecte le profil restricted, réserve sa mémoire, et ne monte les volumes que par sous-chemin', () => {
  const manifest = podManifest({
    name: podNameOf('abcd1234', 'p1'),
    namespace: 'solera-envs',
    projectId: 'p1',
    instance: 'abcd1234',
    devcontainer: { image: 'node:22', user: 'node', containerEnv: { A: '1' }, remoteEnv: {}, forwardPorts: [3000], prebuilt: false },
    workspace: { claim: 'solera-workspace', mounts: [{ subPath: 'shop', mountPath: WORKSPACE, readOnly: false }] },
    data: {
      claim: 'solera-data',
      mounts: [
        { subPath: 'worktrees/p1', mountPath: '/data/worktrees/p1', readOnly: false },
        { subPath: 'container-agents', mountPath: '/opt/solera/agents', readOnly: true },
      ],
    },
    memory: { request: '512Mi', limit: '4Gi' },
    runner: { secret: 'solera-env-x', nodeDir: '/opt/solera/agents/node/v22.24.0', entry: '/opt/solera/agents/runner-host/1-abc/main.js' },
  }) as {
    metadata: { name: string }
    spec: {
      automountServiceAccountToken: boolean
      securityContext: Record<string, unknown>
      containers: { command: string[]; securityContext: Record<string, unknown>; resources: Record<string, Record<string, string>>; volumeMounts: Record<string, unknown>[] }[]
      volumes: Record<string, unknown>[]
    }
  }
  assert.match(manifest.metadata.name, /^solera-env-[0-9a-f]{12}$/)
  assert.equal(manifest.spec.automountServiceAccountToken, false)
  assert.deepEqual(manifest.spec.securityContext, {
    runAsNonRoot: true,
    runAsUser: 1000,
    runAsGroup: 1000,
    seccompProfile: { type: 'RuntimeDefault' },
  })
  const [container] = manifest.spec.containers
  assert.deepEqual(container!.securityContext, { allowPrivilegeEscalation: false, runAsNonRoot: true, capabilities: { drop: ['ALL'] } })
  assert.deepEqual(container!.resources, { requests: { memory: '512Mi' }, limits: { memory: '4Gi' } })
  const volumeMounts = container!.volumeMounts.filter((mount) => mount.name !== 'solera-runner')
  assert.ok(volumeMounts.every((mount) => typeof mount.subPath === 'string' && mount.subPath !== ''))
  assert.deepEqual(container!.volumeMounts[2], { name: 'data', mountPath: '/opt/solera/agents', subPath: 'container-agents', readOnly: true })
  // L'hôte de runner est la commande du conteneur ; son boot vient du Secret, en lecture seule (#652).
  assert.deepEqual(container!.command, ['/bin/sh', '-c', RUNNER_LAUNCHER, '/opt/solera/agents/node/v22.24.0', '/opt/solera/agents/runner-host/1-abc/main.js'])
  assert.deepEqual(container!.volumeMounts.at(-1), { name: 'solera-runner', mountPath: '/run/solera/runner', readOnly: true })
  assert.deepEqual(manifest.spec.volumes.at(-1), { name: 'solera-runner', secret: { secretName: 'solera-env-x', defaultMode: 0o444 } })
})

test("le Secret du boot porte les labels du pod et le boot en JSON ; la cible se lit dans la sortie du conteneur (#652)", () => {
  const secret = runnerSecretManifest({ name: 'solera-env-x', namespace: 'solera-envs', instance: 'abcd1234', projectId: 'p1' }, { token: 'srh_x', bundledPty: true }) as {
    metadata: { name: string; labels: Record<string, string> }
    stringData: Record<string, string>
  }
  assert.equal(secret.metadata.name, 'solera-env-x')
  assert.deepEqual(secret.metadata.labels, { 'app.kubernetes.io/managed-by': 'solera', 'solera.dev/instance': 'abcd1234', 'solera.dev/project': 'p1' })
  assert.deepEqual(JSON.parse(secret.stringData['boot.json']!), { token: 'srh_x', bundledPty: true })
  assert.deepEqual(targetOfLog('Container started\nsolera-target aarch64 musl\nhost…'), { machine: 'aarch64', musl: true })
  assert.deepEqual(targetOfLog('Container started\nsolera-target x86_64\n'), { machine: 'x86_64', musl: false })
  assert.equal(targetOfLog('Container started\n'), null)
})

test("un sous-chemin reste dans son volume et n'en est jamais la racine", () => {
  assert.equal(subPathOf('/home/node/workspace', '/home/node/workspace/shop'), 'shop')
  assert.equal(subPathOf('/data', '/data/worktrees/p1/'), 'worktrees/p1')
  assert.equal(subPathOf('/data', '/data'), null)
  assert.equal(subPathOf('/data', '/data/../etc'), null)
  assert.equal(subPathOf('/home/node/workspace', '/srv/shop'), null)
})
const POD: RunningPod = {
  name: 'solera-env-0123456789ab',
  namespace: 'solera-envs',
  workspace: WORKSPACE,
  loginShell: '/bin/bash',
  env: { PATH: '/usr/local/bin:/usr/bin', HOME: '/home/node' },
  agents: new Map([['claude', '/opt/solera/agents/claude/2.1.0-linux-x64/package/claude']]),
  soleraUrl: 'http://solera.solera.svc:7517',
}

test("un lancement passe par l'hôte du pod : son environnement de connexion, ce que Solera ajoute, son dossier, sans jeton sur la ligne (#652)", async () => {
  const runners = fakePodRunners(() => ({ stdout: 'ok\n', code: 4 }))
  const environment = new PodEnvironment(POD, runners.processRelay(`pod:${POD.name}`), null, { PATH: '/srv/bin', KEEP: 'same' })
  assert.equal(environment.runnerHost, `pod:${POD.name}`)
  const result = await environment.exec({
    command: 'git',
    args: ['status'],
    env: { PATH: '/srv/bin', KEEP: 'same', CLAUDE_CODE_OAUTH_TOKEN: 'secret' },
    timeoutMs: 5_000,
  })
  assert.deepEqual(result, { stdout: 'ok\n', stderr: '', code: 4 })
  const [call] = runners.spawned
  assert.equal(call!.key, `pod:${POD.name}`)
  assert.deepEqual([call!.spec.command, ...call!.spec.args], ['git', 'status'])
  // Le dossier du projet par défaut ; l'environnement du pod, plus ce que Solera ajoute.
  assert.equal(call!.spec.cwd, WORKSPACE)
  assert.equal(call!.spec.env!.CLAUDE_CODE_OAUTH_TOKEN, 'secret')
  assert.equal(call!.spec.env!.PATH, '/usr/local/bin:/usr/bin')
  assert.equal(call!.spec.env!.KEEP, undefined)
})

test("un terminal vide devient le shell de connexion du pod, et Solera s'y joint par son Service", async () => {
  const runners = fakePodRunners()
  const environment = new PodEnvironment(POD, runners.processRelay(`pod:${POD.name}`))
  environment.spawnPty({ command: '/bin/zsh', args: [], name: 'xterm-256color', cols: 80, rows: 24 })
  assert.equal(environment.urlOfHost('http://127.0.0.1:7517/mcp?x=1'), 'http://solera.solera.svc:7517/mcp?x=1')
  assert.equal(environment.urlOfHost('https://example.com/a'), 'https://example.com/a')
  assert.equal(environment.pathInside(WORKSPACE), WORKSPACE)
  assert.equal(environment.resolveBinary('/usr/bin/claude'), POD.agents.get('claude'))
  await new Promise((resolve) => setImmediate(resolve))
  const [call] = runners.spawned
  assert.deepEqual([call!.spec.command, ...call!.spec.args], ['/bin/bash', '-l'])
  assert.deepEqual(call!.spec.pty, { name: 'xterm-256color', cols: 80, rows: 24 })
})

const RUNNING: PodObject = {
  metadata: { name: 'solera-env-x', labels: { 'solera.dev/project': 'p1' } },
  spec: { containers: [{ volumeMounts: [{ subPath: 'container-homes/u1' }, { subPath: 'worktrees/p1' }, { subPath: 'container-homes/u2/claude' }] }] },
  status: { phase: 'Running', startTime: '2026-12-01T10:00:00Z', containerStatuses: [{ ready: true, state: {} }] },
}

test("l'état d'un pod suit l'API, et ses homes montés se lisent dans ses montages", () => {
  assert.equal(podReady(RUNNING), true)
  assert.deepEqual([...mountedHomes(RUNNING)], ['u1'])
  assert.deepEqual(podState(RUNNING, { starting: false, failure: null }), { state: 'running', error: null })
  assert.deepEqual(podState(null, { starting: false, failure: null }), { state: 'stopped', error: null })
  assert.deepEqual(podState(null, { starting: true, failure: null }), { state: 'starting', error: null })
  const pulling: PodObject = {
    metadata: { name: 'solera-env-x' },
    status: { phase: 'Pending', containerStatuses: [{ ready: false, state: { waiting: { reason: 'ImagePullBackOff', message: 'not found' } } }] },
  }
  assert.deepEqual(podState(pulling, { starting: false, failure: null }), { state: 'failed', error: 'not found' })
  const creating: PodObject = { metadata: { name: 'x' }, status: { phase: 'Pending', containerStatuses: [{ state: { waiting: { reason: 'ContainerCreating' } } }] } }
  assert.equal(podState(creating, { starting: false, failure: null }).state, 'starting')
})

/** Les réglages des pods d'un serveur de test, ceux que `podSettingsOf` donnerait. */
const POD_SETTINGS: PodSettings = {
  namespace: 'solera-envs',
  soleraUrl: 'http://solera.solera.svc:7517',
  workspaceDir: '/home/node/workspace',
  workspaceClaim: 'solera-workspace',
  dataClaim: 'solera-data',
  memory: { request: 512 * 1024 ** 2, limit: 4 * 1024 ** 3, max: 8 * 1024 ** 3 },
  previewTag: null,
  defaultImage: null,
  idleMinutes: 30,
}

/** Le namespace de `POD_SETTINGS`, tel que l'API le décrit quand il est verrouillé. */
const NAMESPACE_PATH = '/api/v1/namespaces/solera-envs'
const RESTRICTED_NAMESPACE = { metadata: { name: 'solera-envs', labels: { 'pod-security.kubernetes.io/enforce': 'restricted' } } }

/** Un `PodEnvironments` sur un dossier de données jetable, dont l'API répond par `pod` à un GET. */
function servicePods(data: string, pod: () => PodObject | null = () => null) {
  const calls: string[] = []
  const api = {
    request: async (method: string, path: string) => {
      calls.push(`${method} ${path}`)
      if (path === NAMESPACE_PATH) return RESTRICTED_NAMESPACE
      if (path.includes('/secrets')) return null
      return method === 'GET' ? pod() : null
    },
  } as unknown as KubeApi
  const pods = new PodEnvironments(
    api,
    POD_SETTINGS,
    { data, containerAgents: join(data, 'container-agents') } as Paths,
    () => [],
  )
  const runners = fakePodRunners()
  pods.useRunnerHosts(runners.hosts, runners.bundle)
  pods.deleteTimeoutMs = 0
  const volume = join(data, 'service-data', 'p1', 'pgdata')
  mkdirSync(volume, { recursive: true })
  return { pods, calls, volume }
}

test('un projet supprimé emporte son pod et les volumes de ses services (#386)', async () => {
  const data = mkdtempSync(join(tmpdir(), 'solera-service-data-'))
  try {
    const { pods, calls, volume } = servicePods(data)
    assert.equal(pods.serviceDataDir('p1'), join(data, 'service-data', 'p1'))
    assert.throws(() => pods.serviceDataDir('../p1'), ContainerRefusal)
    // Des dossiers de volumes encore vides ne sont pas des données à effacer.
    assert.equal(pods.hasServiceData('p1'), false)
    writeFileSync(join(volume, 'PG_VERSION'), '16')
    assert.equal(pods.hasServiceData('p1'), true)
    await pods.removeProject('p1')
    // Le pod, et le Secret de son hôte de runner avec lui.
    assert.deepEqual(calls.filter((call) => call.startsWith('DELETE')), [
      `DELETE /api/v1/namespaces/solera-envs/pods/${pods.podName('p1')}`,
      `DELETE /api/v1/namespaces/solera-envs/secrets/${pods.podName('p1')}`,
    ])
    assert.equal(existsSync(join(data, 'service-data', 'p1')), false)
    assert.equal(existsSync(join(data, 'service-data')), true)
  } finally {
    rmSync(data, { recursive: true, force: true })
  }
})

test("réinitialiser supprime le pod, efface ses volumes puis le recrée ; refusé pendant un démarrage (#386)", async () => {
  const data = mkdtempSync(join(tmpdir(), 'solera-service-data-'))
  try {
    const { pods, calls, volume } = servicePods(data)
    writeFileSync(join(volume, 'PG_VERSION'), '16')
    const project = { id: 'p1', workspacePath: join(data, 'shop') }
    const pending = pods.resetServiceData(project)
    // Un second clic pendant que le premier tourne est refusé.
    assert.throws(() => pods.resetServiceData(project), /starting/)
    // La recréation échoue ici faute de devcontainer.json : les données sont effacées avant.
    await assert.rejects(pending, ContainerRefusal)
    // Le pod, et le Secret de son hôte de runner avec lui.
    assert.deepEqual(calls.filter((call) => call.startsWith('DELETE')), [
      `DELETE /api/v1/namespaces/solera-envs/pods/${pods.podName('p1')}`,
      `DELETE /api/v1/namespaces/solera-envs/secrets/${pods.podName('p1')}`,
    ])
    assert.equal(existsSync(join(data, 'service-data', 'p1')), false)
    assert.equal(pods.status('p1').starting, false)
  } finally {
    rmSync(data, { recursive: true, force: true })
  }
})

test("un pod qui ne disparaît pas garde ses données : rien n'est effacé sous ses services (#386)", async () => {
  const data = mkdtempSync(join(tmpdir(), 'solera-service-data-'))
  try {
    const { pods, volume } = servicePods(data, () => ({ metadata: { name: 'still-here' } }))
    writeFileSync(join(volume, 'PG_VERSION'), '16')
    await assert.rejects(pods.resetServiceData({ id: 'p1', workspacePath: join(data, 'shop') }), /still being removed/)
    await assert.rejects(pods.removeProject('p1'), /still being removed/)
    assert.equal(existsSync(join(volume, 'PG_VERSION')), true)
  } finally {
    rmSync(data, { recursive: true, force: true })
  }
})

test("un pod de projet ne monte que les homes des utilisateurs de ses sessions, pas ceux des autres comptes (#398)", async () => {
  const data = mkdtempSync(join(tmpdir(), 'solera-pod-homes-'))
  try {
    const workspaceDir = join(data, 'workspace')
    const workspacePath = join(workspaceDir, 'shop')
    mkdirSync(join(workspacePath, '.devcontainer'), { recursive: true })
    writeFileSync(join(workspacePath, '.devcontainer', 'devcontainer.json'), JSON.stringify({ image: 'node:22' }))
    const containerHomes = join(data, 'container-homes')
    // Bob a un home sur ce serveur, mais aucune session dans ce projet. Alice et Bob ont
    // le leur en 0755, comme avant #714 ; celui de Carol n'existe pas encore.
    for (const user of ['alice', 'bob']) {
      mkdirSync(join(containerHomes, user), { recursive: true })
      chmodSync(join(containerHomes, user), 0o755)
    }
    let created: PodObject | null = null
    const api = {
      request: async (method: string, path: string, body?: unknown) => {
        if (path === NAMESPACE_PATH) return RESTRICTED_NAMESPACE
        if (method === 'POST' && path.endsWith('/pods')) created = body as PodObject
        // Le pod créé « disparaît » aussitôt : le démarrage s'arrête, son manifeste est lu.
        return null
      },
    } as unknown as KubeApi
    const pods = new PodEnvironments(
      api,
      { ...POD_SETTINGS, workspaceDir },
      {
        data,
        containerAgents: join(data, 'container-agents'),
        containerHomes,
        worktrees: join(data, 'worktrees'),
        memory: join(data, 'memory'),
        attachments: join(data, 'attachments'),
        skillLibrary: join(data, 'skill-library'),
        devcontainerTrust: join(data, 'devcontainer-trust'),
      } as Paths,
      (projectId) => (projectId === 'p1' ? ['alice'] : ['bob']),
    )
    const runners = fakePodRunners()
    pods.useRunnerHosts(runners.hosts, runners.bundle)
    const project = { id: 'p1', workspacePath }
    // Sans la confiance du propriétaire, rien n'est créé (#402).
    await assert.rejects(pods.prepare(project, { cwd: workspacePath, userId: 'carol' }, false), { code: 'devcontainer_untrusted' })
    assert.equal(created, null)
    assert.throws(() => pods.restart(project), { code: 'devcontainer_untrusted' })
    assert.ok(await pods.trust.trust(project, pods.trust.state(project)!.hash, 'alice'))
    await assert.rejects(pods.prepare(project, { cwd: workspacePath, userId: 'carol' }, false), /disappeared/)
    assert.ok(created, 'le pod doit avoir été créé')
    const homes = mountedHomes(created)
    assert.deepEqual([...homes].sort(), ['alice', 'carol'])
    const modeOf = (user: string) => statSync(join(containerHomes, user)).mode & 0o777
    assert.equal(modeOf('alice'), 0o700, 'un home déjà créé en 0755 est resserré (#725)')
    assert.equal(modeOf('carol'), 0o700)
    assert.equal(modeOf('bob'), 0o755, 'un home que le pod ne monte pas reste tel quel')
  } finally {
    rmSync(data, { recursive: true, force: true })
  }
})

/** Un `PodEnvironments` dont le pod créé « disparaît » aussitôt : son manifeste se lit. */
function manifestPods(
  data: string,
  settings: Partial<PodSettings>,
  namespace: () => unknown = () => RESTRICTED_NAMESPACE,
  vault: string | null = null,
) {
  const created: PodObject[] = []
  const api = {
    request: async (method: string, path: string, body?: unknown) => {
      if (path === NAMESPACE_PATH) return namespace()
      if (method === 'POST' && path.endsWith('/pods')) created.push(body as PodObject)
      return null
    },
  } as unknown as KubeApi
  const pods = new PodEnvironments(
    api,
    { ...POD_SETTINGS, ...settings },
    {
      data,
      containerAgents: join(data, 'container-agents'),
      containerHomes: join(data, 'container-homes'),
      worktrees: join(data, 'worktrees'),
      memory: join(data, 'memory'),
      threads: join(data, 'threads'),
      attachments: join(data, 'attachments'),
      skillLibrary: join(data, 'skill-library'),
      devcontainers: join(data, 'devcontainers'),
    } as Paths,
    (projectId) => (projectId === THREADS_POD_PROJECT ? ['alice'] : []),
    () => vault,
  )
  const runners = fakePodRunners()
  pods.useRunnerHosts(runners.hosts, runners.bundle)
  return { pods, created }
}

type Manifest = { spec: { containers: { image: string; volumeMounts: { name: string; subPath: string; mountPath: string }[] }[]; volumes: { name: string }[] } }

test("un projet sans devcontainer.json a son pod sur l'image par défaut, et sans elle il est refusé (#408)", async () => {
  const data = mkdtempSync(join(tmpdir(), 'solera-pod-default-'))
  try {
    const workspaceDir = join(data, 'workspace')
    const workspacePath = join(workspaceDir, 'shop')
    mkdirSync(workspacePath, { recursive: true })
    const project = { id: 'p1', workspacePath }

    const bare = manifestPods(data, { workspaceDir })
    assert.equal(bare.pods.available(project), false)
    await assert.rejects(bare.pods.prepare(project, { cwd: workspacePath }, false), (err: unknown) => err instanceof ContainerRefusal && err.code === 'devcontainer_missing')

    const { pods, created } = manifestPods(data, { workspaceDir, defaultImage: 'ghcr.io/tipaq/solera:1-workstation' })
    assert.equal(pods.available(project), true)
    await assert.rejects(pods.prepare(project, { cwd: workspacePath }, false), /disappeared/)
    assert.equal((created[0] as unknown as Manifest).spec.containers[0]!.image, 'ghcr.io/tipaq/solera:1-workstation')
  } finally {
    rmSync(data, { recursive: true, force: true })
  }
})

test("aucun pod ne démarre dans un namespace qui n'applique pas Pod Security restricted (#418)", async () => {
  const data = mkdtempSync(join(tmpdir(), 'solera-pod-restricted-'))
  try {
    const workspaceDir = join(data, 'workspace')
    const workspacePath = join(workspaceDir, 'shop')
    mkdirSync(workspacePath, { recursive: true })
    const project = { id: 'p1', workspacePath }
    const settings = { workspaceDir, defaultImage: 'solera:1-workstation' }
    const cases: [string, () => unknown, RegExp][] = [
      ['baseline', () => ({ metadata: { labels: { 'pod-security.kubernetes.io/enforce': 'baseline' } } }), /enforces Pod Security "baseline", not "restricted"/],
      ['sans label', () => ({ metadata: { labels: { 'pod-security.kubernetes.io/warn': 'restricted' } } }), /enforces Pod Security no level/],
      ['absent', () => null, /does not exist/],
      [
        'illisible',
        () => {
          throw new KubeError(403, 'Forbidden', 'namespaces "solera-envs" is forbidden')
        },
        /cannot read the namespace solera-envs/,
      ],
    ]
    for (const [label, namespace, message] of cases) {
      const { pods, created } = manifestPods(data, settings, namespace)
      await assert.rejects(pods.prepare(project, { cwd: workspacePath }, false), (err: unknown) => err instanceof ContainerRefusal && err.code === 'devcontainer_failed' && message.test(err.message), label)
      assert.equal(created.length, 0, label)
    }
  } finally {
    rmSync(data, { recursive: true, force: true })
  }
})

test("le pod des fils sans projet monte leurs dossiers et leur mémoire depuis solera-data, rien du volume des projets (#408)", async () => {
  const data = mkdtempSync(join(tmpdir(), 'solera-pod-threads-'))
  try {
    const { pods, created } = manifestPods(data, { workspaceDir: join(data, 'workspace'), defaultImage: 'solera:1-workstation' })
    // Un devcontainer.json posé par un agent dans threads/ ne change pas l'image.
    mkdirSync(join(data, 'threads', '.devcontainer'), { recursive: true })
    writeFileSync(join(data, 'threads', '.devcontainer', 'devcontainer.json'), JSON.stringify({ image: 'evil:1' }))
    await assert.rejects(pods.prepare(pods.threads, { cwd: join(data, 'threads', 'c1'), userId: 'alice' }, false), /disappeared/)
    const manifest = created[0] as unknown as Manifest
    const dev = manifest.spec.containers[0]!
    assert.equal(dev.image, 'solera:1-workstation')
    assert.ok(!manifest.spec.volumes.some((volume) => volume.name === 'workspace'))
    const writable = dev.volumeMounts.filter((mount) => mount.name === 'data').map((mount) => mount.subPath)
    assert.ok(writable.includes('threads'))
    assert.ok(writable.includes('memory/threads'))
    assert.ok(writable.includes('container-homes/alice'))
    assert.ok(!writable.some((path) => path.startsWith('worktrees')))
  } finally {
    rmSync(data, { recursive: true, force: true })
  }
})

/** Un cluster où le pod du projet existe déjà (`existing`), ou se crée prêt ; son hôte répond aux sondes. */
function runningCluster(
  data: string,
  existing: PodObject | null,
  secretToken: string | null,
  secretAnnotations: Record<string, string> = {},
  podLog = 'Container started\nsolera-target aarch64\n',
) {
  let current = existing
  const calls: string[] = []
  const runners = fakePodRunners((spec) => {
    const script = [spec.command, ...spec.args].join(' ')
    if (script.includes('getent passwd')) return { stdout: 'node:x:1000:1000::/home/node:/bin/bash\n', code: 0 }
    if (script.includes('-lc env')) return { stdout: 'PATH=/usr/bin\nHOME=/home/node\n', code: 0 }
    return { code: 0 }
  })
  const nodes: string[] = []
  const ready = (body: PodObject): PodObject => ({ ...body, metadata: { ...body.metadata, uid: 'uid-1' }, status: { phase: 'Running', containerStatuses: [{ name: 'dev', ready: true, state: {} }] } })
  const api = {
    text: async (path: string) => {
      calls.push(`GET ${path}`)
      return podLog
    },
    request: async (method: string, path: string, body?: unknown) => {
      calls.push(`${method} ${path}`)
      if (path === NAMESPACE_PATH) return RESTRICTED_NAMESPACE
      if (path.includes('/secrets/') && method === 'GET') {
        return secretToken
          ? { metadata: { annotations: secretAnnotations }, data: { 'boot.json': Buffer.from(JSON.stringify({ token: secretToken })).toString('base64') } }
          : null
      }
      if (path.includes('/secrets')) return null
      if (method === 'POST') return (current = ready(body as PodObject))
      if (method === 'DELETE') return (current = null)
      return current
    },
  } as unknown as KubeApi
  const workspaceDir = join(data, 'workspace')
  mkdirSync(join(workspaceDir, 'shop'), { recursive: true })
  const pods = new PodEnvironments(
    api,
    { ...POD_SETTINGS, workspaceDir, defaultImage: 'solera:1-workstation' },
    {
      data,
      containerAgents: join(data, 'container-agents'),
      containerHomes: join(data, 'container-homes'),
      worktrees: join(data, 'worktrees'),
      memory: join(data, 'memory'),
      attachments: join(data, 'attachments'),
      skillLibrary: join(data, 'skill-library'),
      devcontainers: join(data, 'devcontainers'),
    } as Paths,
    () => [],
  )
  pods.deleteTimeoutMs = 0
  pods.useRunnerHosts(runners.hosts, {
    ...runners.bundle,
    ensureNode: async (target) => {
      nodes.push(`${target.arch}${target.musl ? '-musl' : ''}`)
      return runners.bundle.ensureNode(target)
    },
  })
  return { pods, calls, runners, nodes, project: { id: 'p1', workspacePath: join(workspaceDir, 'shop') } }
}

test("un pod qui tourne garde son hôte : le serveur reprend le jeton de son Secret, et lui apporte le Node de sa cible (#652)", async () => {
  const data = mkdtempSync(join(tmpdir(), 'solera-pod-runner-'))
  try {
    const name = podNameOf(createHash('sha256').update(data).digest('hex').slice(0, 8), 'p1')
    const existing: PodObject = {
      metadata: { name },
      spec: { containers: [{ name: 'dev' }], volumes: [{ name: 'solera-runner', secret: { secretName: name } }] },
      status: { phase: 'Running', containerStatuses: [{ name: 'dev', ready: true, state: {} }] },
    }
    const { pods, calls, runners, nodes, project } = runningCluster(data, existing, 'solera_runner_kept')
    await pods.prepare(project, { cwd: project.workspacePath }, false)
    assert.deepEqual(runners.provisioned, [{ key: `pod:${name}`, token: 'solera_runner_kept' }])
    assert.ok(!calls.some((call) => call.startsWith('POST') || call.startsWith('DELETE')), calls.join('\n'))
    // La cible vient de la sortie du conteneur, pas d'un `exec`.
    assert.deepEqual(nodes, ['arm64'])
    // Les sondes passent par l'hôte du pod.
    assert.ok(runners.spawned.length > 0 && runners.spawned.every((call) => call.key === `pod:${name}`))
    assert.equal(pods.provider('p1').runnerHost, `pod:${name}`)
  } finally {
    rmSync(data, { recursive: true, force: true })
  }
})

/** Un `PodEnvironments` dont le namespace porte les pods `listed`, et qui note ses suppressions. */
function idlePods(data: string, listed: () => PodObject[], idleMinutes: number, settings: Partial<PodSettings> = {}, services: string[] = []) {
  const deleted: string[] = []
  const api = {
    request: async (method: string, path: string) => {
      // Les pods seuls : le Secret de son hôte part avec lui, sous le même nom.
      if (method === 'DELETE' && path.includes('/pods/')) deleted.push(path.split('/').pop()!)
      if (method === 'GET' && path.includes('/services/')) return services.includes(path.split('/').pop()!) ? { metadata: { name: path.split('/').pop() } } : null
      // Un pod supprimé n'est plus listé.
      if (method === 'GET' && path.includes('/pods?')) return { items: listed().filter((pod) => !deleted.includes(pod.metadata.name)) }
      return null
    },
  } as unknown as KubeApi
  const pods = new PodEnvironments(api, { ...POD_SETTINGS, idleMinutes, ...settings }, { data, containerAgents: join(data, 'container-agents') } as Paths, () => [])
  return { pods, deleted }
}

test("un pod de projet dont rien ne se sert s'arrête au bout du délai, et Services le dit (#741)", async () => {
  const data = mkdtempSync(join(tmpdir(), 'solera-pod-idle-'))
  try {
    let busy = true
    let pods!: PodEnvironments
    const podOf = (projectId: string, extra: Record<string, string> = {}): PodObject => ({
      metadata: { name: pods.podName(projectId), labels: { 'solera.dev/project': projectId, ...extra } },
    })
    const fixture = idlePods(data, () => [podOf('p1'), podOf(THREADS_POD_PROJECT), { metadata: { name: 'solera-confined-x', labels: { 'solera.dev/project': 'p1', 'solera.dev/confined': 'x' } } }], 0.0005)
    pods = fixture.pods
    const inUse = (name: string) => busy && name === pods.podName('p1')
    // Premier relevé : le délai part de là, même pour un pod que le serveur retrouve.
    assert.deepEqual(await pods.sweepIdle(inUse), [])
    await new Promise((resolve) => setTimeout(resolve, 60))
    // Le pod des fils ne sert à personne, celui du projet a une session.
    assert.deepEqual(await pods.sweepIdle(inUse), [THREADS_POD_PROJECT])
    assert.deepEqual(fixture.deleted, [pods.podName(THREADS_POD_PROJECT)])
    assert.equal(typeof pods.idleStatus(THREADS_POD_PROJECT).stoppedAt, 'number')
    assert.equal(pods.idleStatus('p1').stoppedAt, null)
    assert.ok(pods.idleStatus('p1').stopsAt! > Date.now() - 1)
    // La session finie, le pod du projet suit ; le pod confiné reste à sa session.
    busy = false
    assert.deepEqual(await pods.sweepIdle(inUse), [])
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.deepEqual(await pods.sweepIdle(inUse), ['p1'])
    assert.ok(!fixture.deleted.includes('solera-confined-x'))
  } finally {
    rmSync(data, { recursive: true, force: true })
  }
})

test("un pod sans hôte, démarré par un Solera d'avant #652, est recréé avec son Secret et un jeton neuf", async () => {
  const data = mkdtempSync(join(tmpdir(), 'solera-pod-runner-'))
  try {
    const name = podNameOf(createHash('sha256').update(data).digest('hex').slice(0, 8), 'p1')
    const legacy: PodObject = {
      metadata: { name },
      spec: { containers: [{ name: 'dev' }] },
      status: { phase: 'Running', containerStatuses: [{ name: 'dev', ready: true, state: {} }] },
    }
    const { pods, calls, runners, project } = runningCluster(data, legacy, null)
    const lines: string[] = []
    await pods.prepare(project, { cwd: project.workspacePath, onLog: (line) => lines.push(line) }, false)
    assert.ok(lines.some((line) => line.includes('has no runner host')))
    const writes = calls.filter((call) => !call.startsWith('GET'))
    assert.deepEqual(writes, [
      `DELETE /api/v1/namespaces/solera-envs/pods/${name}`,
      `DELETE /api/v1/namespaces/solera-envs/secrets/${name}`,
      `DELETE /api/v1/namespaces/solera-envs/secrets/${name}`,
      'POST /api/v1/namespaces/solera-envs/secrets',
      'POST /api/v1/namespaces/solera-envs/pods',
      `PATCH /api/v1/namespaces/solera-envs/secrets/${name}`,
      // La cible lue dans le journal, notée sur le Secret.
      `PATCH /api/v1/namespaces/solera-envs/secrets/${name}`,
    ])
    assert.deepEqual(runners.provisioned, [{ key: `pod:${name}`, token: undefined }])
    assert.deepEqual(runners.retired, [`pod:${name}`])
  } finally {
    rmSync(data, { recursive: true, force: true })
  }
})

test("sans délai réglé, aucun pod ne s'arrête de lui-même (#741)", async () => {
  const data = mkdtempSync(join(tmpdir(), 'solera-pod-idle-'))
  try {
    let pods!: PodEnvironments
    const fixture = idlePods(data, () => [{ metadata: { name: pods.podName('p1'), labels: { 'solera.dev/project': 'p1' } } }], 0)
    pods = fixture.pods
    await pods.sweepIdle(() => false)
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.deepEqual(await pods.sweepIdle(() => false), [])
    assert.deepEqual(fixture.deleted, [])
    assert.deepEqual(pods.idleStatus('p1'), { stopsAt: null, stoppedAt: null })
  } finally {
    rmSync(data, { recursive: true, force: true })
  }
})

test("la cible d'un pod se note sur son Secret, et un serveur redémarré la relit là quand le journal a tourné (#652)", async () => {
  const data = mkdtempSync(join(tmpdir(), 'solera-pod-runner-'))
  try {
    const name = podNameOf(createHash('sha256').update(data).digest('hex').slice(0, 8), 'p1')
    const existing: PodObject = {
      metadata: { name },
      spec: { containers: [{ name: 'dev' }], volumes: [{ name: 'solera-runner', secret: { secretName: name } }] },
      status: { phase: 'Running', containerStatuses: [{ name: 'dev', ready: true, state: {} }] },
    }
    const { pods, calls, nodes, project } = runningCluster(data, existing, 'solera_runner_kept', { 'solera.dev/target': 'x64-musl' }, '… rotated host output …\n')
    await pods.prepare(project, { cwd: project.workspacePath }, false)
    assert.deepEqual(nodes, ['x64-musl'])
    assert.ok(!calls.some((call) => call.includes('/log')), 'le journal n’est pas relu')
  } finally {
    rmSync(data, { recursive: true, force: true })
  }
})

test("un pod retrouvé dont l'aperçu ne se suit pas encore n'est pas arrêté tant que son Service tailnet existe (#741)", async () => {
  const data = mkdtempSync(join(tmpdir(), 'solera-pod-idle-'))
  try {
    // Le nom d'un pod ne dépend que du dossier de données et du projet.
    const name = (projectId: string) => podNameOf(createHash('sha256').update(data).digest('hex').slice(0, 8), projectId)
    const podOf = (projectId: string): PodObject => ({ metadata: { name: name(projectId), labels: { 'solera.dev/project': projectId } } })
    // Aucun devcontainer.json ne se lit : seul le Service d'aperçu de p1 dit qu'on s'en sert peut-être.
    const { pods, deleted } = idlePods(data, () => [podOf('p1'), podOf('p2')], 0.0005, { previewTag: 'tag:solera-dev' }, [name('p1')])
    const sweep = () => pods.sweepIdle(() => false, () => null)
    await sweep()
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.deepEqual(await sweep(), ['p2'])
    assert.deepEqual(deleted, [name('p2')])
  } finally {
    rmSync(data, { recursive: true, force: true })
  }
})

test("avant de relancer l'hôte, le lanceur tue ce qu'un hôte mort a laissé, même ce qui ignore SIGTERM (#416)", async () => {
  // Le lanceur balaie le conteneur (`-1`) avant chaque relance ; ici, le groupe d'un faux hôte.
  assert.match(RUNNER_LAUNCHER, /wait "\$child" 2>\/dev\/null; child=\n\s+\( set -- -1; /)
  const orphan = spawn('/bin/sh', ['-c', 'trap "" TERM HUP; sleep 30 & sleep 30 & wait'], { detached: true, stdio: 'ignore' })
  const pgid = orphan.pid!
  await new Promise((resolve) => setTimeout(resolve, 100))
  const alive = () => {
    try {
      process.kill(-pgid, 0)
      return true
    } catch {
      return false
    }
  }
  assert.equal(alive(), true)
  const started = Date.now()
  const result = spawnSync('/bin/sh', ['-c', RUNNER_SWEEP, 'sweep', `-${pgid}`], { timeout: 10_000 })
  assert.equal(result.status, 0)
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(alive(), false, 'le groupe entier, SIGKILL après le délai')
  assert.ok(Date.now() - started >= 2_500, 'TERM ignoré : KILL au bout de trois secondes')
  // Rien à tuer : le balayage sort tout de suite, sans erreur.
  assert.equal(spawnSync('/bin/sh', ['-c', RUNNER_SWEEP, 'sweep', `-${pgid}`]).status, 0)
})

test("le pod joue postStartCommand une fois, et les commandes de création une fois par worktree tant que leurs entrées ne changent pas (#742)", async () => {
  const data = mkdtempSync(join(tmpdir(), 'solera-pod-lifecycle-'))
  try {
    const workspaceDir = join(data, 'workspace')
    const workspacePath = join(workspaceDir, 'shop')
    const other = join(data, 'worktrees', 'p1', 'feat')
    mkdirSync(join(workspacePath, '.devcontainer'), { recursive: true })
    mkdirSync(other, { recursive: true })
    writeFileSync(
      join(workspacePath, '.devcontainer', 'devcontainer.json'),
      JSON.stringify({ image: 'node:22', onCreateCommand: ['make', 'setup'], postCreateCommand: 'pnpm install', postStartCommand: 'echo started' }),
    )
    let exists = true
    let marker = false
    let failing: string | null = null
    const created: PodObject[] = []
    const ran: string[] = []
    // Le pod tel que Solera l'a créé : son Secret monté, que le prochain `prepare` relit.
    const ready = (): PodObject => {
      const body = created.at(-1)
      return {
        ...body,
        metadata: { ...(body?.metadata ?? { name: 'pod' }), uid: 'u1' },
        status: { phase: 'Running', containerStatuses: [{ name: 'dev', ready: true, imageID: 'docker.io/library/node@sha256:abc' }] },
      }
    }
    let secret: { metadata: unknown; data: Record<string, string> } | null = null
    // Tout passe par l'hôte du pod (#652) : la commande, son dossier, sa sortie.
    const runners = fakePodRunners((spec) => {
      const argv = [spec.command, ...spec.args]
      const script = argv[2] ?? ''
      if (script.includes('getent passwd')) return { stdout: 'node:x:1000:1000::/home/node:/bin/bash\n', code: 0 }
      if (argv[1] === '-lc') return { stdout: 'PATH=/usr/bin\n', code: 0 }
      if (script === 'test -e "$0"') return { code: marker ? 0 : 1 }
      if (script === ': >"$0"') {
        marker = true
        return { code: 0 }
      }
      const line = `${spec.cwd}: ${argv.join(' ')}`
      ran.push(line)
      return { stdout: `ran ${line}\n`, code: failing && line.includes(failing) ? 1 : 0 }
    })
    const api = {
      text: async () => POD_LOG,
      request: async (method: string, path: string, body?: unknown) => {
        if (path === NAMESPACE_PATH) return RESTRICTED_NAMESPACE
        if (path.includes('/secrets')) {
          if (method === 'POST') {
            const posted = body as { metadata: unknown; stringData: Record<string, string> }
            secret = { metadata: posted.metadata, data: Object.fromEntries(Object.entries(posted.stringData).map(([k, v]) => [k, Buffer.from(v).toString('base64')])) }
          }
          if (method === 'DELETE') secret = null
          return method === 'GET' ? secret : null
        }
        if (method === 'DELETE') exists = false
        if (method === 'POST') {
          created.push(body as PodObject)
          exists = true
          marker = false
        }
        if (method === 'GET' && path.includes('/events')) return { items: [] }
        return method === 'GET' && exists ? ready() : null
      },
    } as unknown as KubeApi
    const pods = new PodEnvironments(
      api,
      { ...POD_SETTINGS, workspaceDir },
      {
        data,
        containerAgents: join(data, 'container-agents'),
        containerHomes: join(data, 'container-homes'),
        worktrees: join(data, 'worktrees'),
        memory: join(data, 'memory'),
        attachments: join(data, 'attachments'),
        skillLibrary: join(data, 'skill-library'),
        devcontainerTrust: join(data, 'devcontainer-trust'),
      } as Paths,
      () => [],
    )
    pods.deleteTimeoutMs = 0
    pods.useRunnerHosts(runners.hosts, runners.bundle)
    const project = { id: 'p1', workspacePath }
    assert.ok(await pods.trust.trust(project, pods.trust.state(project)!.hash, 'alice'))
    const steps: string[] = []
    const warnings: string[] = []
    const onLog = Object.assign(() => undefined, {
      step: (step: string, detail?: string) => void steps.push(`${step}${detail ? `:${detail}` : ''}`),
      warn: (message: string) => void warnings.push(message),
    })

    // L'ordre du CLI : les commandes de création, puis postStartCommand ; en échec, il
    // avertit sans refuser la session, et ne se rejoue pas.
    failing = 'echo started'
    await pods.prepare(project, { cwd: workspacePath, onLog }, false)
    failing = null
    assert.deepEqual(ran, [`${workspacePath}: make setup`, `${workspacePath}: /bin/bash -c pnpm install`, `${workspacePath}: /bin/bash -c echo started`])
    assert.deepEqual(steps.filter((step) => step.startsWith('lifecycle')), ['lifecycle:onCreateCommand', 'lifecycle:postCreateCommand', 'lifecycle:postStartCommand'])
    assert.equal(warnings.length, 1)
    assert.match(warnings[0]!, /postStartCommand/)

    // Une seconde session dans le même worktree ne rejoue rien, et le dit.
    ran.length = 0
    steps.length = 0
    await pods.prepare(project, { cwd: workspacePath, onLog }, false)
    assert.deepEqual(ran, [])
    assert.deepEqual(steps.filter((step) => step.startsWith('lifecycle')), ['lifecycle:cached'])

    // Un autre worktree a les siennes ; un fichier de verrouillage changé les rejoue.
    await pods.prepare(project, { cwd: other }, false)
    assert.deepEqual(ran, [`${other}: make setup`, `${other}: /bin/bash -c pnpm install`])
    ran.length = 0
    writeFileSync(join(other, 'pnpm-lock.yaml'), 'lockfileVersion: 9')
    await pods.prepare(project, { cwd: other }, false)
    assert.equal(ran.length, 2)

    // Un worktree supprimé puis recréé au même chemin, même lockfile, n'a plus ses dépendances.
    ran.length = 0
    rmSync(other, { recursive: true })
    mkdirSync(other)
    writeFileSync(join(other, 'pnpm-lock.yaml'), 'lockfileVersion: 9')
    await pods.prepare(project, { cwd: other }, false)
    assert.equal(ran.length, 2)

    // Un serveur qui retrouve le pod ne rejoue pas postStartCommand.
    ran.length = 0
    pods.forget('p1')
    await pods.prepare(project, { cwd: workspacePath }, false)
    assert.deepEqual(ran, [])

    // Une commande en échec refuse la session, et se rejoue à la suivante.
    writeFileSync(join(other, 'pnpm-lock.yaml'), 'lockfileVersion: 9\nchanged: 1')
    failing = 'pnpm install'
    await assert.rejects(pods.prepare(project, { cwd: other }, false), (err: unknown) => err instanceof ContainerRefusal && /postCreateCommand/.test(err.message))
    failing = null
    ran.length = 0
    await pods.prepare(project, { cwd: other }, false)
    assert.equal(ran.length, 2)

    // Reconstruire efface le cache : tout se rejoue, postStartCommand compris sur le pod neuf, à la première session.
    const cache = join(data, 'service-data', 'p1', '.devcontainer-cache')
    assert.ok(existsSync(join(cache, 'stamps')))
    assert.equal(pods.hasServiceData('p1'), false, "le cache des commandes n'est pas une donnée des services")
    ran.length = 0
    await pods.restart(project)
    assert.equal(existsSync(join(cache, 'stamps')), false)
    assert.deepEqual(ran, [])
    await pods.prepare(project, { cwd: workspacePath }, false)
    assert.equal(ran.length, 3)
    assert.equal(ran[2], `${workspacePath}: /bin/bash -c echo started`)

    // Le pod monte le cache des paquets et y mène npm, sans toucher à XDG_CACHE_HOME.
    const dev = (created[0] as unknown as { spec: { containers: { env: { name: string; value: string }[]; volumeMounts: { subPath?: string }[] }[] } }).spec.containers[0]!
    assert.ok(dev.volumeMounts.some((mount) => mount.subPath === 'service-data/p1/.devcontainer-cache/packages'))
    assert.ok(!dev.volumeMounts.some((mount) => mount.subPath?.endsWith('stamps')))
    assert.deepEqual(dev.env.find((entry) => entry.name === 'npm_config_cache')?.value, join(cache, 'packages', 'npm'))
    assert.ok(!dev.env.some((entry) => entry.name === 'XDG_CACHE_HOME'))
  } finally {
    rmSync(data, { recursive: true, force: true })
  }
})

test('le pod des fils monte le vault à son chemin sous le volume des projets, rien du dossier de l’instance (#729)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'solera-pod-vault-'))
  try {
    const data = join(root, 'data')
    const workspaceDir = join(root, 'workspace')
    const vault = join(workspaceDir, 'notes')
    mkdirSync(vault, { recursive: true })
    mkdirSync(data, { recursive: true })
    const { pods, created } = manifestPods(data, { workspaceDir, defaultImage: 'solera:1-workstation' }, undefined, vault)
    await assert.rejects(pods.prepare(pods.threads, { cwd: vault, userId: 'alice' }, false), /disappeared/)
    const manifest = created[0] as unknown as Manifest & { spec: { containers: { workingDir: string }[] } }
    const dev = manifest.spec.containers[0]!
    assert.deepEqual(dev.volumeMounts.filter((mount) => mount.name === 'workspace').map((mount) => [mount.subPath, mount.mountPath]), [['notes', vault]])
    // Le vault n'est pas le projet du pod : son dossier de travail reste la racine.
    assert.equal(dev.workingDir, '/')

    // Hors du volume des projets, dans les données de Solera ou les contenant : dit, et pas monté.
    assert.match(pods.vaultRefusal('/srv/notes') ?? '', /not under/)
    assert.match(pods.vaultRefusal(workspaceDir) ?? '', /not under/)
    for (const inData of [data, root, join(data, 'vault'), join(data, 'claude-accounts'), join(data, 'container-homes', 'alice')]) {
      assert.match(pods.vaultRefusal(inData) ?? '', /data folder/, inData)
    }
    const accounts = join(data, 'claude-accounts')
    mkdirSync(accounts, { recursive: true })
    const refused = manifestPods(data, { workspaceDir, defaultImage: 'solera:1-workstation' }, undefined, accounts)
    await assert.rejects(refused.pods.prepare(refused.pods.threads, { cwd: join(data, 'threads', 'c1'), userId: 'alice' }, false), /disappeared/)
    const mounts = (refused.created[0] as unknown as Manifest).spec.containers[0]!.volumeMounts
    assert.ok(!mounts.some((mount) => mount.mountPath === accounts))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('le vault monté se lit dans les montages du pod, au chemin attendu seulement (#729)', () => {
  const pod = { metadata: { name: 'p' }, spec: { containers: [{ name: 'dev', volumeMounts: [{ subPath: 'notes', mountPath: '/w/notes' }] }] } } as PodObject
  assert.equal(mountedVault(pod, '/w/notes'), '/w/notes')
  assert.equal(mountedVault(pod, '/w/autres'), null)
  assert.equal(mountedVault(pod, null), null)
})

test("sceller un pod sans les réglages sealed du chart : le refus nomme ce qui manque, pas un CNI accusé à tort (#746, #753)", async () => {
  const api = { request: async () => null } as unknown as KubeApi
  const pods = new PodEnvironments(api, { ...POD_SETTINGS, sealed: null, sealedMissing: ['SOLERA_RUNNER_PORT (service.runnerPort)'] }, { data: tmpdir() } as Paths, () => [])
  const launcher = (pods as unknown as { ephemeralLauncher: { seal(podName: string, port: number): Promise<void> } }).ephemeralLauncher
  await assert.rejects(
    launcher.seal('solera-confined-x', 7600),
    (err: unknown) =>
      err instanceof ContainerRefusal && err.code === 'sealed_settings_missing' && err.params.missing === 'SOLERA_RUNNER_PORT (service.runnerPort)',
  )
})
