import { Histogram, MetricRegistry } from './prometheus.js'

/**
 * Le registre des métriques du serveur (#419), et les instruments que des modules
 * alimentent au fil de l'eau : le journal des événements. Ce qui se lit à la demande —
 * le process, les runners, les hôtes, la mémoire — se branche dans `metrics/collect.ts`,
 * au démarrage, quand le port des métriques est ouvert.
 */
export const registry = new MetricRegistry()

/**
 * Le retard du journal : depuis combien de temps le plus ancien fragment de flux
 * attendait quand son lot a été écrit. Borné par `STREAM_FLUSH_MS` tant que la boucle
 * suit ; au-delà, c'est elle qui retient l'écriture.
 */
export const eventLogFlushDelay = new Histogram(
  registry,
  'solera_event_log_flush_delay_seconds',
  'Âge du plus ancien fragment de flux au moment où son lot est écrit au journal.',
  [0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 1, 2.5, 5],
)

/** La durée d'une transaction d'écriture au journal : un fsync lent se voit ici d'abord. */
export const eventLogWriteDuration = new Histogram(
  registry,
  'solera_event_log_write_seconds',
  "Durée d'une transaction d'écriture au journal des événements, par genre : un événement ou un lot de fragments.",
  [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1],
)
