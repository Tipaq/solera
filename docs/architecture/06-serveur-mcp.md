# Le serveur MCP : outils, livraison, confiné, actions

Ce que livre #765 (« Alléger le serveur MCP »), tiré du code de la branche
`parent/765-alleger-le-serveur-mcp-outils-generiques` au commit `ce3959114`, le
2026-12-16. Lu, pas exécuté : aucune liste d'outils n'a été obtenue par `tools/list`.

Principe : un outil du serveur ne reste que s'il détient un état que seul le serveur a,
ou s'il impose ce que l'agent ne peut pas faire seul (identifiants, confinement, clic du
propriétaire). Le « comment » vit dans les skills et les consignes du projet.

## 1. Les outils

```mermaid
flowchart LR
  subgraph S["Mode session"]
    S1["Cartes : list_cards, read_card, write_cards"]
    S2["Sessions : list_sessions, send_session_message, start_session,<br/>read_conversation, search_history, notify_when_done,<br/>read_session_messages, rename_session, create_worktree"]
    S3["Livraison : push_branch, open_pr, request_review, submit_review"]
    S4["Actions : manage_actions, run_action"]
    S5["Divers : request_decision, write_memory, read/update_instructions,<br/>share_artifact, set_project_image, move_conversation, create_project"]
  end
  subgraph G["Mode global : client externe"]
    G1["list_projects, list_cards, read_card, create_card, add_card_note"]
    G2["list_sessions, start_session, send_session_message,<br/>interrupt_session, reply_session, read_conversation, search_history"]
    G3["schedule_task, write_memory, read_memory,<br/>read/update_instructions, list_models"]
  end
  S --> SRV["Serveur Solera : cartes, revues, actions, sessions"]
  G --> SRV
  RM["Outil retiré appelé par un agent déjà lancé<br/>→ « Outil retiré : X. Utilise Y. »"] -.-> SRV
```

Aucun outil legacy : un outil retiré n'est plus appelable (#792). `read_memory` n'existe
qu'en mode global ; en session, la mémoire est montée et `cat` suffit. Le mode global est
relevé avant #792 : à revérifier.

## 2. De la carte à la fusion

```mermaid
flowchart TD
  M["Carte mère #N<br/>branche parent/N-slug, créée au premier besoin"]
  E["Carte enfant<br/>worktree feat/N-slug, parti de la branche mère"]
  A["Session auteure"]
  D["Skill delivery<br/>repli : outils → git/gh → demander à l'utilisateur"]
  PR["PR vers la branche mère"]
  RV["request_review → session relectrice<br/>submit_review : approve ou changes"]
  ST["card_reviews : reviewing, changes, approved,<br/>to_merge, merging, merged, merge_failed, closed"]
  MG["Le serveur fusionne en squash<br/>sur le commit relu, auteure au repos"]
  COL["Colonne de la carte déduite de l'état de revue"]
  PM["Tous les enfants faits :<br/>PR de la mère vers main ou vers sa propre mère"]
  U["Fusion de cette PR : un clic de l'utilisateur"]

  M --> E --> A
  A --> D --> PR --> RV --> ST
  ST -->|approve vers la mère| MG --> ST
  ST --> COL
  MG --> PM --> U
```

Colonne déduite (`cards/derived-column.ts`) : `merged` donne terminé, `approved` donne à
vérifier, `reviewing`, `changes`, `to_merge`, `merging` et `merge_failed` donnent en cours.
« À préciser », terminé et abandonné ne bougent pas. Le pilotage des cartes mères
(`card-runs/`) lit le même état. Une fusion faite à la main sur GitHub est rattrapée au
balayage suivant (`reconcileMerged`).

## 3. Confiné (profil `sealed`) et GitHub

```mermaid
flowchart LR
  AG["Agent sealed<br/>aucun jeton, GH_TOKEN factice"] -->|git push, gh| PX["Proxy sealed<br/>MITM HTTPS, CA de l'instance"]
  PX --> DEC{"Décideur"}
  DEC -->|autorisé : pose le jeton du compte| GH["GitHub"]
  DEC -->|refus| X["403"]
  AG -->|MCP, chemin /api/v1/mcp| SRV["Serveur Solera"]
  SRV -->|push_branch, open_pr<br/>avec les identifiants du serveur| GH
  GH --- PROT["Protections GitHub (#766)<br/>main, force-push, workflows"]
```

Règles du décideur (`environments/confined/sealed/github.ts`) :

- `git push` : seulement `refs/heads/<branche de la session>`, jamais la branche d'une
  carte mère, jamais une suppression. Le force-push n'est pas vu : GitHub le refuse.
- `gh pr create` : seulement la mutation `createPullRequest`, avec une tête sur une
  branche de la session, la base de la mère s'il y en a une, et le `repositoryId` du
  dépôt de la session. Tant que cet id n'est pas résolu, le proxy répond 503.
- Lectures : une seule racine `repository(owner:$owner, name:$name)`, sans littéral, sur
  le dépôt du projet.
- `push_branch` et `open_pr` restent offerts à toute session de projet, `sealed`
  comprise. Leur retrait attend l'essai réel du proxy (#780).

## 4. Actions : un seul objet

```mermaid
flowchart LR
  T["Table actions (migration 0104)<br/>type : command, agent, url (réservé)<br/>déclencheur : à la demande et/ou cadence"]
  T --> C["command : kind task ou service,<br/>approved_* pour la validation"]
  T --> AG["agent : prompt, config, check_script,<br/>overlap, confined, reply_timeout"]
  C --> CS["CommandScheduler"]
  AG --> TS["TaskScheduler"]
  API["/api/actions<br/>alias /api/schedules"] --> T
  MCP["manage_actions : list, command, agent, remove"] --> T
```

Une commande créée par un agent n'est lancée qu'après la validation de l'utilisateur, et
un changement de ce qu'elle exécute efface cette validation. Pour une tâche d'agent, seul
le script de vérification est validé. Il reste deux planificateurs, filtrés par type.
`/api/schedules*` est un alias à retirer.

## Ce qui n'est pas vérifié

- `reviews/forge.ts` (squash, `--match-head-commit`), `reviews/merge.ts` et
  `cards/close.ts` n'ont pas été lus : le squash vient de commentaires du code.
- Le comportement de `git push` dans le profil `workspace` n'est décrit que par l'ADR 0001.
- Le proxy sealed n'a pas été essayé de bout en bout (#780).
