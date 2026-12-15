# Tableau de bord Grafana de Solera

`solera.json` se lit sur les métriques Prometheus du serveur (#419). Grafana Cloud :
*Dashboards → New → Import*, puis choisir la source Prometheus où arrivent les
métriques du cluster. Modifié dans Grafana, il se réexporte ici (*Share → Export*, sans
« Export for sharing externally » : la source reste la variable `datasource`).

## Activer les métriques

Le serveur sert `GET /metrics` sur un port à part, sans authentification, que
l'ingress ne connaît pas : `server.metrics_port` dans `config.toml` ou
`SOLERA_METRICS_PORT`. Dans le chart Helm, `metrics.enabled: true` ouvre le port 9464,
l'ajoute au Service sous le nom `metrics` et pose sur le pod une famille
d'annotations de découverte (`metrics.annotations` : `k8s.grafana.com/*` par défaut,
`prometheus.io/*`, ou aucune). Avec `networkPolicy.enabled`, `metrics.from`
dit qui le lit (le namespace d'Alloy).

Côté collecteur, Alloy doit découvrir les pods annotés (ou le port `metrics` du
Service) et les envoyer vers Grafana Cloud : c'est la configuration du cluster, pas
celle de Solera.

## Les séries

| Série | Ce qu'elle dit |
| --- | --- |
| `solera_ready` | 1 quand la readiness passe, 0 pendant un arrêt ou base fermée |
| `solera_runners{status,toolchain,profile}` | CLI vivants par statut et environnement |
| `solera_runner_host_connected{host}` | hôte de runner connecté (1) ou perdu (0) |
| `solera_runner_host_conversations{host}` | conversations confiées à l'hôte |
| `solera_runner_host_inbox_events{host}` | événements reçus de l'hôte, pas encore au journal |
| `solera_runner_host_log_lines_dropped_total` | compteur : lignes de log des hôtes perdues en route (tampon plein, débit dépassé) |
| `solera_event_log_flush_delay_seconds` | histogramme : âge du plus ancien fragment de flux à son écriture |
| `solera_event_log_write_seconds{kind}` | histogramme : durée d'une transaction du journal (`event`, `fragments`) |
| `solera_event_log_pending_fragments` | fragments en tampon, pas encore écrits |
| `solera_memory_{total,used,available}_bytes{environment,pod}` | mémoire du serveur (`server`) et du pod de chaque projet qui a une session vivante (`pod`) |
| `nodejs_eventloop_lag_{mean,p50,p90,p99,max}_seconds` | délai de la boucle d'événements depuis le scrape précédent |
| `process_*`, `nodejs_heap_*`, `nodejs_external_memory_bytes` | process Node, noms de prom-client |
