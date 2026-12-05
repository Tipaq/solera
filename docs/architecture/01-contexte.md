# Contexte : avec qui Solera parle

Niveau 1 du modèle C4 : Solera est une seule boîte, on ne regarde que ce qui
l'entoure. Légende dans le [README](README.md).

```mermaid
---
title: "Contexte · avec qui Solera parle"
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
  user("Utilisateur\n[personne]\nnavigateur, PWA, appli de bureau")
  mcp("Client MCP externe\n[logiciel]\nClaude Code, Codex sur un autre poste")

  solera("Solera\n[notre système]\nlance et suit des sessions d'agents\nsur des projets git")

  ia("Fournisseurs d'IA\nAnthropic, OpenAI, xAI…")
  forge("Forges git\nGitHub, GitLab")
  npm("Registre npm")
  push("Services Web Push\nGoogle, Apple, Mozilla")
  stt("Dictée\nGroq, Mistral, OpenAI, Whisper")
  skills("skills.sh\ncatalogue de skills")

  user -->|"pilote les sessions\n[HTTPS, WebSocket]"| solera
  mcp -->|"appelle les outils\n[MCP sur HTTP]"| solera
  solera -->|"envoie les prompts\npar les CLI d'agents [HTTPS]"| ia
  solera -->|"clone, pousse, ouvre les PR\nlit les releases [git, API]"| forge
  solera -->|"installe les CLI d'agents\n[HTTPS]"| npm
  solera -->|"notifie\n[Web Push, VAPID]"| push
  solera -.->|"transcrit la voix\n[HTTPS]"| stt
  solera -.->|"cherche des skills\n[HTTPS]"| skills

  class user,mcp person
  class solera app
  class ia,forge,npm,push,stt,skills ext

  classDef person fill:#e0e7ff,stroke:#4f46e5,color:#1e1b4b
  classDef app fill:#dbeafe,stroke:#2563eb,stroke-width:2px,color:#0f172a
  classDef store fill:#dcfce7,stroke:#16a34a,color:#052e16
  classDef tool fill:#fef3c7,stroke:#d97706,color:#451a03
  classDef ext fill:#f1f5f9,stroke:#64748b,color:#334155,stroke-dasharray:5 3
  classDef eph fill:#eff6ff,stroke:#2563eb,color:#0f172a,stroke-dasharray:2 3
  classDef plan fill:#ffffff,stroke:#9ca3af,color:#6b7280,stroke-dasharray:8 4
```

- Les **fournisseurs d'IA** ne sont pas appelés par le serveur lui-même : ce sont les
  CLI d'agents (Claude Code, Codex, OpenCode, Grok Build) qui leur parlent, avec le
  compte choisi pour la session.
- Les **notifications** partent directement vers le service de push du navigateur,
  sans compte tiers. L'appli de bureau n'en a pas.
- La **dictée** et **skills.sh** ne servent que si l'utilisateur les configure ou les
  utilise.
