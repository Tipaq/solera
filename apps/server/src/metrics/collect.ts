import { monitorEventLoopDelay } from 'node:perf_hooks'
import type { ConversationStatus, ExecutionEnvironment } from '@solera/protocol'
import type { MemoryBudget } from '../platform/memory.js'
import type { RunnerHostSnapshot } from '../runner-hosts/registry.js'
import { collected, type MetricRegistry, type Sample } from './prometheus.js'
import { registry as serverRegistry } from './registry.js'

/** Ce que les jauges lisent au moment du scrape, branché par `main.ts`. */
export interface MetricSources {
  runners(): {
    runners: { status: ConversationStatus; environment: ExecutionEnvironment; pod: string | null }[]
    hosts: RunnerHostSnapshot[]
  }
  pendingFragments(): number
  /** Lignes de log des hôtes de runner perdues en route depuis le démarrage (#668). */
  hostLogLinesDropped(): number
  /** La mémoire de la machine ou du conteneur du serveur. */
  serverMemory(): Promise<MemoryBudget>
  /** Celle du pod d'un projet, dans le cluster ; absent hors cluster. */
  podMemory?(pod: string): Promise<PodUsage>
  ready(): boolean
}

/**
 * Plusieurs jauges d'un même scrape lisent la même mesure : les trois de la mémoire, les
 * cinq de la boucle d'événements. Elle sert ce temps-là, puis se refait.
 */
const SCRAPE_SHARE_MS = 1_000

/** `read`, appelé au plus une fois par scrape : les appels suivants rendent sa valeur. */
function perScrape<T>(read: () => T): () => T {
  let last: { at: number; value: T } | null = null
  return () => {
    if (!last || Date.now() - last.at > SCRAPE_SHARE_MS) last = { at: Date.now(), value: read() }
    return last.value
  }
}

/**
 * Une mesure de pod passe par un `exec` dans le pod : bornée, pour qu'un pod qui ne
 * répond plus ne retienne pas le scrape au-delà du délai de Prometheus (10 s par défaut).
 */
const POD_MEMORY_TIMEOUT_MS = 3_000

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      () => {
        clearTimeout(timer)
        resolve(null)
      },
    )
  })
}

/**
 * Les jauges lues à la demande (#419) : le process et sa boucle d'événements, les
 * runners, les hôtes de runner, le tampon du journal, la mémoire de chaque environnement
 * où tournent des sessions. À appeler une fois par process : le registre est celui du
 * module, et une métrique ne s'y déclare qu'une fois.
 */
export function registerServerMetrics(sources: MetricSources, registry: MetricRegistry = serverRegistry): void {
  registerProcessMetrics(registry)

  collected(registry, {
    name: 'solera_ready',
    help: 'Vaut 1 quand le serveur accepte du trafic (la readiness), 0 pendant un arrêt ou base fermée.',
    collect: () => [{ value: sources.ready() ? 1 : 0 }],
  })
  collected(registry, {
    name: 'solera_event_log_pending_fragments',
    help: 'Fragments de flux retenus en tampon, pas encore écrits au journal.',
    collect: () => [{ value: sources.pendingFragments() }],
  })

  collected(registry, {
    name: 'solera_runners',
    help: 'Runners vivants (un CLI qui tourne pour une session), par statut et environnement.',
    collect: () => {
      const counts = new Map<string, Sample>()
      for (const runner of sources.runners().runners) {
        const labels = { status: runner.status, toolchain: runner.environment.toolchain, profile: runner.environment.profile }
        const key = JSON.stringify(labels)
        const sample = counts.get(key) ?? { labels, value: 0 }
        sample.value += 1
        counts.set(key, sample)
      }
      return [...counts.values()]
    },
  })

  const hostGauge = (name: string, help: string, value: (host: RunnerHostSnapshot) => number) =>
    collected(registry, {
      name,
      help,
      collect: () => sources.runners().hosts.map((host) => ({ labels: { host: host.key }, value: value(host) })),
    })
  hostGauge('solera_runner_host_connected', "Vaut 1 quand l'hôte de runner est connecté au serveur.", (host) => (host.connected ? 1 : 0))
  hostGauge('solera_runner_host_conversations', "Conversations confiées à l'hôte de runner.", (host) => host.conversations)
  hostGauge(
    'solera_runner_host_inbox_events',
    "Événements reçus de l'hôte de runner et pas encore écrits au journal : le retard de son journal.",
    (host) => host.inbox,
  )

  collected(registry, {
    name: 'solera_runner_host_log_lines_dropped_total',
    help: "Lignes de log des hôtes de runner perdues avant d'atteindre le journal du serveur : tampon plein ou débit dépassé.",
    type: 'counter',
    collect: () => [{ value: sources.hostLogLinesDropped() }],
  })

  // Chaque mesure de pod coûte un `exec` : une par scrape, et jamais deux en même temps
  // sur le même pod. Le délai du scrape n'annule pas l'exec (qui a le sien, 10 s) : sur
  // un pod figé, le scrape suivant reprend la mesure en vol au lieu d'en lancer une autre.
  const inFlight = new Map<string, Promise<PodUsage>>()
  const podMemory = sources.podMemory
  const measurePod = podMemory
    ? (pod: string): Promise<PodUsage> => {
        let pending = inFlight.get(pod)
        if (!pending) {
          pending = podMemory(pod).finally(() => inFlight.delete(pod))
          inFlight.set(pod, pending)
        }
        return pending
      }
    : null
  const memory = perScrape(() => measureMemory(sources, measurePod))
  const memoryGauge = (name: string, help: string, value: (place: EnvironmentMemory) => number | null) =>
    collected(registry, {
      name,
      help,
      collect: async () =>
        (await memory()).flatMap((place) => {
          const bytes = value(place)
          return bytes === null ? [] : [{ labels: { environment: place.environment, pod: place.pod }, value: bytes }]
        }),
    })
  memoryGauge(
    'solera_memory_total_bytes',
    "Mémoire de l'environnement : la machine ou le conteneur du serveur, ou la limite du pod d'un projet.",
    (place) => place.total,
  )
  memoryGauge('solera_memory_used_bytes', "Mémoire occupée dans l'environnement (de travail, cache rendable retiré).", (place) => place.used)
  memoryGauge(
    'solera_memory_available_bytes',
    "Mémoire encore disponible dans l'environnement, celle que regarde l'admission des sessions.",
    (place) => (place.total === null ? null : Math.max(0, place.total - place.used)),
  )
}

/**
 * Le process Node : mémoire, processeur, et le délai de la boucle d'événements. Les noms
 * sont ceux de prom-client, pour que les tableaux de bord courants s'y retrouvent.
 *
 * Le délai de la boucle se lit sur la fenêtre écoulée depuis le scrape précédent, puis
 * l'histogramme repart de zéro : un blocage passé ne masque pas le présent.
 */
function registerProcessMetrics(registry: MetricRegistry): void {
  const startSeconds = Math.round(Date.now() / 1000 - process.uptime())
  collected(registry, {
    name: 'process_start_time_seconds',
    help: 'Démarrage du process, en secondes depuis l\'époque Unix.',
    collect: () => [{ value: startSeconds }],
  })
  collected(registry, {
    name: 'process_cpu_seconds_total',
    help: 'Temps processeur consommé par le process, utilisateur et système.',
    type: 'counter',
    collect: () => {
      const usage = process.cpuUsage()
      return [{ value: (usage.user + usage.system) / 1e6 }]
    },
  })
  collected(registry, {
    name: 'process_resident_memory_bytes',
    help: 'Mémoire résidente du process (RSS).',
    collect: () => [{ value: process.memoryUsage.rss() }],
  })
  collected(registry, {
    name: 'nodejs_heap_size_used_bytes',
    help: 'Tas V8 occupé.',
    collect: () => [{ value: process.memoryUsage().heapUsed }],
  })
  collected(registry, {
    name: 'nodejs_heap_size_total_bytes',
    help: 'Tas V8 réservé.',
    collect: () => [{ value: process.memoryUsage().heapTotal }],
  })
  collected(registry, {
    name: 'nodejs_external_memory_bytes',
    help: 'Mémoire hors tas tenue par des objets JavaScript (tampons).',
    collect: () => [{ value: process.memoryUsage().external }],
  })

  const loop = monitorEventLoopDelay({ resolution: 10 })
  loop.enable()
  // Les cinq jauges d'un même scrape lisent la même fenêtre, puis l'histogramme repart.
  const read = perScrape(() => {
    const seconds = (ns: number) => (Number.isFinite(ns) ? ns / 1e9 : 0)
    const window = {
      max: seconds(loop.max),
      mean: seconds(loop.mean),
      p50: seconds(loop.percentile(50)),
      p90: seconds(loop.percentile(90)),
      p99: seconds(loop.percentile(99)),
    }
    loop.reset()
    return window
  })
  for (const stat of ['mean', 'p50', 'p90', 'p99', 'max'] as const) {
    collected(registry, {
      name: `nodejs_eventloop_lag_${stat}_seconds`,
      help: `Délai de la boucle d'événements (${stat}) depuis le scrape précédent, résolution de 10 ms comprise.`,
      collect: () => [{ value: read()[stat] }],
    })
  }
}

type PodUsage = { memoryBytes: number | null; memoryLimitBytes: number | null }

/** Un endroit où tournent des sessions : le serveur, ou le pod d'un projet. */
interface EnvironmentMemory {
  environment: 'server' | 'pod'
  pod: string
  used: number
  /** Null pour un pod sans limite. */
  total: number | null
}

async function measureMemory(sources: MetricSources, measurePod: ((pod: string) => Promise<PodUsage>) | null): Promise<EnvironmentMemory[]> {
  const places: EnvironmentMemory[] = []
  const server = await sources.serverMemory().catch(() => null)
  if (server) places.push({ environment: 'server', pod: '', used: Math.max(0, server.total - server.available), total: server.total })
  if (!measurePod) return places
  const pods = [...new Set(sources.runners().runners.flatMap((runner) => (runner.pod ? [runner.pod] : [])))]
  const usages = await Promise.all(pods.map((pod) => withTimeout(measurePod(pod), POD_MEMORY_TIMEOUT_MS)))
  pods.forEach((pod, index) => {
    const usage = usages[index]
    if (usage && usage.memoryBytes !== null) {
      places.push({ environment: 'pod', pod, used: usage.memoryBytes, total: usage.memoryLimitBytes })
    }
  })
  return places
}
