# Environnements d'exécution : où tournent les agents

Une session choisit **où** son agent tourne (sur l'hôte ou dans le dev container du
projet) et s'il est **confiné**. Les deux axes sont indépendants
([ADR 0001](../adr/0001-environnements-d-execution.md),
[ADR 0002](../adr/0002-environnements-sous-kubernetes.md)). Légende dans le
[README](README.md).

```mermaid
---
title: "Environnements · où tournent les agents d'une session"
config:
  theme: base
  look: classic
  layout: elk
  elk:
    nodePlacementStrategy: BRANDES_KOEPF
    considerModelOrder: NODES_AND_EDGES
  themeVariables:
    fontFamily: "Inter, Segoe UI, Helvetica, Arial, sans-serif"
    fontSize: 14px
    primaryColor: "#ffffff"
    primaryTextColor: "#1f2937"
    primaryBorderColor: "#94a3b8"
    lineColor: "#64748b"
    clusterBkg: "#f8fafc"
    clusterBorder: "#cbd5e1"
    titleColor: "#0f172a"
    edgeLabelBackground: "#ffffff"
  themeCSS: ".edgeLabel rect { opacity: 1 } .edgeLabel text, .edgeLabel tspan { fill: #475569; font-size: 12px } .cluster-label text { font-weight: 600 }"
  flowchart:
    nodeSpacing: 40
    rankSpacing: 70
    padding: 14
    wrappingWidth: 240
---
flowchart LR
  server("Serveur Solera\nlance chaque session\ndans son environnement")

  subgraph libre["Non confiné"]
    direction TB
    host("Hôte\nà côté du serveur\njamais dans un cluster")
    dc("Dev container du projet\npartagé par ses sessions\nDocker · k8s : pod du projet")
  end

  subgraph confine["Confiné · n'écrit que dans son worktree"]
    direction TB
    sandbox("Bac à sable natif, par srt\nbwrap (Linux, WSL) · seatbelt (macOS)")
    dce("Conteneur éphémère\nmême image que le dev container\nDocker · k8s : pod éphémère")
  end

  compose("Services compose\nPostgres, Redis…")

  server -->|"lance le CLI\n[processus]"| host
  server -->|"démarre, exécute\n[devcontainer CLI, API exec]"| dc
  server -->|"lance le CLI\n[srt : bwrap, sandbox-exec]"| sandbox
  server -->|"crée, exécute\n[devcontainer CLI, API exec]"| dce
  dc -->|"joint\n[réseau du projet]"| compose
  dce -.->|"joint les partagés\nou sa propre copie"| compose

  class server,host,dc app
  class sandbox,dce eph
  class compose tool

  classDef person fill:#e0e7ff,stroke:#4f46e5,color:#1e1b4b
  classDef app fill:#dbeafe,stroke:#2563eb,stroke-width:2px,color:#0f172a
  classDef store fill:#dcfce7,stroke:#16a34a,color:#052e16
  classDef tool fill:#fef3c7,stroke:#d97706,color:#451a03
  classDef ext fill:#f1f5f9,stroke:#64748b,color:#334155,stroke-dasharray:5 3
  classDef eph fill:#eff6ff,stroke:#2563eb,color:#0f172a,stroke-dasharray:2 3
  classDef plan fill:#ffffff,stroke:#9ca3af,color:#6b7280,stroke-dasharray:8 4
```

| | Non confiné | Confiné |
|---|---|---|
| **Linux, WSL2** | hôte · conteneur Docker du projet | bwrap · conteneur éphémère |
| **macOS** | hôte · conteneur Docker du projet | seatbelt · conteneur éphémère |
| **Windows (appli)** | hôte · conteneur Docker Desktop | conteneur éphémère seulement |
| **Kubernetes** | pod du projet | pod éphémère |

- **Dans un cluster, rien ne tourne dans le pod de Solera** (#408) : il tient la base et
  `secret.key`. Un projet sans `devcontainer.json` a son pod sur l'image par défaut
  (`workstation`), les sessions hors projet partagent un même pod.
- **Le CLI entier** tourne dans l'environnement, pas seulement ses commandes shell :
  outils de fichiers, hooks et serveurs MCP voient le même monde.
- **Le CLI est apporté par Solera**, monté en lecture seule. Rien n'est installé dans
  l'image du projet.
- **Une session confinée** n'écrit que dans son worktree, un `tmp` et un `home` privés.
  Elle ne voit ni les identifiants de l'hôte, ni les autres dépôts, ni la base de
  Solera, et ne peut pas pousser. Son environnement disparaît avec elle.
- **Toutes les sessions** joignent le MCP de Solera par HTTP, avec un jeton de session.
- **Ce que garantit chaque moteur**, et ses limites connues : [modèle de menace](../modele-de-menace.md).
