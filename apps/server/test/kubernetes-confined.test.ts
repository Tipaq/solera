import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DEVCONTAINER_WORKSPACE_ENVIRONMENT, MACHINE_WORKSPACE_ENVIRONMENT } from '@solera/protocol'
import type { Paths } from '../src/config.js'
import { claudeTranscripts } from '../src/agents/claude/transcript-home.js'
import { AGENTS_MOUNT } from '../src/environments/devcontainer/agents.js'
import { ephemeralPlan } from '../src/environments/devcontainer/ephemeral.js'
import { ContainerRefusal } from '../src/environments/devcontainer/refusal.js'
import type { ExecOptions, ExecStream, KubeApi } from '../src/environments/kubernetes/api.js'
import { confinedMounts } from '../src/environments/kubernetes/confined.js'
import { PodEnvironment, type RunningPod } from '../src/environments/kubernetes/environment.js'
import { isConfinedPod, PodEnvironments, podSettingsOf, type ContainerStatus, type PodObject } from '../src/environments/kubernetes/pods.js'
import { podManifest } from '../src/environments/kubernetes/spec.js'
import { workspaceScope } from './environment-support.js'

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
  }) as {
    metadata: { labels: Record<string, string> }
    spec: { restartPolicy: string; automountServiceAccountToken: boolean; volumes: { name: string }[]; containers: { workingDir: string }[] }
  }
  assert.equal(manifest.spec.restartPolicy, 'Never')
  assert.equal(manifest.spec.automountServiceAccountToken, false)
  assert.equal(manifest.metadata.labels['solera.dev/confined'], 'id-1')
  assert.equal(manifest.metadata.labels['solera.dev/project'], undefined)
  assert.deepEqual(manifest.spec.volumes.map((volume) => volume.name), ['data'])
  assert.equal(manifest.spec.containers[0]!.workingDir, '/data/worktrees/x')
  assert.equal(isConfinedPod(manifest as unknown as PodObject), true)
})

test("l'hôte confiné ne passe par un pod que si Solera connaît son image, et ses transcripts vont alors sur le volume de données", () => {
  const cluster = { KUBERNETES_SERVICE_HOST: '10.43.0.1' }
  assert.equal(podSettingsOf(cluster, { port: 7517 })?.hostImage, null)
  assert.equal(podSettingsOf({ ...cluster, SOLERA_ENVS_HOST_IMAGE: 'ghcr.io/tipaq/solera:1' }, { port: 7517 })?.hostImage, 'ghcr.io/tipaq/solera:1')
  const paths = { data: '/data', containerHomes: '/data/container-homes' } as Paths
  const confinedHost = { toolchain: 'machine', profile: 'workspace', userId: 'u1' } as const
  const confinedContainer = { toolchain: 'devcontainer', profile: 'workspace', userId: 'u1' } as const
  assert.equal(claudeTranscripts(paths, confinedHost, cluster).configDir.startsWith('/data/'), false)
  assert.equal(claudeTranscripts(paths, confinedHost, { ...cluster, SOLERA_ENVS_HOST_IMAGE: 'x' }).configDir, '/data/container-homes/u1/claude')
  assert.equal(claudeTranscripts(paths, confinedContainer, cluster).configDir, '/data/container-homes/u1/claude')
  assert.equal(claudeTranscripts(paths, confinedContainer, { ...cluster, SOLERA_ENVS: 'off' }).configDir.startsWith('/data/'), false)
})

/** Un `exec` joué d'avance, comme dans kubernetes-pods.test.ts : chaque appel est noté. */
function fakeExec(answer: (command: string[], stdin: string) => { stdout?: string; code: number }) {
  const calls: { options: ExecOptions; stdin: string }[] = []
  const exec = (options: ExecOptions): ExecStream => {
    const call = { options, stdin: '' }
    calls.push(call)
    const outs: ((data: Buffer) => void)[] = []
    const exits: ((code: number | null, error: Error | null) => void)[] = []
    let ended = false
    return {
      onStdout: (listener) => outs.push(listener),
      onStderr: () => undefined,
      onExit: (listener) => exits.push(listener),
      write: (data) => {
        call.stdin += String(data)
      },
      end: () => {
        if (ended) return
        ended = true
        setImmediate(() => {
          const result = answer(options.command, call.stdin)
          if (result.stdout) for (const listener of outs) listener(Buffer.from(result.stdout))
          for (const listener of exits) listener(result.code, null)
        })
      },
      resize: () => undefined,
      close: () => undefined,
    }
  }
  return { exec, calls }
}

test("une variable qui mène à l'hôte ne passe pas dans un pod confiné, même posée par Solera", async () => {
  const { exec, calls } = fakeExec(() => ({ code: 0 }))
  const pod: RunningPod = { name: 'p', namespace: 'solera-envs', workspace: '/w', loginShell: '/bin/sh', env: {}, agents: new Map(), soleraUrl: 'http://solera.solera.svc:7517' }
  const environment = new PodEnvironment(pod, { exec } as unknown as KubeApi, {}, DEVCONTAINER_WORKSPACE_ENVIRONMENT)
  assert.deepEqual(environment.environment, DEVCONTAINER_WORKSPACE_ENVIRONMENT)
  await environment.exec({ command: 'true', args: [], env: { CLAUDE_CONFIG_DIR: '/home/node/.claude', SSH_AUTH_SOCK: '/s', TOKEN: 't' }, timeoutMs: 5_000 })
  assert.match(calls[0]!.stdin, /TOKEN='t'/)
  assert.doesNotMatch(calls[0]!.stdin, /CLAUDE_CONFIG_DIR|SSH_AUTH_SOCK/)
})

/** Un cluster joué d'avance : le pod créé est aussitôt prêt, ses `exec` répondent selon le script. */
function fakeCluster(v: ReturnType<typeof volumes>, inodeOf: (path: string) => string, services: ContainerStatus[] = []) {
  const created: Record<string, unknown>[] = []
  const deleted: string[] = []
  const { exec, calls } = fakeExec((command) => {
    const script = command.slice(6).join(' ')
    if (command[2]?.startsWith('umask')) return { code: 0 }
    if (script.includes('ls -di')) return { stdout: command.slice(command.indexOf('verify') + 1).map(inodeOf).join('\n') + '\n', code: 0 }
    if (script.includes('getent passwd')) return { stdout: 'node:x:1000:1000::/home/node:/bin/bash\n', code: 0 }
    if (script.includes('-lc env')) return { stdout: 'PATH=/usr/bin\nHOME=/home/node\n', code: 0 }
    return { code: 0 }
  })
  const api = {
    exec,
    async request(method: string, path: string, body?: unknown) {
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
  const settings = podSettingsOf({ KUBERNETES_SERVICE_HOST: '10.43.0.1', SOLERA_ENVS_WORKSPACE_DIR: v.workspaceDir, SOLERA_ENVS_HOST_IMAGE: 'solera:1' }, { port: 7517 })!
  const pods = new PodEnvironments(api, settings, { data: v.dataDir, containerAgents: join(v.dataDir, 'container-agents'), devcontainerTrust: join(v.dataDir, 'devcontainer-trust') } as Paths, () => [])
  return { pods, created, deleted, calls }
}

/** Le propriétaire fait confiance au `devcontainer.json` du dépôt, tel qu'il est (#402). */
async function trustRepo(pods: PodEnvironments, workspacePath: string): Promise<void> {
  const project = { id: 'p1', workspacePath }
  assert.ok(await pods.trust.trust(project, pods.trust.state(project)!.hash, 'owner'))
}

test("le pod d'un terminal confiné démarre, voit ses montages, et disparaît à sa fermeture", async (t) => {
  const v = volumes()
  t.after(v.cleanup)
  const cluster = fakeCluster(v, (path) => String(lstatSync(path === AGENTS_MOUNT ? v.agentsRoot : path).ino))
  const provider = cluster.pods.hostConfined(null, workspaceScope(v.tree))
  await provider.open()
  const [manifest] = cluster.created as { metadata: { name: string; labels: Record<string, string> }; spec: { containers: { image: string }[] } }[]
  assert.equal(manifest!.spec.containers[0]!.image, 'solera:1')
  assert.ok(manifest!.metadata.labels['solera.dev/confined'])
  assert.equal(provider.podName, manifest!.metadata.name)
  assert.deepEqual(provider.environment, MACHINE_WORKSPACE_ENVIRONMENT)
  // Un terminal n'apporte aucun CLI : rien à sonder ni à télécharger.
  assert.ok(!cluster.calls.some((call) => call.options.command.join(' ').includes('uname -m')))
  await provider.close()
  assert.deepEqual(cluster.deleted, [manifest!.metadata.name])
})

test("un montage qui n'est pas le dossier que Solera a vérifié supprime le pod avant qu'une commande y tourne", async (t) => {
  const v = volumes()
  t.after(v.cleanup)
  // Le worktree a été remplacé par un lien vers la racine du volume entre la vérification et le montage.
  const cluster = fakeCluster(v, (path) => String(lstatSync(path === v.tree ? v.dataDir : path === AGENTS_MOUNT ? v.agentsRoot : path).ino))
  const provider = cluster.pods.hostConfined(null, workspaceScope(v.tree))
  await assert.rejects(provider.open(), (err: unknown) => err instanceof ContainerRefusal && err.code === 'devcontainer_unconfined')
  assert.equal(cluster.deleted.length, 1)
  assert.ok(!cluster.calls.some((call) => call.options.command.join(' ').includes('getent passwd')), 'rien ne doit tourner après la vérification')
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

test("une session confinée en copie a ses propres services dans son pod : des volumes vides, rien du projet ni de solera-data", async (t) => {
  const v = volumes()
  t.after(v.cleanup)
  composeProject(v)
  const cluster = fakeCluster(v, (path) => String(lstatSync(path === AGENTS_MOUNT ? v.agentsRoot : path).ino), [
    { name: 'svc-db', state: { running: { startedAt: new Date(Date.now() - 60_000).toISOString() } } },
    // Ponctuel : sorti sans erreur, il a fait son travail.
    { name: 'svc-cache', state: { terminated: { exitCode: 0, reason: 'Completed' } } },
  ])
  await trustRepo(cluster.pods, v.repo)
  const project = { id: 'p1', workspacePath: v.repo, confinedServices: 'copy' as const }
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
  assert.ok(!lines.some((line) => line.includes('cannot be reached')))
  // Le pod d'une copie ne redémarre rien : un service ponctuel n'y tourne qu'une fois.
  assert.ok(!lines.some((line) => line.includes('runs once')))
  await provider.close()
})

test("une session confinée sur les services partagés du projet prend sa copie dans le cluster, et le journal le dit", async (t) => {
  const v = volumes()
  t.after(v.cleanup)
  composeProject(v)
  const running = { running: { startedAt: new Date(Date.now() - 60_000).toISOString() } }
  const cluster = fakeCluster(v, (path) => String(lstatSync(path === AGENTS_MOUNT ? v.agentsRoot : path).ino), [
    { name: 'svc-db', state: running },
    { name: 'svc-cache', state: running },
  ])
  await trustRepo(cluster.pods, v.repo)
  // Le défaut d'un projet, puis le réglage écrit : les services partagés.
  for (const project of [{ id: 'p1', workspacePath: v.repo }, { id: 'p1', workspacePath: v.repo, confinedServices: 'shared' as const }]) {
    await cluster.pods.prepare(project, { cwd: v.tree }, true)
    const lines: string[] = []
    const provider = cluster.pods.ephemeral(project, workspaceScope(v.tree))
    await provider.open((line) => lines.push(line))
    assert.ok(lines.some((line) => line.includes('shared docker-compose services cannot be reached from a confined pod')))
    await provider.close()
  }
  const manifests = cluster.created as ConfinedManifest[]
  assert.equal(manifests.length, 2)
  for (const { spec } of manifests) {
    assert.deepEqual(spec.containers.map((container) => container.name), ['dev', 'svc-db', 'svc-cache'])
    assert.ok(spec.containers.slice(1).flatMap((container) => container.volumeMounts).every((mount) => mount.name.startsWith('svc-vol-')))
  }
})

test("sans docker-compose, le réglage des services ne change rien au pod confiné", async (t) => {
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
  const provider = cluster.pods.ephemeral({ id: 'p1', workspacePath: v.repo, confinedServices: 'copy' }, workspaceScope(v.tree))
  await assert.rejects(
    provider.open(),
    (err: unknown) => err instanceof ContainerRefusal && err.message.includes('the docker-compose service db: exited with code 1 (Error)'),
  )
  assert.equal(cluster.deleted.length, 1)
  assert.ok(!cluster.calls.some((call) => call.options.command.join(' ').includes('getent passwd')), 'rien ne doit tourner dans un pod refusé')
})
