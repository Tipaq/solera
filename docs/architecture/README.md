# Architecture de Solera

Des schémas de Solera **en tant que produit** : ce qui vaut pour toute installation,
sur Linux, WSL, macOS, Windows, Docker ou Kubernetes. L'installation de Tim sur son
home server est décrite dans le dépôt `Tipaq/server-infra` (`docs/architecture/`).

Chaque schéma répond à une seule question, à un seul niveau de zoom
([modèle C4](https://c4model.com)) :

| Schéma | La question |
|---|---|
| [Contexte](01-contexte.md) | Avec qui Solera parle-t-il ? |
| [Conteneurs](02-conteneurs.md) | De quoi Solera est-il fait ? |
| [Plateformes](03-plateformes.md) | Où et sous quelle forme l'installer ? |
| [Environnements d'exécution](04-environnements.md) | Où tournent les agents d'une session ? |
| [Publication](05-publication.md) | Comment une version arrive-t-elle aux installations ? |
| [Serveur MCP](06-serveur-mcp.md) | Quels outils, quelle livraison, quel confinement, quelles actions ? |

## Légende

La même dans tous les schémas, ici et dans `server-infra`.

```mermaid
---
title: "Légende"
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
  p("Personne")
  a("Notre logiciel\nSolera, ses composants")
  s@{ shape: cyl, label: "Stockage\nbase, volume, dossier" }
  t("Logiciel tiers\nqui tourne chez nous")
  e("Service externe\nque l'on ne gère pas")
  h("Éphémère\nvit le temps d'une session")
  pl("Prévu\npas encore en service")
  p ~~~ a ~~~ s ~~~ t ~~~ e ~~~ h ~~~ pl

  class p person
  class a app
  class s store
  class t tool
  class e ext
  class h eph
  class pl plan

  classDef person fill:#e0e7ff,stroke:#4f46e5,color:#1e1b4b
  classDef app fill:#dbeafe,stroke:#2563eb,stroke-width:2px,color:#0f172a
  classDef store fill:#dcfce7,stroke:#16a34a,color:#052e16
  classDef tool fill:#fef3c7,stroke:#d97706,color:#451a03
  classDef ext fill:#f1f5f9,stroke:#64748b,color:#334155,stroke-dasharray:5 3
  classDef eph fill:#eff6ff,stroke:#2563eb,color:#0f172a,stroke-dasharray:2 3
  classDef plan fill:#ffffff,stroke:#9ca3af,color:#6b7280,stroke-dasharray:8 4
```

- **Flèche pleine** : un flux qui a lieu en service normal. Son libellé dit ce qui
  passe, et entre crochets le protocole.
- **Flèche en pointillés** : un flux optionnel ou ponctuel.
- **Cadre** : une frontière, celle d'une machine, d'un namespace ou d'un processus.

## Modifier un schéma

Les schémas sont des blocs Mermaid : GitHub et le fil de Solera les affichent tels
quels. Pour garder un ensemble lisible :

- garder l'en-tête `config` et les `classDef` tels quels, d'un schéma à l'autre ;
- une quinzaine d'éléments au plus ; au-delà, faire un second schéma ;
- chaque boîte dit son nom, sa technologie entre crochets, et son rôle en une ligne ;
- chaque flèche porte un verbe et, entre composants, un protocole ;
- des retours à la ligne en `\n` : les libellés HTML (`<br/>`) ne s'affichent pas
  dans Solera, qui rend les diagrammes en image.
