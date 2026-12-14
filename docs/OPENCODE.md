# Intégration OpenCode

Solera lance un `opencode serve` par conversation et lui parle en HTTP, avec un flux
SSE (`GET /event`). Les bindings sont générés depuis l'OpenAPI que le binaire publie sur
`GET /doc`, avec **opencode 1.19.3**. Tout ce qui suit a été sondé sur cette version
(1.18.25 à l'origine, revérifié sur 1.19.0 puis 1.19.3 : l'API v1 n'a pas bougé ; la
1.19.3 ajoute seulement `reasoning_options` aux modèles de `ProviderConfig`, dont
opencode tire les variantes que l'adaptateur lit déjà).

Dans un dev container, `opencode serve` écoute sur la boucle locale **du conteneur**,
que l'hôte ne joint pas : l'environnement l'expose sur `127.0.0.1` de l'hôte par un
relais (`urlFromHost`), une connexion par `docker exec` comme pour les ports du projet.
L'image doit donc avoir un des outils de relais (socat, python3, node, bash ou nc).

Ce qui a changé sur la ligne 1.x et compte pour Solera :

- **1.19.1** : le partage de session n'existe plus (liens, commandes, import depuis une
  URL). Les routes `/session/{id}/share` restent dans l'OpenAPI mais ne servent plus ;
  Solera n'y a jamais touché et garde `share: 'disabled'` au lancement, toujours accepté.
- **1.19.2** : la 1.x ne propose plus la 2.x comme mise à jour ordinaire (ni la
  vérification de mise à jour, ni le script d'installation). Passer à OpenCode 2 reste un
  geste explicite : `/update` ou `opencode upgrade --major`.

**Ne pas lancer `opencode upgrade --major`** (ni l'offre 2.0 de `/update`) sur une
machine qui fait tourner Solera tant que l'adaptateur parle l'API v1 : OpenCode 2
(`@opencode/cli` 2.x) a retiré cette API au profit de `/api/...`, et `--major` désinstalle
la 1.x. Un garde-fou (`apps/server/src/agents/opencode/version-guard.ts`) lit
`opencode --version` avant chaque `opencode serve` et refuse une majeure ≥ 2 avec l'erreur
`opencode_unsupported_version`, plutôt que de laisser tourner une conversation muette.
Vérifié sur `@opencode/cli` 2.0.32, qui répond `opencode v2.0.32` à `--version` : son
`serve` annonce bien `server listening on ...`, mais `/session`, `/event` et `/doc`
répondent la page HTML de son application web (200), et seule `/api/...` est l'API.

## Génération d'API

Deux générations cohabitent dans le serveur d'opencode. L'adaptateur ne parle que la
première (`/session/...`, flux `GET /event`), épinglée dans `rawFormat` sous
`opencode-server@v1` :

- la seconde (`/api/session/...`, `GET /api/event`, événements `session.next.*`) n'a ni
  fork ni gestion des serveurs MCP ;
- son flux ne dit rien des sessions créées par la première : les deux ne se mélangent pas ;
- c'est la première que parlent le TUI et le SDK d'opencode.

## Ce qui se règle au lancement, et ce qui se règle au message

opencode lit ses permissions, ses serveurs MCP et ses dossiers de skills dans sa
configuration. Solera les injecte par `OPENCODE_CONFIG_CONTENT`, fusionné par-dessus
l'`opencode.json` du poste sans y écrire. En changer relance donc le serveur de la
conversation, qui reprend sa session (elles vivent dans la base d'opencode).

Sauf les serveurs MCP : leurs en-têtes et leur environnement portent des jetons, et
l'environnement d'un process se lit dans `/proc/<pid>/environ` par tout process du même
uid (#708). `OpencodeServer` les envoie en parallèle par `POST /mcp` une fois le serveur
en écoute, en mémoire seulement. `POST /instance/dispose` les oublie : ils sont renvoyés
après chaque rechargement. Un serveur injoignable passe en `failed` dans l'inventaire,
avec la raison, sans emporter les autres ni la session : opencode accepte l'envoi et
rend l'échec dans `GET /mcp` (sondé sur la 1.19.3). Un envoi qu'il refuserait en HTTP
(configuration invalide, cas non sondé) est joint à l'inventaire de la même façon. Changer de serveurs relance toujours
le serveur de la conversation.

Modèle (`fournisseur/modèle`), variante et agent primaire partent avec chaque message et
se changent à chaud.

| Réglage Solera | Chez opencode |
|---|---|
| Modifications, commandes, accès web | `permission.edit`, `.bash`, `.webfetch` : `ask`, `allow`, `deny`, ou rien (la règle du poste) |
| Dossiers ouverts à l'agent (`extraDirectories` : réglages, worktrees, prototypes, mémoire, pièces jointes) et skills | `permission.external_directory`, un motif `dossier/**` en `allow` chacun |
| Serveurs MCP du registre, serveur de Solera | `POST /mcp` après le lancement (pas `OPENCODE_CONFIG_CONTENT`), `local` ou `remote` ; `timeout: 180000` pour le serveur de Solera (voir plus bas) |
| Bibliothèque de skills | `skills.paths` ; ils apparaissent parmi les commandes en `/` |
| Consignes tenues dans SOLERA.md | `system` de chaque message ; `OPENCODE_DISABLE_PROJECT_CONFIG=1` masque `AGENTS.md` et `CLAUDE.md` du dépôt |

Sur opencode 1.19.3, un appel d'outil MCP est coupé à 60 s, le défaut du SDK MCP qu'il
emploie, sauf si `mcp.<nom>.timeout` (en ms) est réglé. Ce même réglage borne aussi la
connexion et `tools/list`, à 30 s sinon. Les outils du serveur de Solera attendent
parfois plus d'une minute (`read_conversation` avec `wait_seconds`) : Solera lui passe
180000 (`BUILTIN_MCP_TOOL_TIMEOUT_SEC`), au-dessus des 120 s du pont. Les serveurs du
registre gardent le défaut.

`OPENCODE_DISABLE_PROJECT_CONFIG` coupe aussi l'`opencode.json` et le dossier
`.opencode/` du projet : opencode n'a pas d'interrupteur plus fin. Un projet qui garde
ses consignes dans son dépôt n'est pas concerné.

Dans ce cas, opencode lit **le premier** fichier de consignes qu'il trouve, et non les
deux : `AGENTS.md`, sinon `CLAUDE.md` (« The first matching file wins »,
[opencode.ai/docs/rules](https://opencode.ai/docs/rules/), relu le 2026-11-12, non
sondé sur le binaire). Un `AGENTS.md` présent, même vide, lui cache donc `CLAUDE.md`.
Réglages › Consignes du projet le dit dans « Ce que lit chaque CLI »
(`apps/web/src/lib/instructions-readers.ts`).

## Comportements relevés

- **Port** : choisi par Solera. Avec `--port 0`, opencode reprend 4096 pendant que le
  serveur précédent s'éteint encore, et la première connexion du nouveau est coupée.
- **Mot de passe** : un par process (`OPENCODE_SERVER_PASSWORD`, utilisateur `opencode`).
- **Infléchir** : un `prompt_async` reçu pendant un tour est pris à l'étape de modèle
  suivante, sans passage par `idle`.
- **Fin de tour** : `session.idle`, envoyé deux fois. À l'interruption il précède la
  clôture des outils en cours, et les demandes de permission restent dans la liste
  d'opencode sans `permission.replied`. Le runner ne leur répond donc pas : il les
  marque réglées par opencode, puis la clôture commune des tours (`TurnGuard`) ferme
  les outils ouverts et expire les demandes, à `session.idle` ou à l'échéance du
  garde-fou si `idle` ne vient pas. Une interruption expire les demandes tout de suite.
- **Fork** : `POST /session/{id}/fork` copie les messages qui précèdent `messageID`, lui
  exclu. Sans `messageID`, tout est copié.
- **Commandes en `/`** : `POST /session/{id}/command`, qui ne répond qu'à la fin du tour.
- **Skills ajoutés en cours de route** : invisibles tant que l'instance n'est pas jetée
  (`POST /instance/dispose`). Le flux ouvert devient alors muet sans se fermer, il faut
  le rebrancher. Fait au repos seulement, un tour en cours partirait avec l'instance.
- **Sous-agents** : une session enfant par appel `task`, nommée dans les métadonnées de
  l'appel (`metadata.sessionId`). Ses événements arrivent sur le même flux.
- **Sortie d'une commande** : cumulée dans `metadata.output` de l'appel en cours.
- **Intitulé d'un appel** : `state.title`, présent à partir de l'exécution, peut changer
  sans que l'entrée change. Il part en `presentation.title` ; un état qui n'en porte pas
  (une erreur) garde le précédent. Le `bash` d'OpenCode n'a pas d'argument `description` :
  c'est ce titre qui décrit la commande. Le `name` d'un `skill` devient `skill`, comme
  chez Claude.
- **Fichiers mentionnés** : parts `file` avec une URL `file://`, qu'opencode lit
  lui-même.
- **Images collées** : parts `file` avec une URL `data:`, lue sur l'hôte. Le dossier
  des pièces jointes n'est pas visible du CLI en dev container (#338).

## Hors périmètre de la première version

Connexion des fournisseurs depuis l'interface (passer par `opencode auth login`), coût
cumulé, import des sessions commencées dans opencode, élicitations MCP.

## Vérifications

```sh
pnpm typecheck
pnpm test
pnpm opencode:types:check # compare les bindings au binaire installé
pnpm test:opencode-ui     # vrais composants, API simulée, ordinateur et mobile
```

La sonde manuelle `pnpm --filter @solera/server opencode:probe` fait un vrai tour sur
l'opencode installé, avec le modèle gratuit `opencode/big-pickle`. Elle laisse une
session dans la base d'opencode et affiche son identifiant, à supprimer avec
`opencode session delete <id>`.

La sonde manuelle `pnpm --filter @solera/server opencode:mcp-probe` vérifie les
serveurs MCP envoyés par `POST /mcp` (#722) : l'outil d'un serveur HTTP à jeton est
appelé au premier tour d'une session neuve, après un rechargement de l'instance et au
premier tour d'une session reprise ; un serveur injoignable est en `failed` ; aucun
process de la session (`opencode serve` et ses descendants) ne porte le jeton dans
`/proc/<pid>/environ`. Linux seulement. Elle supprime sa session à la fin.
`OPENCODE_BIN` désigne un autre binaire que `~/.opencode/bin/opencode`, `OPENCODE_MODEL`
un autre modèle que `opencode/big-pickle`.

Pour mettre à jour l'API : lancer `pnpm opencode:types`, relire le diff, corriger
`packages/opencode-bindings/src/index.ts` si un schéma a bougé, puis relancer la sonde.
