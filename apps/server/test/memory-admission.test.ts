import assert from 'node:assert/strict'
import test from 'node:test'
import { podSettingsOf } from '../src/environments/kubernetes/pods.js'
import { bytesOfQuantity, devMemoryOf, memoryQuantity } from '../src/environments/kubernetes/spec.js'
import { ContainerRefusal } from '../src/environments/devcontainer/refusal.js'
import { HttpError } from '../src/http/errors.js'
import { budgetOf, cgroupMemoryOf, darwinAvailable, readMemoryBudget } from '../src/platform/memory.js'
import { admit, hasRoom, memoryRefusal, SESSION_BYTES } from '../src/sessions/admission.js'

const MiB = 1024 ** 2
const GiB = 1024 ** 3

test("un cgroup v2 donne sa limite et sa mémoire de travail, cache de fichiers inactif retiré", () => {
  const stat = 'anon 900000000\nfile 600000000\nactive_file 100000000\ninactive_file 500000000\n'
  assert.deepEqual(cgroupMemoryOf(`${2 * GiB}\n`, '1500000000\n', stat), { limit: 2 * GiB, workingSet: 1_000_000_000 })
  // Sans limite : `max` en v2, la valeur géante en v1.
  assert.equal(cgroupMemoryOf('max\n', '1000\n', '')!.limit, null)
  assert.equal(cgroupMemoryOf('9223372036854771712\n', '1000\n', 'total_inactive_file 10\n')!.limit, null)
  assert.equal(cgroupMemoryOf('9223372036854771712\n', '1000\n', 'total_inactive_file 10\n')!.workingSet, 990)
  // Des fichiers illisibles ne disent rien.
  assert.equal(cgroupMemoryOf('', '', ''), null)
})

test('le budget est le plus serré de la machine et des cgroups qui posent une limite', () => {
  const machine = { total: 16 * GiB, available: 10 * GiB }
  assert.deepEqual(budgetOf(machine, []), { total: 16 * GiB, available: 10 * GiB, limited: false })
  // Le pod de Solera : 3 Gio de limite, 2,5 Gio de travail. Le nœud a de la place, pas lui.
  assert.deepEqual(budgetOf(machine, [{ limit: 3 * GiB, workingSet: 2.5 * GiB }, null, { limit: null, workingSet: 8 * GiB }]), {
    total: 3 * GiB,
    available: 0.5 * GiB,
    limited: true,
  })
  // Une limite plus large que la machine ne la remplace pas, et la machine pleine l'emporte.
  assert.deepEqual(budgetOf({ total: 16 * GiB, available: 1 * GiB }, [{ limit: 32 * GiB, workingSet: 1 * GiB }]), {
    total: 16 * GiB,
    available: 1 * GiB,
    limited: false,
  })
  // Une limite dépassée (cache non rendu) ne donne pas une place négative.
  assert.equal(budgetOf(machine, [{ limit: 1 * GiB, workingSet: 2 * GiB }]).available, 0)
})

test("macOS compte ce qu'il rend sans swapper, pas seulement les pages libres", () => {
  const vmStat = [
    'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
    'Pages free:                               10000.',
    'Pages active:                            500000.',
    'Pages inactive:                           20000.',
    'Pages speculative:                         3000.',
    'Pages purgeable:                           1000.',
  ].join('\n')
  assert.equal(darwinAvailable(vmStat), 34000 * 16384)
  assert.equal(darwinAvailable('rien'), null)
})

test('la mémoire du serveur se lit sur cette machine', async () => {
  const budget = await readMemoryBudget()
  assert.ok(budget.total > 0)
  assert.ok(budget.available >= 0 && budget.available <= budget.total)
})

test("une session est admise tant qu'il reste de quoi la loger, et le refus dit ce qu'il reste", () => {
  assert.equal(hasRoom({ available: SESSION_BYTES, podLimit: null }), true)
  assert.equal(hasRoom({ available: SESSION_BYTES - 1, podLimit: null }), false)

  const server = memoryRefusal({ available: 300 * MiB, podLimit: null })
  assert.ok(server instanceof HttpError)
  assert.equal(server.statusCode, 503)
  assert.equal(server.code, 'session_memory_full')
  assert.deepEqual(server.params, { available: 300, needed: 512 })

  const pod = memoryRefusal({ available: 200.5 * MiB, podLimit: 4 * GiB })
  assert.equal(pod.code, 'session_memory_full_pod')
  assert.deepEqual(pod.params, { available: 200, needed: 512, limit: 4096 })
  // Le pod partagé des sessions hors projet n'a ni projet ni limite à régler (#731).
  const shared = memoryRefusal({ available: 200.5 * MiB, podLimit: 4 * GiB, sharedPod: true })
  assert.equal(shared.code, 'session_memory_full_shared_pod')
  assert.deepEqual(shared.params, { available: 200, needed: 512, limit: 4096 })
})

test('les quantités de mémoire Kubernetes se lisent en octets et s’écrivent en Mio', () => {
  assert.equal(bytesOfQuantity('512Mi'), 512 * MiB)
  assert.equal(bytesOfQuantity('4Gi'), 4 * GiB)
  assert.equal(bytesOfQuantity('1.5Gi'), 1.5 * GiB)
  assert.equal(bytesOfQuantity('1G'), 1e9)
  assert.equal(bytesOfQuantity('1073741824'), GiB)
  assert.equal(bytesOfQuantity('4 gigas'), null)
  assert.equal(memoryQuantity(4 * GiB), '4096Mi')
})

test('le dev container reçoit ce que les services du pod lui laissent, et jamais moins que le plancher', () => {
  assert.deepEqual(devMemoryOf(4 * GiB, [], 512 * MiB), { request: '512Mi', limit: '4096Mi' })
  // Deux services à 1 Gio dans un pod de 4 Gio.
  assert.deepEqual(devMemoryOf(4 * GiB, [GiB, GiB], 512 * MiB), { request: '512Mi', limit: '2048Mi' })
  // La réservation ne dépasse pas la limite.
  assert.deepEqual(devMemoryOf(768 * MiB, [], GiB), { request: '768Mi', limit: '768Mi' })
  assert.throws(
    () => devMemoryOf(2 * GiB, [GiB, 0.75 * GiB], 512 * MiB),
    (err: unknown) => err instanceof ContainerRefusal && /256 MiB to the dev container/.test(err.message),
  )
})

test('la mémoire des pods vient du chart, avec ses défauts, et la limite reste sous le plafond', () => {
  const cluster = { KUBERNETES_SERVICE_HOST: '10.43.0.1' }
  assert.deepEqual(podSettingsOf(cluster, { port: 7517 })!.memory, { request: 512 * MiB, limit: 4 * GiB, max: 8 * GiB })
  assert.deepEqual(
    podSettingsOf({ ...cluster, SOLERA_ENVS_MEMORY_REQUEST: '256Mi', SOLERA_ENVS_MEMORY_LIMIT: '12Gi', SOLERA_ENVS_MEMORY_MAX: '6Gi' }, { port: 7517 })!.memory,
    { request: 256 * MiB, limit: 6 * GiB, max: 6 * GiB },
  )
  // Une valeur illisible prend son défaut plutôt que d'éteindre le fournisseur.
  assert.equal(podSettingsOf({ ...cluster, SOLERA_ENVS_MEMORY_LIMIT: 'beaucoup' }, { port: 7517 })!.memory.limit, 4 * GiB)
})

/** Un endroit simulé : les arrêts ne rendent leur mémoire qu'après un délai, comme un vrai processus. */
function place(available: number, idle: string[], lag = 20) {
  const stopped: string[] = []
  let current = available
  return {
    stopped,
    measure: async () => ({ available: current, podLimit: null }),
    idle: () => idle.filter((id) => !stopped.includes(id)),
    stop: async (id: string) => {
      stopped.push(id)
      setTimeout(() => (current += SESSION_BYTES), lag)
    },
    settleMs: 50,
  }
}

test("assez de place : aucune session au repos n'est arrêtée", async () => {
  const p = place(SESSION_BYTES, ['a', 'b'])
  await admit(p)
  assert.deepEqual(p.stopped, [])
})

test("il manque une session : seule la plus ancienne au repos s'arrête, même si sa mémoire revient plus tard", async () => {
  const p = place(100 * MiB, ['vieille', 'récente', 'autre'])
  await admit(p)
  assert.deepEqual(p.stopped, ['vieille'])
})

test("toutes arrêtées sans assez de place : on remesure après le délai, puis on refuse avec ce qu'il reste", async () => {
  const short = place(-2 * SESSION_BYTES, ['a'])
  await assert.rejects(admit(short), (err: unknown) => err instanceof HttpError && err.code === 'session_memory_full')
  assert.deepEqual(short.stopped, ['a'])
  // Rien à arrêter : refus tout de suite.
  await assert.rejects(admit(place(0, [])), (err: unknown) => err instanceof HttpError && err.statusCode === 503)
})

test('une mesure impossible laisse passer la session', async () => {
  await admit({ measure: async () => null, idle: () => ['a'], stop: async () => assert.fail('rien ne doit être arrêté') })
})
