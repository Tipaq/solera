import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DEVCONTAINER_WORKSPACE_ENVIRONMENT } from '@solera/protocol'
import type { Paths } from '../src/config.js'
import { claudeTranscripts } from '../src/agents/claude/transcript-home.js'
import { AGENTS_MOUNT } from '../src/environments/devcontainer/agents.js'
import { ephemeralPlan } from '../src/environments/devcontainer/ephemeral.js'
import { ContainerRefusal } from '../src/environments/devcontainer/refusal.js'
import type { KubeApi } from '../src/environments/kubernetes/api.js'
import { confinedMounts, DATA_SUBPATH_ROOTS, EphemeralPod } from '../src/environments/kubernetes/confined.js'
import { sealedPolicy } from '../src/environments/confined/sealed/policy.js'
import { sealedCa, writeTrustFiles } from '../src/environments/confined/sealed/proxy.js'
import { PodEnvironment, type RunningPod } from '../src/environments/kubernetes/environment.js'
import { isConfinedPod, PodEnvironments, podSettingsOf, type ContainerStatus, type PodObject } from '../src/environments/kubernetes/pods.js'
import { podManifest, sealedEgressPolicy } from '../src/environments/kubernetes/spec.js'
import { workspaceScope } from './environment-support.js'
import { fakePodRunners, POD_LOG } from './pod-runners.js'

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } })

/** Un volume des projets avec un dépôt, et un volume de données avec un worktree de ce dépôt. */
function volumes() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'solera-confined-pod-')))
  const workspaceDir = join(root, 'workspace')
  const dataDir = join(root, 'data')
  const repo = join(workspaceDir, 'shop')
  const tree = join(dataDir, 'worktrees', 'p1', 'tree')
  mkdirSync(repo, { recursive: true })
  mkdirSync(join(dataDir, 'worktrees', 'p1'), { recursive: true })
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init')
  git(repo, 'worktree', 'add', '-q', '-b', 'feat', tree)
  const agentsRoot = join(dataDir, 'container-agents')
  mkdirSync(agentsRoot, { recursive: true })
  return { root, workspaceDir, dataDir, repo, tree, agentsRoot, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

test("le pod confiné monte son worktree, et git en liste blanche, chaque dossier à son chemin et dans son volume", (t) => {
  const v = volumes()
  t.after(v.cleanup)
  const mounts = confinedMounts(ephemeralPlan(workspaceScope(v.tree)), { workspaceDir: v.workspaceDir, dataDir: v.dataDir }, v.agentsRoot)
  const admin = join(v.repo, '.git', 'worktrees', 'tree')
  const at = (mount: { subPath: string; mountPath: string; readOnly: boolean }) => [mount.subPath, mount.mountPath, mount.readOnly ? 'ro' : 'rw']
  assert.deepEqual(mounts.data.map(at).sort(), [
    ['container-agents', AGENTS_MOUNT, 'ro'],
    ['worktrees/p1/tree', v.tree, 'rw'],
    ['worktrees/p1/tree/.git', join(v.tree, '.git'), 'ro'],
    // Ce que l'hôte exécutera plus tard, posé vide pour être monté.
    ...['.claude', '.devcontainer', '.devcontainer.json', '.gitmodules', '.idea', '.mcp.json', '.vscode'].map((name) => [
      `worktrees/p1/tree/${name}`,
      join(v.tree, name),
      'ro',
    ]),
  ].sort())
  assert.deepEqual(mounts.workspace.map(at).sort(), [
    ['shop/.git', join(v.repo, '.git'), 'ro'],
    ['shop/.git/logs', join(v.repo, '.git', 'logs'), 'rw'],
    ['shop/.git/objects', join(v.repo, '.git', 'objects'), 'rw'],
    ['shop/.git/refs', join(v.repo, '.git', 'refs'), 'rw'],
    ['shop/.git/worktrees/tree', admin, 'rw'],
    ['shop/.git/worktrees/tree/commondir', join(admin, 'commondir'), 'ro'],
    ['shop/.git/worktrees/tree/config.worktree', join(admin, 'config.worktree'), 'ro'],
    ['shop/.git/worktrees/tree/gitdir', join(admin, 'gitdir'), 'ro'],
  ])
  // Ni le dépôt lui-même, ni un parent du worktree, ni la racine d'un volume.
  assert.ok(![...mounts.workspace, ...mounts.data].some((mount) => ['shop', 'worktrees', 'worktrees/p1', ''].includes(mount.subPath)))
})

test("un dossier inscriptible hors des volumes, ou hors de la liste blanche des données, refuse la session ; un lisible est laissé de côté", (t) => {
  const v = volumes()
  t.after(v.cleanup)
  const plan = ephemeralPlan(workspaceScope(v.tree))
  const refused = (writable: string) =>
    assert.throws(
      () => confinedMounts({ ...plan, writable: [...plan.writable, writable] }, { workspaceDir: v.workspaceDir, dataDir: v.dataDir }, v.agentsRoot),
      (err: unknown) => err instanceof ContainerRefusal && err.code === 'devcontainer_paths',
      writable,
    )
  refused(join(v.root, 'elsewhere'))
  refused(join(v.dataDir, 'claude-accounts', 'a1'))
  refused(v.dataDir)
  refused(v.workspaceDir)
  const mounts = confinedMounts(
    { ...plan, readable: [join(v.root, 'home', '.claude', 'CLAUDE.md'), join(v.dataDir, 'skill-library', 'global')] },
    { workspaceDir: v.workspaceDir, dataDir: v.dataDir },
    v.agentsRoot,
  )
  assert.deepEqual(mounts.skipped, [join(v.root, 'home', '.claude', 'CLAUDE.md')])
  // Les prototypes d'un projet sur son design system, et le dossier d'un fil hors projet (server-infra#80).
  const prototypes = join(v.dataDir, 'prototypes', 'ds1', 'p1')
  const thread = join(v.dataDir, 'threads', 'c1')
  const more = confinedMounts({ ...plan, writable: [...plan.writable, prototypes, thread] }, { workspaceDir: v.workspaceDir, dataDir: v.dataDir }, v.agentsRoot)
  assert.ok(more.data.some((mount) => mount.subPath === 'prototypes/ds1/p1' && !mount.readOnly))
  assert.ok(more.data.some((mount) => mount.subPath === 'threads/c1' && !mount.readOnly))
  assert.ok(mounts.data.some((mount) => mount.subPath === 'skill-library/global' && mount.readOnly))
})

test("le pod confiné ne redémarre pas, se reconnaît à son label, et ne monte pas un volume dont il n'a rien", () => {
  const manifest = podManifest({
    name: 'solera-confined-abcd1234-0123abcd',
    namespace: 'solera-envs',
    projectId: null,
    instance: 'abcd1234',
    devcontainer: { image: 'ghcr.io/tipaq/solera:0.27.0', user: null, containerEnv: {}, remoteEnv: {}, forwardPorts: [] },
    workspace: { claim: 'solera-workspace', mounts: [] },
    data: { claim: 'solera-data', mounts: [{ subPath: 'worktrees/x', mountPath: '/data/worktrees/x', readOnly: false }] },
    memory: { request: '512Mi', limit: '4Gi' },
    workingDir: '/data/worktrees/x',
    confined: 'id-1',
    runner: { secret: 'solera-confined-abcd1234-0123abcd', nodeDir: '/opt/solera/agents/node/v22.24.0', entry: '/opt/solera/agents/runner-host/x/main.js' },
  }) as {
    metadata: { labels: Record<string, string> }
    spec: { restartPolicy: string; automountServiceAccountToken: boolean; volumes: { name: string }[]; containers: { workingDir: string }[] }
  }
  assert.equal(manifest.spec.restartPolicy, 'Never')
  assert.equal(manifest.spec.automountServiceAccountToken, false)
  assert.equal(manifest.metadata.labels['solera.dev/confined'], 'id-1')
  assert.equal(manifest.metadata.labels['solera.dev/project'], undefined)
  assert.deepEqual(manifest.spec.volumes.map((volume) => volume.name), ['data', 'solera-runner'])
  assert.equal(manifest.spec.containers[0]!.workingDir, '/data/worktrees/x')
  assert.equal(isConfinedPod(manifest as unknown as PodObject), true)
})

test("l'image par défaut des pods vient du chart, et les transcripts d'une session confinée vont sur le volume de données", () => {
  const cluster = { KUBERNETES_SERVICE_HOST: '10.43.0.1' }
  assert.equal(podSettingsOf(cluster, { port: 7517 })?.defaultImage, null)
  assert.equal(podSettingsOf({ ...cluster, SOLERA_ENVS_DEFAULT_IMAGE: 'ghcr.io/tipaq/solera:1-workstation' }, { port: 7517 })?.defaultImage, 'ghcr.io/tipaq/solera:1-workstation')
  const paths = { data: '/data', containerHomes: '/data/container-homes' } as Paths
  const confinedContainer = { toolchain: 'devcontainer', profile: 'workspace', userId: 'u1' } as const
  assert.equal(claudeTranscripts(paths, confinedContainer, cluster).configDir, '/data/container-homes/u1/claude')
  assert.equal(claudeTranscripts(paths, confinedContainer, { ...cluster, SOLERA_ENVS: 'off' }).configDir.startsWith('/data/'), false)
})

test("une variable qui mène à l'hôte ne passe pas dans un pod confiné, même posée par Solera", async () => {
  const runners = fakePodRunners()
  const pod: RunningPod = { name: 'p', namespace: 'solera-envs', workspace: '/w', loginShell: '/bin/sh', env: {}, agents: new Map(), soleraUrl: 'http://solera.solera.svc:7517' }
  const environment = new PodEnvironment(pod, runners.processRelay('pod:p'), DEVCONTAINER_WORKSPACE_ENVIRONMENT, {})
  assert.deepEqual(environment.environment, DEVCONTAINER_WORKSPACE_ENVIRONMENT)
  assert.equal(environment.runnerHost, 'pod:p')
  await environment.exec({ command: 'true', args: [], env: { CLAUDE_CONFIG_DIR: '/home/node/.claude', SSH_AUTH_SOCK: '/s', TOKEN: 't' }, timeoutMs: 5_000 })
  const env = runners.spawned[0]!.spec.env!
  assert.equal(env.TOKEN, 't')
  assert.equal(env.CLAUDE_CONFIG_DIR, undefined)
  assert.equal(env.SSH_AUTH_SOCK, undefined)
})

/** Un cluster joué d'avance : le pod créé est aussitôt prêt, les processus de son hôte répondent selon le script. */
function fakeCluster(v: ReturnType<typeof volumes>, inodeOf: (path: string) => string, services: ContainerStatus[] = []) {
  const created: Record<string, unknown>[] = []
  const deleted: string[] = []
  const secrets: { method: string; name: string; body?: unknown }[] = []
  const runners = fakePodRunners((spec) => {
    const script = [spec.command, ...spec.args].join(' ')
    if (script.includes('ls -di')) return { stdout: spec.args.slice(spec.args.indexOf('verify') + 1).map(inodeOf).join('\n') + '\n', code: 0 }
    if (script.includes('getent passwd')) return { stdout: 'node:x:1000:1000::/home/node:/bin/bash\n', code: 0 }
    if (script.includes('-lc env')) return { stdout: 'PATH=/usr/bin\nHOME=/home/node\n', code: 0 }
    return { code: 0 }
  })
  const ran = (text: string) => runners.spawned.some((call) => [call.spec.command, ...call.spec.args].join(' ').includes(text))
  const api = {
    text: async () => POD_LOG,
    async request(method: string, path: string, body?: unknown) {
      if (path === '/api/v1/namespaces/solera-envs') return { metadata: { labels: { 'pod-security.kubernetes.io/enforce': 'restricted' } } }
      if (path.includes('/secrets')) {
        const name = method === 'POST' ? (body as { metadata: { name: string } }).metadata.name : path.split('/').at(-1)!
        secrets.push({ method, name, body })
        return null
      }
      if (method === 'POST') {
        created.push(body as Record<string, unknown>)
        return body
      }
      if (method === 'DELETE') {
        deleted.push(path.split('/').at(-1)!)
        return null
      }
      const name = path.split('/').at(-1)!
      const pod = created.find((manifest) => (manifest.metadata as { name: string }).name === name)
      return {
        metadata: { name, annotations: pod?.metadata && (pod.metadata as { annotations?: unknown }).annotations },
        spec: pod?.spec,
        status: { phase: 'Running', containerStatuses: [{ name: 'dev', ready: true, state: {} }, ...services] },
      }
    },
  } as unknown as KubeApi
  const settings = podSettingsOf({ KUBERNETES_SERVICE_HOST: '10.43.0.1', SOLERA_ENVS_WORKSPACE_DIR: v.workspaceDir, SOLERA_ENVS_DEFAULT_IMAGE: 'solera:1-workstation' }, { port: 7517 })!
  const pods = new PodEnvironments(api, settings, { data: v.dataDir, containerAgents: join(v.dataDir, 'container-agents'), devcontainers: join(v.dataDir, 'devcontainers'), devcontainerTrust: join(v.dataDir, 'devcontainer-trust') } as Paths, () => [])
  pods.useRunnerHosts(runners.hosts, runners.bundle)
  return { pods, created, deleted, secrets, runners, ran }
}

/** Le propriétaire fait confiance au `devcontainer.json` du dépôt, tel qu'il est (#402). */
async function trustRepo(pods: PodEnvironments, workspacePath: string): Promise<void> {
  const project = { id: 'p1', workspacePath }
  assert.ok(await pods.trust.trust(project, pods.trust.state(project)!.hash, 'owner'))
}

test("le pod d'un terminal confiné démarre, sur l'image par défaut sans devcontainer.json, voit ses montages, et disparaît à sa fermeture", async (t) => {
  const v = volumes()
  t.after(v.cleanup)
  const cluster = fakeCluster(v, (path) => String(lstatSync(path === AGENTS_MOUNT ? v.agentsRoot : path).ino))
  const provider = cluster.pods.ephemeral({ id: 'p1', workspacePath: v.repo }, workspaceScope(v.tree))
  await provider.open()
  const [manifest] = cluster.created as { metadata: { name: string; labels: Record<string, string> }; spec: { containers: { image: string }[] } }[]
  assert.equal(manifest!.spec.containers[0]!.image, 'solera:1-workstation')
  assert.ok(manifest!.metadata.labels['solera.dev/confined'])
  assert.equal(provider.podName, manifest!.metadata.name)
  assert.deepEqual(provider.environment, DEVCONTAINER_WORKSPACE_ENVIRONMENT)
  // Son hôte de runner porte ses processus : la vérification des montages y est passée.
  const name = manifest!.metadata.name
  assert.equal(provider.runnerHost, `pod:${name}`)
  assert.ok(cluster.runners.spawned.every((call) => call.key === `pod:${name}`))
  assert.ok(cluster.ran('ls -di'))
  // Le Secret du boot, créé avant le pod, avec un jeton neuf.
  assert.deepEqual(cluster.secrets.filter((call) => call.method === 'POST').map((call) => call.name), [name])
  assert.deepEqual(cluster.runners.provisioned, [{ key: `pod:${name}`, token: undefined }])
  await provider.close()
  assert.deepEqual(cluster.deleted, [name])
  assert.deepEqual(cluster.runners.retired.at(-1), `pod:${name}`)
  assert.equal(cluster.secrets.at(-1)?.method, 'DELETE')
})

test("au démarrage, le ménage des pods confinés emporte aussi les Secrets qu'un serveur mort a laissés sans pod", async (t) => {
  const v = volumes()
  t.after(v.cleanup)
  const cluster = fakeCluster(v, (path) => String(lstatSync(path).ino))
  assert.equal(await cluster.pods.sweepEphemeral(), 0)
  const [sweep] = cluster.secrets
  assert.equal(sweep?.method, 'DELETE')
  assert.match(decodeURIComponent(sweep!.name), /^secrets\?labelSelector=solera\.dev\/instance=[\w-]+,solera\.dev\/confined$/)
})

test("un pod confiné ouvert pendant le ménage du démarrage l'attend : le ménage n'emporte pas son Secret", async (t) => {
  const v = volumes()
  t.after(v.cleanup)
  const cluster = fakeCluster(v, (path) => String(lstatSync(path === AGENTS_MOUNT ? v.agentsRoot : path).ino))
  // La suppression des Secrets par labels traîne, comme sur un cluster lent.
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  const api = (cluster.pods as unknown as { api: { request: (method: string, path: string, body?: unknown) => Promise<unknown> } }).api
  const request = api.request.bind(api)
  api.request = async (method, path, body) => {
    if (method === 'DELETE' && path.includes('/secrets?labelSelector=')) await held
    return request(method, path, body)
  }
  const sweep = cluster.pods.sweepEphemeral()
  const provider = cluster.pods.ephemeral({ id: 'p1', workspacePath: v.repo }, workspaceScope(v.tree))
  const opened = provider.open()
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(cluster.secrets.some((call) => call.method === 'POST'), false)
  release()
  await sweep
  await opened
  const order = cluster.secrets.map((call) => call.method)
  assert.ok(order.indexOf('POST') > order.indexOf('DELETE'))
  await provider.close()
})

test("un montage qui n'est pas le dossier que Solera a vérifié supprime le pod avant qu'une commande y tourne", async (t) => {
  const v = volumes()
  t.after(v.cleanup)
  // Le worktree a été remplacé par un lien vers la racine du volume entre la vérification et le montage.
  const cluster = fakeCluster(v, (path) => String(lstatSync(path === v.tree ? v.dataDir : path === AGENTS_MOUNT ? v.agentsRoot : path).ino))
  const provider = cluster.pods.ephemeral({ id: 'p1', workspacePath: v.repo }, workspaceScope(v.tree))
  await assert.rejects(provider.open(), (err: unknown) => err instanceof ContainerRefusal && err.code === 'devcontainer_unconfined')
  assert.equal(cluster.deleted.length, 1)
  assert.ok(!cluster.ran('getent passwd'), 'rien ne doit tourner après la vérification')
})

/** Un dev container docker-compose dans le dépôt : un Postgres qui monte un fichier du projet et le socket de Docker, un Redis. */
function composeProject(v: ReturnType<typeof volumes>) {
  mkdirSync(join(v.repo, '.devcontainer'))
  writeFileSync(join(v.repo, 'init.sql'), 'select 1;')
  writeFileSync(
    join(v.repo, '.devcontainer', 'docker-compose.yml'),
    'services:\n  dev:\n    image: node:22\n  db:\n    image: postgres:16\n    mem_limit: 512m\n    volumes: [pgdata:/var/lib/postgresql/data, ../init.sql:/docker-entrypoint-initdb.d/init.sql:ro, /var/run/docker.sock:/var/run/docker.sock]\n  cache:\n    image: redis:7\n    restart: "no"\nvolumes:\n  pgdata:\n',
  )
  writeFileSync(join(v.repo, '.devcontainer', 'devcontainer.json'), JSON.stringify({ dockerComposeFile: 'docker-compose.yml', service: 'dev' }))
}

type ConfinedManifest = {
  spec: {
    restartPolicy: string
    containers: { name: string; resources: { limits: { memory: string } }; volumeMounts: { name: string }[] }[]
    initContainers?: { volumeMounts: { name: string }[] }[]
    hostAliases?: { hostnames: string[] }[]
    volumes: { name: string; emptyDir?: unknown; persistentVolumeClaim?: unknown }[]
  }
}

test("une session confinée a toujours ses propres services dans son pod : des volumes vides, rien du projet ni de solera-data", async (t) => {
  const v = volumes()
  t.after(v.cleanup)
  composeProject(v)
  const cluster = fakeCluster(v, (path) => String(lstatSync(path === AGENTS_MOUNT ? v.agentsRoot : path).ino), [
    { name: 'svc-db', state: { running: { startedAt: new Date(Date.now() - 60_000).toISOString() } } },
    // Ponctuel : sorti sans erreur, il a fait son travail.
    { name: 'svc-cache', state: { terminated: { exitCode: 0, reason: 'Completed' } } },
  ])
  await trustRepo(cluster.pods, v.repo)
  const project = { id: 'p1', workspacePath: v.repo }
  await cluster.pods.prepare(project, { cwd: v.tree }, true)
  const lines: string[] = []
  const provider = cluster.pods.ephemeral(project, workspaceScope(v.tree))
  await provider.open((line) => lines.push(line))
  const [manifest] = cluster.created as ConfinedManifest[]
  const { spec } = manifest!
  assert.equal(spec.restartPolicy, 'Never')
  assert.deepEqual(spec.containers.map((container) => container.name), ['dev', 'svc-db', 'svc-cache'])
  assert.deepEqual(spec.hostAliases, [{ ip: '127.0.0.1', hostnames: ['dev', 'db', 'cache'] }])
  // Le budget du projet (4Gi par défaut) moins les limites des services : 512Mi et 1Gi.
  assert.equal(spec.containers[0]!.resources.limits.memory, '2560Mi')
  // La frontière de #312 : seul le dev container voit les volumes de Solera.
  const serviceMounts = [...spec.containers.slice(1), ...(spec.initContainers ?? [])].flatMap((container) => container.volumeMounts)
  assert.ok(serviceMounts.length > 0)
  assert.ok(serviceMounts.every((mount) => mount.name.startsWith('svc-vol-')), JSON.stringify(serviceMounts))
  const serviceVolumes = spec.volumes.filter((volume) => volume.name.startsWith('svc-vol-'))
  assert.ok(serviceVolumes.every((volume) => volume.emptyDir && !volume.persistentVolumeClaim))
  assert.ok(lines.some((line) => line.includes('init.sql') && line.includes('starts empty')))
  assert.ok(lines.some((line) => line.includes('own copy of the docker-compose services: db, cache')))
  // Le pod d'une copie ne redémarre rien : un service ponctuel n'y tourne qu'une fois.
  assert.ok(!lines.some((line) => line.includes('runs once')))
  await provider.close()
})

test("sans docker-compose, le pod confiné n'a que son dev container", async (t) => {
  const v = volumes()
  t.after(v.cleanup)
  mkdirSync(join(v.repo, '.devcontainer'))
  writeFileSync(join(v.repo, '.devcontainer', 'devcontainer.json'), JSON.stringify({ image: 'node:22' }))
  const cluster = fakeCluster(v, (path) => String(lstatSync(path === AGENTS_MOUNT ? v.agentsRoot : path).ino))
  await trustRepo(cluster.pods, v.repo)
  const provider = cluster.pods.ephemeral({ id: 'p1', workspacePath: v.repo }, workspaceScope(v.tree))
  await provider.open()
  const [manifest] = cluster.created as ConfinedManifest[]
  assert.deepEqual(manifest!.spec.containers.map((container) => container.name), ['dev'])
  assert.equal(manifest!.spec.containers[0]!.resources.limits.memory, '4096Mi')
  assert.equal(manifest!.spec.hostAliases, undefined)
  await provider.close()
})

test("un service de la copie qui sort au démarrage refuse la session et supprime son pod : il ne serait pas relancé", async (t) => {
  const v = volumes()
  t.after(v.cleanup)
  composeProject(v)
  const cluster = fakeCluster(v, (path) => String(lstatSync(path === AGENTS_MOUNT ? v.agentsRoot : path).ino), [
    { name: 'svc-db', state: { terminated: { exitCode: 1, reason: 'Error' } } },
    { name: 'svc-cache', state: { running: { startedAt: new Date(Date.now() - 60_000).toISOString() } } },
  ])
  await trustRepo(cluster.pods, v.repo)
  const provider = cluster.pods.ephemeral({ id: 'p1', workspacePath: v.repo }, workspaceScope(v.tree))
  await assert.rejects(
    provider.open(),
    (err: unknown) => err instanceof ContainerRefusal && err.message.includes('the docker-compose service db: exited with code 1 (Error)'),
  )
  assert.equal(cluster.deleted.length, 1)
  assert.ok(!cluster.ran('getent passwd'), 'rien ne doit tourner dans un pod refusé')
})

test("l'admission du chart permet sous solera-data les dossiers que Solera monte, et eux seuls (#418)", () => {
  const template = readFileSync(new URL('../../../deploy/helm/solera/templates/envs-admission.yaml', import.meta.url), 'utf8')
  const list = /m\.subPath\.split\('\/'\)\[0\] in \[([^\]]+)\]/.exec(template)
  assert.ok(list, 'la liste blanche des subPath doit se trouver dans le template')
  const roots = [...list[1]!.matchAll(/'([^']+)'/g)].map((match) => match[1]!)
  assert.deepEqual(roots.sort(), [...DATA_SUBPATH_ROOTS].sort())
})

test('sealed (#631) : le pod naît en préparation, et les réglages des proxys viennent du chart', () => {
  const manifest = podManifest({
    name: 'solera-confined-abcd1234-0123abcd',
    namespace: 'solera-envs',
    projectId: 'p1',
    instance: 'abcd1234',
    devcontainer: { image: 'img', user: null, containerEnv: {}, remoteEnv: {}, forwardPorts: [] },
    workspace: { claim: 'solera-workspace', mounts: [] },
    data: { claim: 'solera-data', mounts: [] },
    memory: { request: '512Mi', limit: '4Gi' },
    runner: { secret: 'solera-confined-abcd1234-0123abcd', nodeDir: '/opt/solera/agents/node/v22.24.0', entry: '/opt/solera/agents/runner-host/x/main.js' },
    confined: 'id-1',
    sealed: true,
  }) as { metadata: { labels: Record<string, string> } }
  assert.equal(manifest.metadata.labels['solera.dev/network'], 'preparing')
  const cluster = { KUBERNETES_SERVICE_HOST: '10.43.0.1' }
  assert.equal(podSettingsOf(cluster, { port: 7517 })?.sealed, null)
  const sealed = {
    ...cluster,
    SOLERA_POD_IP: '10.42.0.7',
    SOLERA_ENVS_SEALED_PORTS: '7600-7699',
    SOLERA_AGENT_PORT: '7518',
    SOLERA_RUNNER_PORT: '7519',
    SOLERA_ENVS_RUNNER_URL: 'http://solera.solera.svc:7519',
    SOLERA_NAMESPACE: 'solera',
    SOLERA_ENVS_SOLERA_SELECTOR: 'app.kubernetes.io/name=solera,app.kubernetes.io/instance=solera',
  }
  assert.deepEqual(podSettingsOf(sealed, { port: 7517 })?.sealed, {
    host: '10.42.0.7',
    ports: { from: 7600, to: 7699 },
    agentPort: 7518,
    runnerPort: 7519,
    solera: { namespace: 'solera', labels: { 'app.kubernetes.io/name': 'solera', 'app.kubernetes.io/instance': 'solera' } },
  })
  assert.equal(podSettingsOf({ ...sealed, SOLERA_ENVS_SOLERA_SELECTOR: '' }, { port: 7517 })?.sealed, null)
  // Sans le port des hôtes, l'hôte d'un pod scellé perdrait le serveur : pas de `sealed` (#416).
  assert.equal(podSettingsOf({ ...sealed, SOLERA_RUNNER_PORT: '' }, { port: 7517 })?.sealed, null)
  assert.equal(podSettingsOf({ ...sealed, SOLERA_ENVS_RUNNER_URL: '' }, { port: 7517 })?.sealed, null)
  assert.equal(podSettingsOf({ ...sealed, SOLERA_ENVS_SEALED_PORTS: '7699-7600' }, { port: 7517 })?.sealed, null)
  // Ce qui manque se nomme, avec la valeur du chart qui le pose (#753).
  assert.equal(podSettingsOf(sealed, { port: 7517 })?.sealedMissing, undefined)
  assert.deepEqual(podSettingsOf({ ...sealed, SOLERA_RUNNER_PORT: '', SOLERA_ENVS_RUNNER_URL: '' }, { port: 7517 })?.sealedMissing, [
    'SOLERA_ENVS_RUNNER_URL (service.runnerPort)',
    'SOLERA_RUNNER_PORT (service.runnerPort)',
  ])
  assert.deepEqual(podSettingsOf({ ...sealed, SOLERA_ENVS_SEALED_PORTS: '7699-7600' }, { port: 7517 })?.sealedMissing, [
    'SOLERA_ENVS_SEALED_PORTS (environments.sealedProxyPorts)',
  ])
})

test('sealed (#631) : la NetworkPolicy commune laisse les pods scellés à la leur, qui ne sort que vers les proxys', () => {
  const template = readFileSync(new URL('../../../deploy/helm/solera/templates/envs-networkpolicy.yaml', import.meta.url), 'utf8')
  assert.match(template, /key: solera\.dev\/network\n\s+operator: NotIn\n\s+values: \["sealed"\]/u)
  const sealed = template.slice(template.indexOf('-envs-sealed'))
  assert.match(sealed, /solera\.dev\/network: sealed/u)
  // Aucune sortie commune : chaque pod reçoit la sienne, vers le seul port de son proxy.
  assert.match(sealed, /egress: \[\]/u)
  assert.doesNotMatch(sealed, /port: 53|ipBlock|7518|sealedProxyPorts/u, 'ni DNS, ni internet, ni le port des agents, ni la plage')
  const rbac = readFileSync(new URL('../../../deploy/helm/solera/templates/envs-rbac.yaml', import.meta.url), 'utf8')
  assert.match(rbac, /resources: \["pods"\]\n\s+verbs: \[[^\]]*"patch"/u)
  assert.match(rbac, /resources: \["networkpolicies"\]\n\s+verbs: \["get", "list", "create", "delete"\]/u)
  const policy = sealedEgressPolicy({
    name: 'solera-confined-x',
    namespace: 'solera-envs',
    instance: 'abcd1234',
    confined: 'id-1',
    solera: { namespace: 'solera', labels: { 'app.kubernetes.io/name': 'solera' } },
    port: 7642,
    runnerPort: 7519,
  }) as { spec: { podSelector: { matchLabels: Record<string, string> }; egress: { ports: { port: number }[]; to: unknown[] }[] } }
  assert.deepEqual(policy.spec.podSelector.matchLabels, { 'solera.dev/confined': 'id-1', 'solera.dev/network': 'sealed' })
  // Le proxy de la session, et le port des hôtes de runner (#416) : jamais celui des agents.
  assert.deepEqual(policy.spec.egress.map((rule) => rule.ports.map((p) => p.port)), [[7642, 7519]])
})

/** Un pod confiné en mémoire, qui répond à la sonde de sortie directe par `probeCode`. */
function fakeSealedPod(probeCode: () => number) {
  const calls: string[] = []
  const forced: Record<string, string>[] = []
  const inner = {
    podName: 'solera-confined-x',
    exec: async (request: { args: string[] }) => {
      const script = request.args[1] ?? ''
      calls.push(script.startsWith('mkdir') ? 'mkdir' : 'probe')
      return { stdout: '', stderr: '', code: script.startsWith('mkdir') ? 0 : probeCode() }
    },
    copyIn: async (_host: string, inside: string) => void calls.push(`copy ${inside}`),
    force: (env: Record<string, string>) => void forced.push(env),
    urlOfHost: (url: string) => url,
  }
  const launcher = {
    start: async () => inner as unknown as PodEnvironment,
    remove: async () => void calls.push('remove'),
    seal: async (name: string, port: number) => void calls.push(`seal ${name} ${port > 0 ? 'port' : ''}`),
  }
  return { calls, forced, launcher }
}

test('sealed (#631) : le pod scellé reçoit la CA, son label, puis le proxy ; le MCP reste sur la boucle locale', async (t) => {
  const v = volumes()
  t.after(v.cleanup)
  const dataDir = mkdtempSync(join(tmpdir(), 'solera-sealed-pod-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const ca = sealedCa(dataDir)
  const trust = writeTrustFiles(join(dataDir, 'trust'), ca)
  const mcp = { host: '127.0.0.1', port: 7518 }
  const { calls, forced, launcher } = fakeSealedPod(() => 1)
  const pod = new EphemeralPod(launcher, {
    project: { id: 'p1', workspacePath: v.repo, memoryLimit: null },
    plan: ephemeralPlan(workspaceScope(v.tree)),
    cwd: v.tree,
    agent: null,
    sealed: { policy: sealedPolicy({ agent: 'claude', mcp }), ca, trust, listen: { host: '127.0.0.1', ports: { from: 47600, to: 47699 } }, mcp, probe: { host: '10.42.0.7', port: 7518 } },
  })
  t.after(() => pod.close())
  assert.deepEqual(pod.environment, { toolchain: 'devcontainer', profile: 'sealed' })
  await pod.open()
  await pod.seal!()
  assert.deepEqual(calls, ['mkdir', 'copy /tmp/solera-sealed/ca.crt', 'copy /tmp/solera-sealed/ca-bundle.crt', 'seal solera-confined-x port', 'probe'])
  assert.match(forced[0]!.HTTPS_PROXY!, /^http:\/\/127\.0\.0\.1:476\d\d$/u)
  assert.equal(forced[0]!.NO_PROXY, '')
  assert.equal(forced[0]!.NODE_EXTRA_CA_CERTS, '/tmp/solera-sealed/ca.crt')
  assert.equal(pod.urlOfHost('http://127.0.0.1:7517/api/v1/mcp'), 'http://127.0.0.1:7518/api/v1/mcp')
  assert.ok(pod.isSealed)
})

test('sealed (#631) : une image sans outil pour vérifier la coupure refuse la session', async (t) => {
  const v = volumes()
  t.after(v.cleanup)
  const dataDir = mkdtempSync(join(tmpdir(), 'solera-sealed-pod-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const ca = sealedCa(dataDir)
  const mcp = { host: '127.0.0.1', port: 7518 }
  const { launcher } = fakeSealedPod(() => 2)
  const pod = new EphemeralPod(launcher, {
    project: { id: 'p1', workspacePath: v.repo, memoryLimit: null },
    plan: ephemeralPlan(workspaceScope(v.tree)),
    cwd: v.tree,
    agent: null,
    sealed: { policy: sealedPolicy({ agent: 'claude', mcp }), ca, trust: writeTrustFiles(join(dataDir, 'trust'), ca), listen: { host: '127.0.0.1', ports: { from: 47700, to: 47799 } }, mcp, probe: { host: '10.42.0.7', port: 7518 } },
  })
  t.after(() => pod.close())
  await pod.open()
  await assert.rejects(pod.seal!(), (err: unknown) => err instanceof ContainerRefusal && err.code === 'sealed_unverifiable')
  assert.equal(pod.isSealed, false)
})
