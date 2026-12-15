# Modèle de menace : ce que garantit chaque profil, moteur par moteur

Une session demande un **profil d'isolation** sur une **chaîne d'outils**. Le serveur
choisit le **moteur** qui tient cette promesse ici. S'il n'en trouve aucun, il refuse la
session : il ne la lance jamais moins isolée qu'on ne l'a demandé
([ADR 0001](adr/0001-environnements-d-execution.md), décisions D1 à D3).

- **`open`** : l'agent agit au nom de l'utilisateur du serveur. Il écrit là où celui-ci
  peut écrire et voit ses identifiants (`gh`, clés SSH, `~/.aws`…). On ne le protège de
  rien, on le relit.
- **`workspace`** : l'agent n'écrit que dans son worktree, avec un `tmp` et un `home`
  privés. Il ne voit ni les identifiants de l'utilisateur, ni les autres dépôts, ni la
  base de Solera. Le serveur pousse à sa place (`push_branch`, `open_pr`).
- **`sealed`** : `workspace`, plus un réseau qui ne passe que par le proxy de la session
  (#412) : l'API de son CLI, le MCP de Solera au seul chemin `/api/v1/mcp`, et les
  domaines que le projet ajoute, et GitHub pour le seul dépôt du projet (#774) : `git` et
  `gh` ordinaires, le proxy pose le jeton du compte et ne laisse pousser que
  `refs/heads/<branche de la session>`, sans suppression (le force-push relève des
  protections de la forge, #766). Tout le reste est refusé, télémétrie comprise. Sur
  Linux et WSL, bwrap sans interface réseau et un relais vers le proxy ; dans un
  cluster, un pod de session sous une NetworkPolicy qui ne sort que vers le proxy. C'est
  le seul profil où l'agent peut sauter les demandes de permission (#633).

Ce qu'est un profil, c'est `satisfies()` dans `apps/server/src/environments/engines.ts`.
Un moteur tient `workspace` s'il borne l'écriture au worktree et ne donne que le compte
du CLI. Il tient `sealed` si, en plus, son réseau passe par le proxy.

## Garanties de chaque moteur

Les deux tableaux qui suivent sont générés depuis le manifeste des moteurs (`ENGINES`)
et le résolveur (`resolve`). Un test (`apps/server/test/threat-model-doc.test.ts`)
échoue dès que la page et le code divergent. Pour les réécrire après un changement de
moteur :

```sh
pnpm --filter @solera/server docs:threat-model
```

La version d'un moteur change quand ce qu'il fait change. Une conversation garde l'id,
la version et les garanties du moteur qui l'a lancée (D3).

<!-- généré: garanties (pnpm --filter @solera/server docs:threat-model) -->

| Moteur | Chaîne d'outils | Tourne sur | Écrit dans | Identifiants | Réseau | Processus | Vue sur l'hôte | `open` | `workspace` | `sealed` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `process` v1 | `machine` | Linux, WSL, macOS, Windows natif | tout ce que l'utilisateur peut écrire | ceux de l'utilisateur | ouvert | peuvent survivre à la session | entière | oui | — | — |
| `bwrap` v2 | `machine` | Linux, WSL | son seul worktree | le seul compte du CLI | ouvert | meurent avec la session | filtrée | oui | oui | — |
| `seatbelt` v2 | `machine` | macOS | son seul worktree | le seul compte du CLI | ouvert | peuvent survivre à la session | filtrée | oui | oui | — |
| `docker-project` v1 | `devcontainer` | Linux, WSL, macOS | le dossier du projet | ceux de l'utilisateur | ouvert | vivent avec le conteneur du projet | aucune | oui | — | — |
| `docker-session` v1 | `devcontainer` | Linux, WSL, macOS | son seul worktree | le seul compte du CLI | ouvert | meurent avec la session | aucune | oui | oui | — |
| `pod-project` v1 | `devcontainer` | Kubernetes | le dossier du projet | ceux de l'utilisateur | ouvert | vivent avec le conteneur du projet | aucune | oui | — | — |
| `pod-session` v1 | `devcontainer` | Kubernetes | son seul worktree | le seul compte du CLI | ouvert | meurent avec la session | aucune | oui | oui | — |
| `bwrap-sealed` v1 | `machine` | Linux, WSL | son seul worktree | le seul compte du CLI | par proxy filtrant | meurent avec la session | filtrée | oui | oui | oui |
| `pod-session-sealed` v1 | `devcontainer` | Kubernetes | son seul worktree | le seul compte du CLI | par proxy filtrant | meurent avec la session | aucune | oui | oui | oui |
| `docker-session-sealed` v1 | `devcontainer` | Linux, WSL | son seul worktree | le seul compte du CLI | par proxy filtrant | meurent avec la session | aucune | oui | oui | oui |

<!-- fin: garanties -->

- **Vue filtrée** : le bac à sable natif par srt, qui pilote bwrap (espaces de noms) sous
  Linux et WSL, seatbelt sous macOS. La lecture y est entièrement refusée, puis rouverte
  pour la seule portée de la session : dossiers système, chaîne d'outils, worktree. Le
  home de l'hôte, les autres dépôts et le tmp de l'hôte restent cachés.
- **Aucune vue** : un conteneur ou un pod, qui ne monte que ce que Solera lui donne.
  Dans un cluster, rien ne tourne dans le pod de Solera, qui tient la base et
  `secret.key` (#408).

## Le moteur retenu, plateforme par plateforme

Ce tableau vaut pour une session Claude, dans un projet qui a un `devcontainer.json` de
confiance, sur une machine où le confinement natif démarre. Le premier moteur du
manifeste qui convient l'emporte.

<!-- généré: resolution (pnpm --filter @solera/server docs:threat-model) -->

| Environnement | Linux | WSL | macOS | Windows natif | Kubernetes |
| --- | --- | --- | --- | --- | --- |
| `machine.open` | `process` | `process` | `process` | `process` | refus `machine_in_cluster` |
| `devcontainer.open` | `docker-project` | `docker-project` | `docker-project` | refus `devcontainer_windows` | `pod-project` |
| `machine.workspace` | `bwrap` | `bwrap` | `seatbelt` | refus `confinement_platform` | refus `machine_in_cluster` |
| `devcontainer.workspace` | `docker-session` | `docker-session` | `docker-session` | refus `devcontainer_windows` | `pod-session` |
| `machine.sealed` | `bwrap-sealed` | `bwrap-sealed` | refus `sealed_platform` | refus `confinement_platform` | refus `machine_in_cluster` |
| `devcontainer.sealed` | `docker-session-sealed` | `docker-session-sealed` | refus `sealed_docker_desktop` | refus `devcontainer_windows` | `pod-session-sealed` |

<!-- fin: resolution -->

Les autres refus se décident au lancement :

- `devcontainer_missing` : le projet n'a pas de `devcontainer.json`.
- La porte de confiance : le `devcontainer.json` du dépôt n'a pas encore reçu la
  confiance du propriétaire (#402).
- `pod_agent_unsupported` : dans un pod, Codex, Grok ou OpenCode, parce que les pods ne
  portent encore que les comptes de Claude.
- Le code de la sonde : le confinement natif ne démarre pas (bwrap absent ou trop
  ancien, userns interdit…). Le refus donne la commande qui y remédie.

## Ce que le confinement protège

Ce qui suit vaut pour toute session `workspace`, quel que soit son moteur :

- **git** : un worktree n'écrit que `objects`, `refs`, `logs` et son propre dossier
  d'administration. `config`, `hooks`, `commondir`, `gitdir` et `config.worktree` sont
  en lecture seule. Le `.git` d'un dépôt simple est en lecture seule en entier.
- **Ce que l'hôte exécutera plus tard**, à la racine de chaque dossier de travail, est
  en lecture seule (S10) : `.vscode/`, `.idea/`, `.claude/`, `.devcontainer/`,
  `.devcontainer.json`, `.mcp.json`, `.gitmodules`. Si l'un d'eux est un lien
  symbolique, le lancement est refusé.
- **Pas d'espace de noms imbriqué** (S9, `--disable-userns`) : l'agent ne peut pas se
  faire root dans un espace de noms à lui pour démonter ce qui est en lecture seule.
- **Pas de sortie par Solera** : une session confinée ne lance que des sessions
  confinées et ne planifie pas de tâche. Ce que son agent lance par `run_action` tourne
  dans son propre bac à sable.
- **Les identifiants** passent par une variable d'environnement, ou par un dossier
  propre au compte qui ne contient que les siens. `~/.codex` et `~/.claude` ne sont
  jamais montés.
- **Jeton masqué** (D12, #423), une bascule par CLI dans Réglages › Agents. Une fois
  allumée, une session confinée sous srt ne voit qu'une sentinelle aléatoire, propre à
  la session. Une passerelle du serveur (`confined/egress/gateway.ts`), que le CLI vise
  comme son URL d'API, pose le vrai jeton vers le seul hôte d'API. Un compte que le
  masquage ne couvre pas, ou une passerelle qui ne démarre pas, refuse la session.
  Codex (#678) et Grok (#679) lisent leur clé dans l'`auth.json` de leur home : une
  session masquée part sur le home masqué du compte, dont l'`auth.json` ne porte
  qu'une sentinelle, propre au compte et non à la session : une session peut viser la
  passerelle d'une autre session du même compte, qui pose la même clé, et n'y gagne
  rien. Le home du compte, qui tient la vraie clé, n'est pas monté. Seuls les comptes à
  clé d'API se masquent ; un compte connecté par ChatGPT ou par grok.com rafraîchit son
  jeton, et sa session est refusée.
  Dans le cluster (#737), le pod d'une session confinée ne reçoit de même que la
  sentinelle : sa passerelle est servie par le serveur, dans un autre pod, sur le port
  des agents que la NetworkPolicy lui ouvre déjà (`confined/egress/routes.ts`). Ce port
  est commun aux pods : une requête sans la sentinelle exacte de sa passerelle est
  refusée sans rien relayer. Le port des agents éteint, la session est refusée.
  Le conteneur éphémère d'une session confinée sous Docker (#739) fait de même : sa
  passerelle est servie par le serveur principal, devant son routeur, à l'adresse où le
  conteneur joint déjà le MCP. Un serveur qui n'écoute pas encore refuse la session.
  Couvert aujourd'hui : les comptes Claude de Solera, et les comptes Codex et Grok à clé
  d'API. OpenCode ne tourne pas confiné.
- **Le MCP de Solera** se joint par HTTP, avec un jeton limité au projet, à la
  conversation et aux droits de la session, qui meurt avec elle.
- **Dans un cluster**, une NetworkPolicy limite la sortie des pods d'environnement au
  DNS, au MCP de Solera, à la connexion de leur hôte de runner et à internet hors des
  plages privées. L'API Kubernetes, les
  autres pods et l'interface de Solera leur sont fermés (`envs-networkpolicy.yaml`).

## Limites connues

- **S8 : sous macOS, un processus orphelin survit à la session.** seatbelt n'a pas
  d'espace de PID. À la fermeture, le runner tue l'arbre de ses lancements puis leurs
  groupes, ce qui atteint un processus sorti par `setsid` tant que son parent vit. Un
  démon orphelin (double fork, rattaché à `launchd`) survit pourtant, toujours dans son
  bac à sable. C'est la garantie `processes: peuvent survivre à la session` du moteur
  `seatbelt`. Sous Linux, bwrap tient le bac à sable dans son espace de PID, et tout
  meurt avec lui.
- **macOS n'a pas été essayé pour de vrai** depuis le passage à srt (#415) : seule la
  configuration générée est testée, faute de Mac et de CI macOS.
- **Le réseau est ouvert** en `workspace`, sur tous les moteurs. Un agent confiné peut
  donc envoyer ce qu'il lit (son worktree, le jeton de son compte s'il n'est pas
  masqué) où il veut. Jeton masqué, il n'emporte que la sentinelle, mais il peut encore
  se servir du compte à travers la passerelle tant que la session vit. Seul
  `sealed` (#412) ferme cette voie. Sous srt, ce réseau ouvert passe par une voie que
  srt ne documente pas (`wrapWithSandbox` sans `initialize()`). Un test et un essai réel
  en CI le figent.
- **L'hôte de runner d'une session confinée est dans sa frontière** (`runners.host`,
  #732, ADR 0006). Son jeton ne passe que par stdin, mais là où Yama est à 0
  (`kernel.yama.ptrace_scope`), l'agent peut lire la mémoire de l'hôte, son ancêtre, et
  y trouver ce jeton. Il peut aussi réécrire le spool de l'hôte, dans son tmp privé. Ni
  l'un ni l'autre ne lui donne plus que de parler au serveur comme son propre hôte, pour
  sa seule conversation : le serveur refuse tout événement d'une autre et coupe la
  connexion.
- **Seule la racine du dossier de travail est protégée.** Un `.vscode/` ou un
  `.mcp.json` écrit dans un sous-dossier ne sert que si quelqu'un ouvre plus tard ce
  sous-dossier dans un éditeur, ou y lance un CLI.
- **Restent écrits par l'agent et exécutés plus tard**, connus et non couverts : un
  `*.code-workspace` à la racine, les hooks d'un `core.hooksPath` déjà réglé vers un
  dossier du dépôt (husky), les scripts du projet (`package.json`, `Makefile`) et les
  consignes (`AGENTS.md`, `CLAUDE.md`). Tout cela se relit dans la PR, avant qu'une
  session non confinée ou un humain ne l'exécute.
- **Les sandbox que l'agent lancerait lui-même ne démarrent pas** (conséquence de S9).
  Codex confiné tourne toujours en `danger-full-access`, `/sandbox` de Claude Code est
  sans objet, et un Chromium doit être lancé avec `--no-sandbox`.
- **Le dev container du projet (`open`) est partagé** par toutes ses sessions non
  confinées et par ses services docker-compose. Une session y voit ce que les autres y
  font.
- **Les terminaux ne sont jamais confinés** (D11, #410). Le terminal qu'ouvre
  l'utilisateur, et la commande qu'il lance d'un clic, tournent en son nom, même depuis
  une session confinée. Un bandeau le dit.
- **Une session `open` garde les identifiants de l'hôte**, donc `gh` et le force push.
  Le broker de push ne la borne que si elle passe par lui (#417).
- **Le masquage du jeton ne vaut que pour les sessions confinées** (srt, conteneur
  éphémère de Docker, pod de session). Les sessions non confinées, dans le dev container
  ou le pod d'un projet, reçoivent encore le jeton en clair, même bascule allumée. Un
  conteneur ou un pod de session peut aussi joindre l'API directement : il n'y emporte
  que la sentinelle, qu'elle refuse. Les passerelles de Docker se servent sur le port de
  l'interface : une requête qui ne porte pas la sentinelle exacte de la sienne n'obtient
  rien.
- **`sealed` filtre les destinations, pas le contenu.** L'agent peut encore envoyer ce
  qu'il lit à un hôte permis : l'API de son CLI, un domaine du projet, le registre npm
  pour OpenCode. Le proxy termine le TLS avec la CA de l'instance, et refuse un tunnel
  qu'il ne peut pas terminer ; un WebSocket dans un tunnel terminé ne passe pas (Codex
  retombe en HTTPS).
- **La phase de préparation d'une session `sealed` a le réseau ouvert.** Le démarrage
  du pod, l'installation du CLI et la commande de préparation du projet tournent avant
  l'agent. La commande ne tourne qu'une fois par session, à son premier démarrage : à une
  reprise, elle exécuterait, réseau ouvert, ce que l'agent a pu écrire dans le dépôt.
  Elle exécute donc ce que le dépôt contient à la création de la session.
- **`sealed` n'existe pas encore sous macOS**, ni sur l'hôte (`sealed_platform`, #757)
  ni sous Docker Desktop (`sealed_docker_desktop`) : le serveur y tourne hors de la VM
  de Docker et n'a pas d'adresse sur le réseau interne d'un conteneur. Sous WSL, Docker
  Desktop est refusé au démarrage du conteneur ; Docker Engine dans WSL convient.
- **Sous Docker, le conteneur scellé est sur un réseau `--internal` à lui** (#740), où
  il est branché dès son démarrage, à côté de celui de sa copie des services (ou du pont
  par défaut) qui sert à sa préparation. Le scellement l'en débranche, avec ses services,
  rebranchés sur son réseau interne sous leur nom : ils ne servent pas de relais. Il ne
  lui reste que la passerelle de ce réseau, l'adresse de la machine, où le serveur sert
  son proxy et une écoute des seuls hôtes de runner. Solera vérifie qu'il joint son proxy
  et ne joint plus le serveur par son ancienne adresse avant de lancer l'agent.
- **Un conteneur scellé ne joint pas le proxy d'une autre session.** Les écoutes de
  chaque session sont des adresses de la machine, que Linux accepte quelle que soit
  l'interface d'arrivée : chacune passe donc par un relais qui ne laisse entrer que
  l'adresse de son conteneur sur son réseau interne, le pendant des NetworkPolicy des
  pods. Un conteneur scellé qui demande NET_ADMIN ou toutes les capacités (une feature
  de l'image) est refusé. NET_RAW, que Docker donne par défaut, reste : un agent root
  peut forger ses paquets, mais une adresse usurpée ne reçoit pas les réponses, et le
  réseau interne n'a pas de sortie.
- **Un conteneur scellé joint encore les services de la machine qui écoutent sur toutes
  ses adresses** (`0.0.0.0`), par la passerelle de son réseau interne : Docker ne filtre
  pas ce qui va du conteneur vers l'hôte. Un proxy HTTP local ouvert sur toutes les
  interfaces serait une sortie. Le serveur de Solera, s'il écoute partout, y est
  joignable aussi : l'agent n'y gagne que ce que son jeton MCP lui permet déjà.
- **Dans un cluster, chaque pod scellé a sa NetworkPolicy**, qui n'ouvre que le port du
  proxy de sa session : il ne joint pas celui d'une autre. Solera vérifie, avant de
  lancer l'agent, que le pod ne joint plus le pod de Solera en direct, et refuse la
  session sinon (CNI sans NetworkPolicy, chart trop ancien, image sans outil pour le dire).
- **Un pod scellé joint encore le port des hôtes de runner** (#416). Tout ce qui tourne
  dans le pod passe par son hôte de runner, qui se connecte au serveur en WebSocket, et
  le proxy de srt ne relaie pas de WebSocket. Sa NetworkPolicy ouvre donc, à côté du
  proxy, un port du pod de Solera qui ne sert que cette connexion (7519). Le MCP et les
  passerelles de jetons n'y sont pas : ils restent sur le port des agents, fermé. Un
  agent scellé qui joint ce port n'y trouve que la route des hôtes, qui exige le jeton de
  son hôte. Ce jeton est lisible dans le pod : l'agent peut parler au serveur comme son
  propre hôte, sans sortir du réseau pour autant.
- **Le serveur n'est joignable que par ses littéraux.** Les points d'entrée de Solera (le
  MCP, la passerelle de jetons) sont dans la liste du proxy avec leur port, et refusés à
  tout autre nom : un domaine du projet dont l'agent tient le DNS ne mène pas à la
  boucle locale.
- **Le MCP de Solera reste un relais.** Ses outils (`start_session`, `run_action`, les
  actions du projet) lancent ailleurs ce que l'agent demande. Une session scellée ne s'en
  sert pas pour sortir du réseau, mais elle peut faire agir d'autres sessions.
- **La préparation sur l'hôte a tout le réseau de l'hôte, boucle locale comprise**, et
  une session neuve sur un worktree déjà écrit par un agent exécute ce qu'il y a laissé.
- **OpenCode a le registre npm**, en lecture comme en écriture : un `npm publish` avec un
  jeton que l'agent apporterait sortirait par là.
- **Le `home` privé d'une session confinée s'efface à sa fin**, mais ses transcripts
  Claude survivent. Une session non confinée du même dossier peut reprendre un
  historique que l'agent confiné a réécrit.
