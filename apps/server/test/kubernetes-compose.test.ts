import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ContainerRefusal } from '../src/environments/devcontainer/refusal.js'
import { portsConfigOf } from '../src/environments/devcontainer/ports.js'
import { previewPorts } from '../src/environments/kubernetes/preview.js'
import { bytesOf, devcontainerComposeOf, dotenvOf, interpolate, parseCompose, selectServices, shellWords } from '../src/environments/kubernetes/compose.js'
import { servicesOfPod, servicesTrouble, stuckService, podReady, type PodObject } from '../src/environments/kubernetes/pods.js'
import { devMemoryOf, podDevcontainerOf, podManifest, podPortsConfig, podServicesOf } from '../src/environments/kubernetes/spec.js'

const WORKSPACE_ROOT = '/home/node/workspace'
const PROJECT = '/home/node/workspace/syncwave'

/** Le compose de Syncwave (docker-compose.dev.yml), réduit, avec un service de dev container. */
const SYNCWAVE = `
services:
  workspace:
    image: mcr.microsoft.com/devcontainers/javascript-node:22
    command: sleep infinity
    environment:
      DB_HOST: postgres
    volumes:
      - ..:/workspaces/syncwave:cached
  postgres:
    image: postgres:16-alpine
    container_name: syncwave_postgres
    environment:
      POSTGRES_USER: \${DB_USER:-syncwave}
      POSTGRES_PASSWORD: \${DB_PASSWORD:-syncwave}
    ports:
      - "5433:5432"
    volumes:
      - postgres_data:/var/lib/postgresql/data
      - ./docker/init.sql:/docker-entrypoint-initdb.d/init.sql:ro
  redis:
    image: redis:7-alpine
    ports:
      - "\${REDIS_HOST_PORT:-6379}:6379"
    volumes:
      - redis_data:/data
  minio:
    image: minio/minio:latest
    command: server /data --console-address ":9001"
    ports: ["\${MINIO_HOST_PORT:-9000}:9000", "9001:9001"]
    volumes:
      - minio_data:/data
  api:
    build:
      context: .
    depends_on:
      postgres:
        condition: service_healthy
volumes:
  postgres_data:
  redis_data:
  minio_data:
`

test('les variables se remplacent comme sous compose, sans prendre celles de Solera', () => {
  const env = { USER: 'tim', EMPTY: '' }
  assert.equal(interpolate('${USER}-${MISSING:-def}-${EMPTY:-x}-${EMPTY-y}-$$HOME-$USER', env), 'tim-def-x--$HOME-tim')
  assert.equal(interpolate('${USER:+set}${MISSING+no}', env), 'set')
  assert.equal(interpolate('${MISSING:-${USER}}', env), 'tim')
  assert.throws(() => interpolate('${MISSING:?needed}', env), /MISSING is required: needed/)
  assert.deepEqual(dotenvOf('# c\nexport A=1\nB="two words" # c\nC=three # c\nD=\'$x\'\n'), { A: '1', B: 'two words', C: 'three', D: '$x' })
  assert.deepEqual(shellWords(`server /data --console-address ":9001" 'a b' c\\ d`), ['server', '/data', '--console-address', ':9001', 'a b', 'c d'])
  assert.equal(bytesOf('512m'), 512 * 1024 ** 2)
  assert.equal(bytesOf('1.5g'), 1.5 * 1024 ** 3)
  assert.equal(bytesOf('2GB'), 2 * 1024 ** 3)
  assert.equal(bytesOf('nope'), null)
})

test("les fichiers compose se fusionnent dans l'ordre : l'image remplace, l'environnement et les volumes s'ajoutent", () => {
  const services = parseCompose(
    [
      { path: '/p/compose.yml', content: 'services:\n  db:\n    image: postgres:15\n    environment: [A=1, B=2]\n    volumes: [data:/var/lib/data, ./x:/x]\n' },
      { path: '/p/compose.override.yml', content: 'services:\n  db:\n    image: postgres:16\n    environment: { B: 3, C: 4 }\n    volumes: ["./y:/x:ro"]\n' },
    ],
    {},
    '/p',
  )
  const db = services.get('db')!
  assert.equal(db.image, 'postgres:16')
  assert.deepEqual(db.environment, { A: '1', B: '3', C: '4' })
  assert.deepEqual(db.volumes, [
    { type: 'volume', source: 'data', target: '/var/lib/data', readOnly: false },
    { type: 'bind', source: '/p/y', target: '/x', readOnly: true },
  ])
})

test('le dev container et ses services : runServices, sinon tous sans profil, dépendances comprises ; ce qui construit est refusé', () => {
  const all = parseCompose(
    [
      {
        path: '/p/c.yml',
        content:
          'services:\n  dev:\n    image: node:22\n    depends_on: [db]\n  db:\n    image: postgres:16\n  cache:\n    image: redis:7\n  tools:\n    image: x\n    profiles: [tools]\n  web:\n    build: .\n',
      },
    ],
    {},
    '/p',
  )
  const refusedBuild = (err: unknown) => err instanceof ContainerRefusal && err.code === 'devcontainer_prebuild' && /"web" builds its image/.test(err.message)
  assert.throws(() => selectServices(all, 'dev', null), refusedBuild)
  assert.deepEqual(selectServices(all, 'dev', ['cache']).services.map((service) => service.name), ['cache', 'db'])
  assert.deepEqual(selectServices(all, 'dev', []).services.map((service) => service.name), ['db'])
  assert.throws(() => selectServices(all, 'web', []), (err: unknown) => err instanceof ContainerRefusal && err.code === 'devcontainer_prebuild')
  assert.throws(() => selectServices(all, 'nope', []), /no service "nope"/)
})

function syncwaveProject(): { dir: string; configPath: string; configuration: Record<string, unknown> } {
  const dir = mkdtempSync(join(tmpdir(), 'compose-'))
  mkdirSync(join(dir, '.devcontainer'))
  mkdirSync(join(dir, 'docker'))
  writeFileSync(join(dir, 'docker', 'init.sql'), 'select 1;')
  writeFileSync(join(dir, '.devcontainer', 'docker-compose.yml'), SYNCWAVE.replaceAll('./docker/', '../docker/'))
  writeFileSync(join(dir, '.devcontainer', '.env'), 'DB_PASSWORD=from-dotenv\n')
  const configuration = {
    dockerComposeFile: 'docker-compose.yml',
    service: 'workspace',
    runServices: ['postgres', 'redis', 'minio'],
    forwardPorts: [3000, 'minio:9001'],
    containerEnv: { NODE_ENV: 'development' },
  }
  return { dir, configPath: join(dir, '.devcontainer', 'devcontainer.json'), configuration }
}

test('Syncwave : le dev container prend l\'image et l\'environnement de son service, le .env du projet remplit les variables', () => {
  const { configPath, configuration } = syncwaveProject()
  const compose = devcontainerComposeOf(configuration, configPath)
  assert.deepEqual(compose.services.map((service) => service.name), ['postgres', 'redis', 'minio'])
  const postgres = compose.services[0]!
  assert.deepEqual(postgres.environment, { POSTGRES_USER: 'syncwave', POSTGRES_PASSWORD: 'from-dotenv' })
  assert.deepEqual(compose.services[2]!.command, ['server', '/data', '--console-address', ':9001'])
  const devcontainer = podDevcontainerOf(configuration, PROJECT, undefined, compose.dev)
  assert.equal(devcontainer.image, 'mcr.microsoft.com/devcontainers/javascript-node:22')
  assert.deepEqual(devcontainer.containerEnv, { DB_HOST: 'postgres', NODE_ENV: 'development' })
})

test('Syncwave : les services deviennent des conteneurs restricted du pod, joignables par leur nom, volumes vides préparés pour l\'uid 1000', () => {
  const { dir, configPath, configuration } = syncwaveProject()
  const compose = devcontainerComposeOf(configuration, configPath)
  const services = podServicesOf(compose, { mode: 'shared', devImage: 'node:22', workspace: { root: tmpdir(), project: dir }, exists: () => true, devPorts: [3000] })
  assert.deepEqual(services.names, ['postgres', 'redis', 'minio'])
  assert.deepEqual(services.hostAliases, ['workspace', 'postgres', 'redis', 'minio'])
  // `syncwave_postgres` n'est pas un nom d'hôte valide dans Kubernetes : on le dit.
  assert.ok(services.notes.some((note) => note.includes('syncwave_postgres')))
  assert.ok(services.notes.some((note) => note.includes('"workspace" are not mounted')))
  const [postgres, redis, minio] = services.containers as {
    name: string
    image: string
    args?: string[]
    resources: unknown
    securityContext: unknown
    volumeMounts: Record<string, unknown>[]
  }[]
  assert.equal(postgres!.name, 'svc-postgres')
  assert.deepEqual(postgres!.securityContext, { allowPrivilegeEscalation: false, runAsNonRoot: true, capabilities: { drop: ['ALL'] } })
  assert.deepEqual(postgres!.resources, { requests: { memory: '128Mi' }, limits: { memory: '1024Mi' } })
  assert.deepEqual(postgres!.volumeMounts, [
    { name: 'svc-vol-0', mountPath: '/var/lib/postgresql/data', subPath: 'data' },
    { name: 'workspace', mountPath: '/docker-entrypoint-initdb.d/init.sql', subPath: `${dir.slice(tmpdir().length + 1)}/docker/init.sql`, readOnly: true },
  ])
  assert.deepEqual(redis!.volumeMounts, [{ name: 'svc-vol-1', mountPath: '/data', subPath: 'data' }])
  assert.deepEqual(minio!.args, ['server', '/data', '--console-address', ':9001'])
  assert.deepEqual(services.volumes, [
    { name: 'svc-vol-0', emptyDir: {} },
    { name: 'svc-vol-1', emptyDir: {} },
    { name: 'svc-vol-2', emptyDir: {} },
  ])
  const [prepare] = services.initContainers as { image: string; command: string[]; securityContext: unknown; resources: { requests: { memory: string } } }[]
  assert.equal(prepare!.image, 'node:22')
  assert.deepEqual(prepare!.command.slice(4), ['/volumes/svc-vol-0', '/volumes/svc-vol-1', '/volumes/svc-vol-2'])
  assert.ok(prepare!.resources.requests.memory)

  const manifest = podManifest({
    name: 'solera-env-x',
    namespace: 'solera-envs',
    projectId: 'p1',
    instance: 'abcd1234',
    devcontainer: podDevcontainerOf(configuration, dir, undefined, compose.dev),
    workspace: { claim: 'solera-workspace', mounts: [{ subPath: 'syncwave', mountPath: dir, readOnly: false }] },
    data: { claim: 'solera-data', mounts: [{ subPath: 'worktrees/p1', mountPath: '/data/worktrees/p1', readOnly: false }] },
    memory: { request: '512Mi', limit: '4Gi' },
    services,
    runner: { secret: 'solera-env-x', nodeDir: '/opt/solera/agents/node/v22.24.0', entry: '/opt/solera/agents/runner-host/x/main.js' },
  }) as { spec: { containers: { name: string }[]; initContainers: unknown[]; hostAliases: unknown; volumes: { name: string }[] } }
  assert.deepEqual(manifest.spec.containers.map((container) => container.name), ['dev', 'svc-postgres', 'svc-redis', 'svc-minio'])
  assert.equal(manifest.spec.initContainers.length, 1)
  assert.deepEqual(manifest.spec.hostAliases, [{ ip: '127.0.0.1', hostnames: ['workspace', 'postgres', 'redis', 'minio'] }])
  assert.deepEqual(manifest.spec.volumes.map((volume) => volume.name), ['workspace', 'data', 'svc-vol-0', 'svc-vol-1', 'svc-vol-2', 'solera-runner'])
})

test("un dossier de l'hôte hors du projet, absent, ou dans une copie de session, devient un volume vide ; un volume nommé se partage", () => {
  const compose = selectServices(
    parseCompose(
      [
        {
          path: '/w/p/c.yml',
          content:
            'services:\n  dev:\n    image: node:22\n  a:\n    image: x\n    user: postgres\n    volumes: [/var/run/docker.sock:/var/run/docker.sock, shared:/s, ./missing:/m]\n    tmpfs: /tmp\n  b:\n    image: y\n    volumes: [shared:/t, ./here:/h]\n',
        },
      ],
      {},
      '/w/p',
    ),
    'dev',
    null,
  )
  const plan = { devImage: 'node:22', workspace: { root: '/w', project: '/w/p' }, exists: (path: string) => path !== '/w/p/missing', devPorts: [] }
  const shared = podServicesOf(compose, { ...plan, mode: 'shared' })
  const [a, b] = shared.containers as { volumeMounts: { name: string; subPath?: string; mountPath: string }[] }[]
  assert.deepEqual(a!.volumeMounts.map((mount) => [mount.name, mount.mountPath]), [
    ['svc-vol-0', '/var/run/docker.sock'],
    ['svc-vol-1', '/s'],
    ['svc-vol-2', '/m'],
    ['svc-vol-3', '/tmp'],
  ])
  assert.deepEqual(b!.volumeMounts, [
    { name: 'svc-vol-1', mountPath: '/t', subPath: 'data' },
    { name: 'workspace', mountPath: '/h', subPath: 'p/here' },
  ])
  assert.deepEqual(shared.volumes.at(-1), { name: 'svc-vol-3', emptyDir: { medium: 'Memory' } })
  assert.ok(shared.notes.some((note) => note.includes('/var/run/docker.sock') && note.includes('outside the project')))
  assert.ok(shared.notes.some((note) => note.includes('/w/p/missing') && note.includes('does not exist')))
  assert.ok(shared.notes.some((note) => note.includes('asks for the user postgres')))
  // Une copie de session ne monte rien du projet, comme la copie docker-compose de l'ADR 0001.
  const copy = podServicesOf(compose, { ...plan, mode: 'copy' })
  const copied = copy.containers as { volumeMounts: { name: string }[] }[]
  assert.ok(copied.flatMap((container) => container.volumeMounts).every((mount) => mount.name.startsWith('svc-vol-')))
})

test('les volumes nommés des services partagés vivent dans solera-data, ceux d\'une copie restent jetables (#386)', () => {
  const compose = selectServices(
    parseCompose(
      [
        {
          path: '/w/p/c.yml',
          content:
            'services:\n  dev:\n    image: node:22\n  db:\n    image: postgres:16-alpine\n    volumes: [pgdata:/var/lib/postgresql/data, /anon]\n  backup:\n    image: alpine\n    volumes: [pgdata:/backup:ro]\n',
        },
      ],
      {},
      '/w/p',
    ),
    'dev',
    null,
  )
  const plan = { devImage: 'node:22', workspace: { root: '/w', project: '/w/p' }, exists: () => true, devPorts: [], persist: { subPath: 'service-data/p1' } }
  const shared = podServicesOf(compose, { ...plan, mode: 'shared' })
  const [db, backup] = shared.containers as { volumeMounts: unknown[] }[]
  // Le dossier final du volume, partagé entre les services qui le citent ; un volume anonyme reste jetable.
  assert.deepEqual(db!.volumeMounts, [
    { name: 'data', mountPath: '/var/lib/postgresql/data', subPath: 'service-data/p1/pgdata' },
    { name: 'svc-vol-0', mountPath: '/anon', subPath: 'data' },
  ])
  assert.deepEqual(backup!.volumeMounts, [{ name: 'data', mountPath: '/backup', subPath: 'service-data/p1/pgdata', readOnly: true }])
  assert.deepEqual(shared.persisted, ['service-data/p1/pgdata'])
  assert.deepEqual(shared.volumes, [{ name: 'svc-vol-0', emptyDir: {} }])

  // Le pod monte le volume de données même sans autre montage : ses services en ont besoin.
  const manifest = podManifest({
    name: 'solera-env-x',
    namespace: 'solera-envs',
    projectId: 'p1',
    instance: 'abcd1234',
    devcontainer: { image: 'node:22', prebuilt: false, user: null, containerEnv: {}, remoteEnv: {}, forwardPorts: [] },
    workspace: { claim: 'solera-workspace', mounts: [] },
    data: { claim: 'solera-data', mounts: [] },
    memory: { request: '512Mi', limit: '4Gi' },
    services: shared,
    runner: { secret: 'solera-env-x', nodeDir: '/opt/solera/agents/node/v22.24.0', entry: '/opt/solera/agents/runner-host/x/main.js' },
  }) as { spec: { volumes: { name: string; persistentVolumeClaim?: { claimName: string } }[] } }
  assert.deepEqual(manifest.spec.volumes.find((volume) => volume.name === 'data'), { name: 'data', persistentVolumeClaim: { claimName: 'solera-data' } })

  // Une copie de session (#380) ignore `persist` : rien de partagé, rien de gardé.
  const copy = podServicesOf(compose, { ...plan, mode: 'copy' })
  assert.deepEqual(copy.persisted, [])
  assert.ok((copy.containers as { volumeMounts: { name: string }[] }[]).flatMap((container) => container.volumeMounts).every((mount) => mount.name.startsWith('svc-vol-')))
})

test('un nom de volume qui ne fait pas un dossier sûr reste jetable, et se dit', () => {
  const compose = selectServices(
    parseCompose([{ path: '/w/p/c.yml', content: 'services:\n  dev:\n    image: node:22\n  db:\n    image: x\n    volumes: [{ type: volume, source: "..", target: /d }]\n' }], {}, '/w/p'),
    'dev',
    null,
  )
  const services = podServicesOf(compose, {
    mode: 'shared', devImage: 'node:22', workspace: { root: '/w', project: '/w/p' }, exists: () => true, devPorts: [], persist: { subPath: 'service-data/p1' },
  })
  assert.deepEqual(services.persisted, [])
  assert.deepEqual((services.containers[0] as { volumeMounts: unknown[] }).volumeMounts, [{ name: 'svc-vol-0', mountPath: '/d', subPath: 'data' }])
  assert.ok(services.notes.some((note) => note.includes('"..') && note.includes('starts empty')))
})

test("les ports des services ne se publient pas d'eux-mêmes ; forwardPorts peut nommer un service", () => {
  const { configPath, configuration } = syncwaveProject()
  const compose = devcontainerComposeOf(configuration, configPath)
  const ports = podPortsConfig(portsConfigOf(configuration), compose)
  assert.deepEqual(ports.forward, [
    { host: 'localhost', port: 3000 },
    { host: 'localhost', port: 9001 },
  ])
  const procNet = [5432, 6379, 9000, 9001, 3000, 4000]
    .map((port, i) => `${i}: 00000000:${port.toString(16).toUpperCase().padStart(4, '0')} 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1`)
    .join('\n')
  assert.deepEqual(previewPorts(ports, `header\n${procNet}`).published, [3000, 4000, 9001])
})

test("l'état d'un pod à services suit son dev container ; un service en échec se dit sans bloquer", () => {
  const pod: PodObject = {
    metadata: { name: 'solera-env-x' },
    spec: { containers: [{ name: 'dev' }, { name: 'svc-postgres' }] },
    status: {
      phase: 'Running',
      containerStatuses: [
        { name: 'svc-postgres', ready: false, state: { waiting: { reason: 'CrashLoopBackOff' } } },
        { name: 'dev', ready: true, state: {} },
      ],
    },
  }
  assert.equal(podReady(pod), true)
  assert.deepEqual(servicesOfPod(pod), ['postgres'])
  // L'annotation du pod rend le nom compose, que le nom du conteneur assainit.
  assert.deepEqual(servicesOfPod({ ...pod, metadata: { name: 'x', annotations: { 'solera.dev/services': '{"svc-postgres":{"service":"Post_gres","oneShot":false}}' } } }), ['Post_gres'])
  assert.equal(stuckService(pod), null)
  assert.equal(servicesTrouble(pod), 'the docker-compose service postgres: CrashLoopBackOff')
  const pulling: PodObject = {
    ...pod,
    status: { phase: 'Pending', containerStatuses: [{ name: 'svc-postgres', state: { waiting: { reason: 'ImagePullBackOff', message: 'nope' } } }] },
  }
  assert.equal(stuckService(pulling), 'the docker-compose service postgres: ImagePullBackOff: nope')
  const preparing: PodObject = { ...pod, status: { phase: 'Pending', initContainerStatuses: [{ name: 'prepare-volumes', state: { waiting: { reason: 'CrashLoopBackOff' } } }] } }
  assert.match(stuckService(preparing) ?? '', /preparation of the docker-compose volumes/)
})

test("environment passe au-dessus d'env_file même quand un fichier suivant n'ajoute qu'un env_file", () => {
  const dir = mkdtempSync(join(tmpdir(), 'compose-env-'))
  writeFileSync(join(dir, 'base.env'), 'A=from-base-file\nB=from-base-file\n')
  writeFileSync(join(dir, 'extra.env'), 'A=from-extra-file\nC=from-extra-file\n')
  const db = parseCompose(
    [
      { path: join(dir, 'c.yml'), content: 'services:\n  db:\n    image: x\n    env_file: base.env\n    environment: { A: from-environment }\n' },
      { path: join(dir, 'o.yml'), content: 'services:\n  db:\n    env_file: [extra.env]\n' },
    ],
    {},
    dir,
  ).get('db')!
  assert.deepEqual(db.environment, { A: 'from-environment', B: 'from-base-file', C: 'from-extra-file' })
})

test("un dockerComposeFile qui ne nomme aucun fichier est refusé en disant quoi faire", () => {
  for (const dockerComposeFile of [[], 42]) {
    assert.throws(
      () => devcontainerComposeOf({ dockerComposeFile, service: 'dev' }, '/p/.devcontainer/devcontainer.json'),
      (err: unknown) => err instanceof ContainerRefusal && /names no file/.test(err.message),
    )
  }
})

test("un service ponctuel se dit au journal et n'est pas en panne quand il sort sans erreur ; un port disputé se dit", () => {
  const compose = selectServices(
    parseCompose(
      [{ path: '/p/c.yml', content: 'services:\n  dev:\n    image: node:22\n  init:\n    image: minio/mc\n    restart: "no"\n  a:\n    image: nginx\n    expose: [80, 3000]\n  b:\n    image: httpd\n    ports: ["8080:80"]\n' }],
      {},
      '/p',
    ),
    'dev',
    null,
  )
  const services = podServicesOf(compose, { mode: 'shared', devImage: 'node:22', workspace: { root: '/', project: '/p' }, exists: () => true, devPorts: [3000] })
  assert.equal(compose.services[0]!.oneShot, true)
  assert.ok(services.notes.some((note) => note.includes('"init" runs once')))
  assert.ok(services.notes.some((note) => note.includes('"a" and "b" all use port 80')))
  assert.ok(services.notes.some((note) => note.includes('the dev container and "a" all use port 3000')))
  assert.deepEqual(services.byContainer['svc-init'], { service: 'init', oneShot: true })
  const annotations = { 'solera.dev/services': JSON.stringify(services.byContainer) }
  const pod = (exitCode: number, name = 'svc-init'): PodObject => ({
    metadata: { name: 'x', annotations },
    status: {
      phase: 'Running',
      containerStatuses: [
        { name: 'dev', ready: true, state: {} },
        { name, state: { waiting: { reason: 'CrashLoopBackOff' } }, lastState: { terminated: { exitCode } } },
      ],
    },
  })
  assert.equal(servicesTrouble(pod(0)), null)
  assert.equal(servicesTrouble(pod(1)), 'the docker-compose service init: CrashLoopBackOff')
  assert.equal(servicesTrouble(pod(0, 'svc-a')), 'the docker-compose service a: CrashLoopBackOff')
  // Dans un pod qui ne redémarre rien (pod confiné, #380), un service sorti l'est pour de bon.
  const ended = (name: string, exitCode: number): PodObject => ({
    metadata: { name: 'x', annotations },
    status: { phase: 'Running', containerStatuses: [{ name: 'dev', ready: true, state: {} }, { name, state: { terminated: { exitCode, reason: exitCode ? 'Error' : 'Completed' } } }] },
  })
  assert.equal(servicesTrouble(ended('svc-init', 0)), null)
  assert.equal(servicesTrouble(ended('svc-init', 2)), 'the docker-compose service init: exited with code 2 (Error)')
  assert.equal(servicesTrouble(ended('svc-a', 0)), 'the docker-compose service a: exited with code 0 (Completed)')
})

test('le dev container reçoit le budget du pod moins les limites des services (#310)', () => {
  const compose = selectServices(
    parseCompose([{ path: '/p/c.yml', content: 'services:\n  dev:\n    image: node:22\n  db:\n    image: postgres:16\n    mem_limit: 512m\n  cache:\n    image: redis:7\n' }], {}, '/p'),
    'dev',
    null,
  )
  const services = podServicesOf(compose, { mode: 'shared', devImage: 'node:22', workspace: { root: '/', project: '/p' }, exists: () => true, devPorts: [] })
  assert.deepEqual(services.memoryLimits, [512 * 1024 ** 2, 1024 ** 3])
  assert.deepEqual(devMemoryOf(4 * 1024 ** 3, services.memoryLimits, 512 * 1024 ** 2), { request: '512Mi', limit: '2560Mi' })
  assert.throws(() => devMemoryOf(1.75 * 1024 ** 3, services.memoryLimits, 512 * 1024 ** 2), /services take 1536 MiB/)
})
