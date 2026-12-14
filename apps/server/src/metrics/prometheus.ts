/**
 * Le format texte de Prometheus, juste ce qu'il faut au serveur (#419) : des jauges lues
 * au moment du scrape et des histogrammes alimentés au fil de l'eau.
 *
 * Pas de prom-client : la bibliothèque est dépréciée, et sa dépendance pair à
 * `@opentelemetry/api` dédouble drizzle-orm dans le lockfile, ce qui casse les types de
 * toutes les requêtes. Le format est stable et tient en quelques lignes.
 */

export type Labels = Record<string, string>

export interface Sample {
  labels?: Labels
  value: number
}

interface Metric {
  name: string
  render(): Promise<string[]>
}

export const CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8'

export class MetricRegistry {
  private readonly metrics = new Map<string, Metric>()

  register(metric: Metric): void {
    if (this.metrics.has(metric.name)) throw new Error(`métrique déjà déclarée : ${metric.name}`)
    this.metrics.set(metric.name, metric)
  }

  /**
   * Toutes les séries, une métrique après l'autre. Une jauge dont la lecture échoue est
   * omise plutôt que de faire échouer le scrape entier : les autres restent utiles.
   */
  async render(): Promise<string> {
    const blocks = await Promise.all([...this.metrics.values()].map((metric) => metric.render().catch(() => [])))
    return blocks.flat().join('\n') + '\n'
  }
}

/** Échappement d'une valeur d'étiquette : antislash, guillemet, saut de ligne. */
function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')
}

function escapeHelp(help: string): string {
  return help.replace(/\\/g, '\\\\').replace(/\n/g, '\\n')
}

function formatValue(value: number): string {
  if (Number.isNaN(value)) return 'NaN'
  if (value === Infinity) return '+Inf'
  if (value === -Infinity) return '-Inf'
  return String(value)
}

function line(name: string, labels: Labels | undefined, value: number): string {
  const entries = Object.entries(labels ?? {})
  const rendered = entries.length ? `{${entries.map(([key, val]) => `${key}="${escapeLabel(val)}"`).join(',')}}` : ''
  return `${name}${rendered} ${formatValue(value)}`
}

function header(name: string, help: string, type: 'gauge' | 'counter' | 'histogram'): string[] {
  return [`# HELP ${name} ${escapeHelp(help)}`, `# TYPE ${name} ${type}`]
}

/**
 * Une jauge (ou un compteur) dont les échantillons se lisent à chaque scrape : rien n'est
 * retenu entre deux, donc un pod disparu ou un statut sans runner sort de la série.
 */
export function collected(
  registry: MetricRegistry,
  options: { name: string; help: string; type?: 'gauge' | 'counter'; collect: () => Sample[] | Promise<Sample[]> },
): void {
  registry.register({
    name: options.name,
    async render() {
      const samples = await options.collect()
      return [...header(options.name, options.help, options.type ?? 'gauge'), ...samples.map((s) => line(options.name, s.labels, s.value))]
    },
  })
}

/** Un histogramme cumulatif, par jeu d'étiquettes. */
export class Histogram {
  private readonly series = new Map<string, { labels: Labels; counts: number[]; sum: number; count: number }>()

  constructor(
    registry: MetricRegistry,
    private readonly name: string,
    private readonly help: string,
    private readonly buckets: readonly number[],
  ) {
    registry.register({ name, render: async () => this.render() })
  }

  observe(value: number, labels: Labels = {}): void {
    const key = JSON.stringify(Object.entries(labels).sort())
    let serie = this.series.get(key)
    if (!serie) {
      serie = { labels, counts: this.buckets.map(() => 0), sum: 0, count: 0 }
      this.series.set(key, serie)
    }
    this.buckets.forEach((bound, index) => {
      if (value <= bound) serie.counts[index]! += 1
    })
    serie.sum += value
    serie.count += 1
  }

  private render(): string[] {
    const lines = header(this.name, this.help, 'histogram')
    for (const serie of this.series.values()) {
      this.buckets.forEach((bound, index) => {
        lines.push(line(`${this.name}_bucket`, { ...serie.labels, le: formatValue(bound) }, serie.counts[index]!))
      })
      lines.push(line(`${this.name}_bucket`, { ...serie.labels, le: '+Inf' }, serie.count))
      lines.push(line(`${this.name}_sum`, serie.labels, serie.sum))
      lines.push(line(`${this.name}_count`, serie.labels, serie.count))
    }
    return lines
  }
}

/** Mesure la durée de `run`, rendue à `observe` en secondes, même quand il lève. */
export function timed<T>(observe: (seconds: number) => void, run: () => T): T {
  const start = process.hrtime.bigint()
  try {
    return run()
  } finally {
    observe(Number(process.hrtime.bigint() - start) / 1e9)
  }
}
