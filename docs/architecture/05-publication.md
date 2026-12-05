# Publication : comment une version arrive aux installations

Un tag `v*` sur `main` déclenche `release.yml`. Chaque forme d'installation récupère
ensuite la version à sa façon. Légende dans le [README](README.md).

```mermaid
---
title: "Publication · d'un tag aux installations"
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
  dev("Mainteneur\n[personne]")
  repo("Tipaq/solera\n[GitHub]")

  subgraph release["GitHub Actions · release.yml"]
    direction TB
    runtime("Archives runtime\nLinux x64, arm64 · macOS arm64")
    bureau("Appli de bureau\n[electron-builder]\ndmg, exe, deb, AppImage")
    images("Images multi-arch\nsolera, solera-workstation")
  end

  releases[("GitHub Releases")]
  ghcr[("ghcr.io")]

  service("Service install.sh\npropose la mise à jour")
  appli("Appli de bureau\nse met à jour seule")
  cluster("Docker, Kubernetes\nmontent le tag de l'image")

  dev -->|"pousse un tag v*\n[git]"| repo
  repo -->|"déclenche"| release
  runtime -->|"attache"| releases
  bureau -->|"attache"| releases
  images -->|"pousse\n[OCI]"| ghcr
  releases -->|"vérifie, télécharge\n[HTTPS]"| service
  releases -->|"vérifie toutes les 4 h\n[HTTPS]"| appli
  ghcr -->|"tire\n[OCI]"| cluster

  class dev person
  class repo,releases,ghcr ext
  class runtime,images,bureau,service,appli,cluster app

  classDef person fill:#e0e7ff,stroke:#4f46e5,color:#1e1b4b
  classDef app fill:#dbeafe,stroke:#2563eb,stroke-width:2px,color:#0f172a
  classDef store fill:#dcfce7,stroke:#16a34a,color:#052e16
  classDef tool fill:#fef3c7,stroke:#d97706,color:#451a03
  classDef ext fill:#f1f5f9,stroke:#64748b,color:#334155,stroke-dasharray:5 3
  classDef eph fill:#eff6ff,stroke:#2563eb,color:#0f172a,stroke-dasharray:2 3
  classDef plan fill:#ffffff,stroke:#9ca3af,color:#6b7280,stroke-dasharray:8 4
```

- **Pas de release à chaque fusion** : seulement quand une installation doit recevoir
  le nouveau code.
- **La CI de chaque PR** (`ci.yml`) vérifie typecheck, tests, lint, build, le chart Helm
  et les suites d'interface ; elle ne publie rien.
- **Le dev container du projet Solera** a sa propre image,
  `ghcr.io/tipaq/solera-devcontainer`, reconstruite par `devcontainer.yml` quand il
  change sur `main`.
