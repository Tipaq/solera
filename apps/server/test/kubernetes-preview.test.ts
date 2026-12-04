import assert from 'node:assert/strict'
import test from 'node:test'
import type { KubeApi } from '../src/environments/kubernetes/api.js'
import { KubeError } from '../src/environments/kubernetes/api.js'
import {
  PodPreviews,
  previewHostnameOf,
  previewPorts,
  previewServiceManifest,
  previewStatusOf,
  type ServiceObject,
} from '../src/environments/kubernetes/preview.js'
import { portsConfigOf } from '../src/environments/devcontainer/ports.js'

/** Une ligne de `/proc/net/tcp` : l'adresse locale en hexadécimal, et l'état. */
function procLine(local: string, state = '0A'): string {
  return `   0: ${local} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000  1000        0 1 1 0 100 0 0 10 0`
}

const ALL_5173 = procLine('00000000:1435') // 0.0.0.0:5173
const LOCAL_8080 = procLine('0100007F:1F90') // 127.0.0.1:8080
const ALL6_9229 = procLine('00000000000000000000000000000000:240D') // [::]:9229
const POD_IP_4000 = procLine('0A2A000A:0FA0') // 10.0.42.10:4000

test("l'aperçu publie forwardPorts et les ports ouverts sur toutes les adresses, et met à part la boucle locale", () => {
  const config = portsConfigOf({ forwardPorts: [3000, 'db:5432'], portsAttributes: { '9229': { onAutoForward: 'ignore' } } })
  const { published, loopbackOnly, detected } = previewPorts(config, [ALL_5173, LOCAL_8080, ALL6_9229, POD_IP_4000, procLine('00000000:0050', '01')].join('\n'))
  // 3000 est déclaré : publié avant même d'écouter. Le service `db` n'est pas dans le pod.
  assert.deepEqual(published, [3000, 4000, 5173])
  assert.deepEqual(loopbackOnly, [8080])
  assert.deepEqual([...detected].sort(), [4000, 5173])
})

test("le Service d'aperçu est ce que l'admission de solera-envs permet, et appartient au pod", () => {
  const manifest = previewServiceManifest({
    name: 'solera-env-0123456789ab',
    namespace: 'solera-envs',
    instance: 'abcd1234',
    projectId: 'p1',
    hostname: 'shop-dev',
    tag: 'tag:solera-dev',
    owner: { name: 'solera-env-0123456789ab', uid: 'uid-1' },
    ports: [3000, 5173],
  }) as {
    metadata: { annotations: Record<string, string>; labels: Record<string, string>; ownerReferences: { kind: string; uid: string }[] }
    spec: Record<string, unknown> & { ports: { port: number; targetPort: number; protocol: string; name: string }[]; selector: Record<string, string> }
  }
  assert.equal(manifest.spec.type, 'LoadBalancer')
  assert.equal(manifest.spec.loadBalancerClass, 'tailscale')
  assert.equal(manifest.spec.allocateLoadBalancerNodePorts, false)
  assert.equal(manifest.spec.externalIPs, undefined)
  assert.deepEqual(manifest.metadata.annotations, { 'tailscale.com/hostname': 'shop-dev', 'tailscale.com/tags': 'tag:solera-dev' })
  assert.ok(Object.keys(manifest.metadata.labels).every((key) => !key.startsWith('tailscale.com/')))
  assert.deepEqual(manifest.metadata.ownerReferences.map((owner) => [owner.kind, owner.uid]), [['Pod', 'uid-1']])
  assert.deepEqual(manifest.spec.selector, { 'solera.dev/instance': 'abcd1234', 'solera.dev/project': 'p1' })
  assert.deepEqual(
    manifest.spec.ports.map((port) => [port.name, port.port, port.targetPort, port.protocol]),
    [['tcp-3000', 3000, 3000, 'TCP'], ['tcp-5173', 5173, 5173, 'TCP']],
  )
})

test('le nom de machine est une étiquette DNS tirée du dossier du projet', () => {
  assert.equal(previewHostnameOf('/home/node/workspace/Mon_Projet.v2'), 'mon-projet-v2-dev')
  assert.equal(previewHostnameOf('/home/node/workspace/___'), 'project-dev')
  assert.ok(previewHostnameOf(`/w/${'a'.repeat(80)}`).length <= 63)
})

test("l'adresse vient de l'opérateur, et son refus se dit tant qu'il n'y en a pas", () => {
  assert.deepEqual(previewStatusOf({ metadata: { name: 's' }, status: { loadBalancer: { ingress: [{ ip: '100.64.0.9' }, { hostname: 'shop-dev.tail0.ts.net' }] } } }), {
    host: 'shop-dev.tail0.ts.net',
    failure: null,
  })
  assert.deepEqual(
    previewStatusOf({ metadata: { name: 's' }, status: { conditions: [{ type: 'TailscaleProxyReady', status: 'False', message: 'tag:solera-dev is not owned' }] } }),
    { host: null, failure: 'tag:solera-dev is not owned' },
  )
  assert.deepEqual(previewStatusOf(null), { host: null, failure: null })
})

/** Une API qui garde un seul Service, comme le ferait le cluster. */
function serviceApi() {
  const calls: string[] = []
  let service: (ServiceObject & { spec?: { ports: { port: number }[] } }) | null = null
  const api = {
    async request(method: string, path: string, body?: unknown, options: { missingOk?: boolean; contentType?: string } = {}) {
      calls.push(`${method} ${path.split('/').pop()}${options.contentType ? ` ${options.contentType}` : ''}`)
      if (method === 'POST') {
        service = { ...(body as typeof service & object), status: { loadBalancer: { ingress: [{ hostname: 'shop-dev.tail0.ts.net' }] } } }
        return service
      }
      if (!service) {
        if (options.missingOk) return null
        throw new KubeError(404, 'NotFound', 'not found')
      }
      if (method === 'DELETE') service = null
      else if (method === 'PATCH') service.spec = (body as { spec: { ports: { port: number }[] } }).spec
      return service
    },
  } as unknown as KubeApi
  return { api, calls, current: () => service }
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5))
  assert.ok(check())
}

test("un port ouvert crée le Service, un autre s'y ajoute, et le dernier fermé le supprime", async () => {
  const { api, calls, current } = serviceApi()
  const previews = new PodPreviews(api, 'solera-envs', 'abcd1234', 'tag:solera-dev', 5)
  let sockets = ALL_5173
  previews.watch({
    projectId: 'p1',
    workspacePath: '/home/node/workspace/shop',
    pod: { name: 'solera-env-0123456789ab', uid: 'uid-1' },
    ports: portsConfigOf({}),
    readSockets: async () => sockets,
  })
  try {
    await until(() => previews.list('p1')[0]?.url === 'http://shop-dev.tail0.ts.net:5173/')
    assert.deepEqual(calls.slice(0, 2), ['PATCH solera-env-0123456789ab application/merge-patch+json', 'POST services'])
    assert.equal(previews.list('p1')[0]?.source, 'detected')

    sockets = [ALL_5173, ALL6_9229, LOCAL_8080].join('\n')
    await until(() => previews.list('p1').length === 3)
    assert.deepEqual((current() as { spec: { ports: { port: number }[] } }).spec.ports.map((port) => port.port), [5173, 9229])
    assert.deepEqual(
      previews.list('p1').map((port) => [port.containerPort, port.error?.code ?? null, port.url ?? null]),
      [
        [5173, null, 'http://shop-dev.tail0.ts.net:5173/'],
        [8080, 'loopback_only', null],
        [9229, null, 'http://shop-dev.tail0.ts.net:9229/'],
      ],
    )

    sockets = ''
    await until(() => current() === null)
    assert.deepEqual(previews.list('p1'), [])
  } finally {
    previews.unwatch('p1')
  }
  assert.deepEqual(previews.list('p1'), [])
})
