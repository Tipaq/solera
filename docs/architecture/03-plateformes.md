# Plateformes : où et sous quelle forme installer Solera

Le même serveur et la même interface sous quatre formes. Légende dans le
[README](README.md).

```mermaid
---
title: "Plateformes · où et sous quelle forme installer Solera"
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
  releases("GitHub Releases\narchives runtime,\nappli de bureau")
  ghcr("ghcr.io\nimages solera,\nsolera-workstation")

  subgraph service["Service sur la machine · install.sh"]
    direction TB
    linux("Linux, WSL2\n[systemd utilisateur]\n~/.local/share/solera")
    macos("macOS\n[launchd]\n~/.local/share/solera")
  end

  subgraph desktop["Appli de bureau"]
    direction TB
    app("Windows, macOS, Linux\n[Electron]\nserveur embarqué, un seul compte")
  end

  subgraph container["Conteneur"]
    direction TB
    docker("Docker compose\n[exemple fourni]\nvolumes solera-data, solera-config")
    k8s("Kubernetes\n[chart Helm]\nune réplique, trois volumes")
  end


  releases -->|"télécharge, propose les mises à jour\n[HTTPS]"| service
  releases -->|"se met à jour toutes les 4 h\n[HTTPS]"| desktop
  ghcr -->|"tire l'image\n[OCI]"| container

  class linux,macos,app,docker,k8s app
  class releases,ghcr ext

  classDef person fill:#e0e7ff,stroke:#4f46e5,color:#1e1b4b
  classDef app fill:#dbeafe,stroke:#2563eb,stroke-width:2px,color:#0f172a
  classDef store fill:#dcfce7,stroke:#16a34a,color:#052e16
  classDef tool fill:#fef3c7,stroke:#d97706,color:#451a03
  classDef ext fill:#f1f5f9,stroke:#64748b,color:#334155,stroke-dasharray:5 3
  classDef eph fill:#eff6ff,stroke:#2563eb,color:#0f172a,stroke-dasharray:2 3
  classDef plan fill:#ffffff,stroke:#9ca3af,color:#6b7280,stroke-dasharray:8 4
```

| Forme | Plateformes | Données | Accès |
|---|---|---|---|
| Service (`install.sh`) | Linux, WSL2, macOS | `~/.local/share/solera` | navigateur sur `localhost:7517`, ou à distance par Tailscale |
| Appli de bureau | Windows, macOS, Linux | dossier de l'appli (`%LOCALAPPDATA%\Solera`…) | sa propre fenêtre |
| Docker | toute machine avec Docker | volumes `solera-data`, `solera-config` | `127.0.0.1:7517` |
| Kubernetes | un cluster | volumes `data`, `home`, `workspace` | un ingress, qui termine le TLS |

- **Une seule réplique** sous Kubernetes : la base SQLite ne supporte pas deux pods.
- **L'image `workstation`** ajoute les outils de développement courants (compilateurs,
  Python, pnpm, `gh`, mise). Sous Kubernetes, c'est l'image par défaut des pods d'un
  projet sans `devcontainer.json` et des sessions hors projet ; le serveur tourne sur
  l'image sobre, aucune session n'y tourne (#408).
