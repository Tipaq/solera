# Conteneurs : de quoi Solera est fait

Niveau 2 du modèle C4 : les applications et les stockages à l'intérieur de Solera,
quelle que soit la plateforme. Légende dans le [README](README.md).

```mermaid
---
title: "Conteneurs · de quoi Solera est fait"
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
  user("Utilisateur\n[personne]")

  subgraph solera["Solera"]
    direction LR
    web("Interface web\n[React, Vite, PWA]\nboard, sessions, terminaux")
    server("Serveur\n[Node.js, Fastify]\nAPI, flux, MCP, planificateur")
    db[("Base\n[SQLite, Drizzle]\nprojets, cartes, sessions")]
    data[("Dossier de données\nsecret.key, worktrees, artefacts,\nmémoire, skills, CLI installés")]
    subgraph agents["Une session = un processus d'agent"]
      direction TB
      claude("Claude Code\n[SDK Agent]")
      codex("Codex\n[app-server, JSON-RPC]")
      opencode("OpenCode\n[serve, HTTP + SSE]")
      grok("Grok Build\n[ACP sur stdio]")
    end
    pty("Terminal\n[node-pty]\nun shell par onglet")
  end

  ia("Fournisseurs d'IA")
  forge("Forges git")

  user -->|"utilise\n[HTTPS]"| web
  web -->|"appelle l'API, suit les flux\n[JSON, WebSocket]"| server
  server -->|"lit, écrit\n[SQL]"| db
  server -->|"range, chiffre\n[fichiers]"| data
  server -->|"lance, pilote\n[stdio, HTTP local]"| agents
  agents -->|"utilise les outils Solera\n[MCP, jeton de session]"| server
  server -->|"ouvre, relaie\n[PTY]"| pty
  agents -->|"envoie les prompts\n[HTTPS]"| ia
  agents -->|"clone, pousse\n[git]"| forge

  class user person
  class web,server,claude,codex,opencode,grok,pty app
  class db,data store
  class ia,forge ext

  classDef person fill:#e0e7ff,stroke:#4f46e5,color:#1e1b4b
  classDef app fill:#dbeafe,stroke:#2563eb,stroke-width:2px,color:#0f172a
  classDef store fill:#dcfce7,stroke:#16a34a,color:#052e16
  classDef tool fill:#fef3c7,stroke:#d97706,color:#451a03
  classDef ext fill:#f1f5f9,stroke:#64748b,color:#334155,stroke-dasharray:5 3
  classDef eph fill:#eff6ff,stroke:#2563eb,color:#0f172a,stroke-dasharray:2 3
  classDef plan fill:#ffffff,stroke:#9ca3af,color:#6b7280,stroke-dasharray:8 4
```

- **Un seul processus serveur** sert l'API, les WebSockets, le MCP et les fichiers de
  l'interface. Il n'y a pas d'autre service à faire tourner.
- **Chaque CLI d'agent a son protocole** : le SDK Agent pour Claude Code,
  `codex app-server`, `opencode serve`, l'Agent Client Protocol pour Grok Build.
  Les CLI ne sont pas livrés avec Solera : il les installe depuis npm à la demande.
- **Le MCP de Solera** (cartes, mémoire, artefacts, sessions…) est servi par le serveur
  sur `/api/v1/mcp`. Chaque session le joint avec un jeton limité à sa conversation.
- **`secret.key`** chiffre les secrets rangés en base (jetons de forge, comptes
  d'agents) : on la sauvegarde avec la base, sinon ils sont perdus.
