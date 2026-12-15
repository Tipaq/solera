import type { PodRunners } from '../src/environments/kubernetes/pods.js'
import type { HostProcessRelay, HostProcessSpec } from '../src/runner-hosts/registry.js'

/** Un processus demandé à l'hôte d'un pod : sa clé, sa commande, ce qu'il a reçu sur son entrée. */
export interface SpawnedProcess {
  key: string
  spec: HostProcessSpec
  stdin: string
}

/**
 * Les hôtes de runner des pods, joués d'avance (#652) : chaque processus demandé est noté
 * et, son entrée fermée, rend la sortie et le code que `answer` donne. Le bundle est déjà
 * là : sous tsx, le vrai refuse.
 */
export function fakePodRunners(answer: (spec: HostProcessSpec, stdin: string) => { stdout?: string; code: number } = () => ({ code: 0 })) {
  const spawned: SpawnedProcess[] = []
  const provisioned: { key: string; token: string | undefined }[] = []
  const retired: string[] = []
  const processRelay = (key: string): HostProcessRelay => ({
    spawn: async (spec, sink) => {
      const call: SpawnedProcess = { key, spec, stdin: '' }
      spawned.push(call)
      let done = false
      const finish = (exit: Parameters<typeof sink.exit>[0]) => {
        if (done) return
        done = true
        sink.exit(exit)
      }
      return {
        write: (data) => {
          call.stdin += data.toString('utf8')
        },
        end: () =>
          setImmediate(() => {
            const result = answer(spec, call.stdin)
            if (result.stdout) sink.output('stdout', Buffer.from(result.stdout), () => undefined)
            finish({ code: result.code, signal: null })
          }),
        resize: () => undefined,
        kill: (signal) => finish({ code: null, signal }),
      }
    },
  })
  const hosts: PodRunners['hosts'] = {
    provision: (key, token) => {
      provisioned.push({ key, token })
      return { url: 'ws://solera.solera.svc:7518/api/v1/runners/connect', token: token ?? 'srh_test', spoolDir: '/unused', orphanMs: 1, processGraceMs: 1 }
    },
    retire: (key) => void retired.push(key),
    processRelay,
  }
  const bundle: PodRunners['bundle'] = {
    ensureBundle: async () => '/opt/solera/agents/runner-host/test/main.js',
    ensureNode: async (target) => `/opt/solera/agents/node/v22.24.0-linux-${target.arch}${target.musl ? '-musl' : ''}/bin/node`,
  }
  return { hosts, bundle, spawned, provisioned, retired, processRelay }
}

/** Le début de la sortie d'un conteneur de pod, cible comprise. */
export const POD_LOG = 'Container started\nsolera-target x86_64\n'
