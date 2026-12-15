# Intégration Grok Build

Solera lance un `grok agent --no-leader stdio` par conversation et lui parle en **ACP**
(Agent Client Protocol) : du JSON-RPC sur stdio, une ligne par message, comme l'éditeur
Zed. Grok Build double l'ACP standard d'extensions `_x.ai/…`, dans les deux sens. Tout
ce qui suit a été sondé en amont, sur Sillage, sur **Grok Build 1.0.62** et lu dans ses
sources publiques (`xai-org/grok-build`, Apache-2.0, dont le dépôt public avait la 1.0.45
au moment de l'intégration). Le portage dans Solera (lot 10, 2026-10-22) n'a été joué
que contre le faux Grok des tests : aucun binaire Grok n'est installé sur la machine.
Le vrai Grok, à la version de `PREFERRED_CLI_RELEASES`, tourne depuis dans le workflow de
nuit (`cli-nightly.yml`) dès que le secret `XAI_API_KEY` est posé.

Le client ACP (`apps/server/src/agents/acp/client.ts`) est écrit à la main ; seuls les
types viennent du SDK officiel `@agentclientprotocol/sdk`. La `ClientSideConnection` du
SDK valide chaque message entrant avec son schéma zod, et rejetterait les variantes
propres à Grok au lieu de les laisser passer.

## Lancement et isolation

Le process reçoit un environnement qui coupe ce que Grok lit d'office ailleurs que dans
Solera (`apps/server/src/agents/grok/launch.ts`) :

| Variable | Pourquoi |
|---|---|
| `GROK_{CLAUDE,CURSOR}_{RULES,SKILLS,MCPS,HOOKS,AGENTS,SESSIONS}_ENABLED=0` | Grok relit la configuration de Claude Code et de Cursor. Sans ça, SOLERA.md et le serveur `solera` arrivent en double. Surtout, Grok republie dans `_x.ai/mcp/servers_updated` l'environnement des serveurs MCP du `~/.claude.json`, jetons compris. |
| `GROK_TELEMETRY_ENABLED`, `GROK_TELEMETRY_TRACE_UPLOAD`, `GROK_ERROR_REPORTING` = `false`, `GROK_STORAGE_MODE=local` | Coupés par défaut, mais des réglages distants de xAI peuvent les allumer. L'envoi des traces de session (prompts, images) en fait partie. |
| `GROK_FOLDER_TRUST=0` | En ACP, un dossier non déclaré de confiance qui porte des consignes, des serveurs MCP ou des skills voit ces fichiers ignorés en silence, faute d'invite. |
| `GROK_DISABLE_AUTOUPDATER=1` | C'est Solera qui choisit la version, comme pour les autres CLI. |

`--no-leader` donne un process à soi, sans le serveur partagé que `grok` lance pour ses
clients, et qui ignorerait `--plugin-dir`. `--disable-web-search` coupe les outils web ;
c'est une option de `grok` et non de `grok agent`, elle se place donc avant la
sous-commande.

## Ce qui se règle au lancement, et ce qui se règle à chaud

| Réglage Solera | Chez Grok | À chaud |
|---|---|---|
| Modèle, effort | `_meta.modelId` et `_meta.reasoningEffort` de `session/new`, puis `session/set_config_option` (`model`, `reasoning_effort`) | oui |
| Demander (`default`) | `yoloMode` et `autoMode` faux | oui |
| Automatique (`auto`) | `autoMode` : un classifieur tranche | oui |
| Tout autoriser (`bypassPermissions`) | `yoloMode` | oui |
| Plan (`plan`) | `session/set_mode` `plan` ; Grok soumet le plan par `_x.ai/exit_plan_mode` et repasse en `default` | oui |
| Recherche web | `--disable-web-search` | relance |
| Bibliothèque de skills | `--plugin-dir` par racine ; `_x.ai/plugins/reload` après une écriture | relance pour l'interrupteur |
| Serveurs MCP du registre, serveur de Solera | `mcpServers` de `session/new` (stdio, http, sse) ; aucun délai d'appel d'outil passé, le défaut de 1.0.62 étant de 6000 s (réglable par `_meta.mcpConfig.<nom>.toolTimeoutMs`) | relance |
| SOLERA.md, mémoire, transfert entre CLI | `_meta.rules` de `session/new`, ajouté au prompt système dans `<human_rules>` | à la création seulement |
| Mémoire, rangement de projet et de carte, décisions | Outils du serveur `solera`, listés à son lancement ; l'index de la mémoire part aussi dans `_meta.rules` | relance |
| Consignes tenues dans SOLERA.md | `_meta.agentProfile` avec `agentsMd: false` : les `AGENTS.md`/`CLAUDE.md` du dépôt sont sinon toujours lus | à la création et à la reprise |

Les permissions à chaud passent par la notification `_x.ai/yolo_mode_changed`
(`yolo_mode`, `auto_mode`), qui vise toutes les sessions du process : il n'y en a qu'une.

**Auto mode non accordé, indétectable (D15, #425).** Grok n'accuse pas réception du mode :
`autoMode` part dans le `_meta` de `session/new` ou par la notification
`_x.ai/yolo_mode_changed`, et ni la réponse de `session/new` ni aucune mise à jour ne dit
le mode retenu (seul le mode de session, `plan` ou `default`, revient par
`current_mode_update`). Là où Claude arrête une session seule dont l'init n'est pas en
`auto`, une session Grok seule ne peut donc pas refuser d'avance un auto mode que Grok
n'accorderait pas. Si Grok retombait sur ses demandes, c'est le délai de refus qui
tranche (#687, `sessions/reply-timeouts.ts`) : la première demande restée sans réponse est
refusée au bout du délai de la tâche (15 min par défaut) ou de 15 min pour une session
déléguée, et le run s'arrête.

## Comportements relevés

- **Champ `systemPrompt` de l'ACP et option `--rules`** : ignorés par `grok agent`. Seul
  `_meta.rules` passe, et seulement à la création : une reprise garde le prompt système
  enregistré avec la session (`system_prompt.txt`).
  Pour que SOLERA.md, l'index de la mémoire et le rappel des cartes suivent une relance
  comme chez les trois autres CLI, une reprise joint le texte à jour au premier message,
  dans un bloc `<human_rules_update>` qui dit remplacer celui de la création. Si Grok
  annonce un jour `sessionCapabilities.systemPrompt`, le runner le passe plutôt à
  `session/resume`.
- **Reprise** : `session/resume`, sans rejeu de l'historique. `session/load` rejouerait
  tout en `session/update`.
- **Dossiers hors du dossier de travail** : `session/resume` refuse `additionalDirectories`,
  et `session/new` ne le lit pas ; Grok n'annonce pas `sessionCapabilities.additionalDirectories`.
  Les fichiers hors du dossier passent donc par une permission. Le runner envoie les
  dossiers communs (`extraDirectories`) dès que la capacité est annoncée.
- **Notifications précoces** : les commandes en `/` et l'état des serveurs MCP arrivent
  avant la réponse à `session/new`. Le runner les garde et les rejoue.
- **Texte et réflexion** : en morceaux, sans identifiant de message.
- **Outils** : le nom fiable est `_meta["x.ai/tool"].name` (`read_file`, `search_replace`,
  `write`, `run_terminal_command`, `grep`, `list_dir`, `todo_write`, `spawn_subagent`…),
  ramené aux noms du journal (`Read`, `Edit`, `Write`, `Bash`…). Le `title` de l'ACP est
  une phrase qui change d'une mise à jour à l'autre. Les outils MCP ne sont pas exposés
  un par un : le modèle les cherche (`search_tool`) puis les appelle par `use_tool`, avec
  `serveur__outil` pour nom.
- **Mises à jour partielles d'un appel** : chaque `tool_call_update` ne porte que ce qui
  change, et un champ absent ou nul laisse l'existant. Le `name` d'ACP, quand il vient,
  passe avant `_meta` ; l'entrée d'un `use_tool` peut n'arriver qu'après le départ, et
  préciser alors le nom de l'outil MCP. Le `title` et les `locations` sont gardés à part,
  en `presentation` (intitulé, fichiers), jamais mêlés aux arguments. Le contenu et le
  `rawOutput` reçus avant une clôture qui n'en porte pas restent la sortie de l'appel, et
  une clôture répétée n'ouvre pas un second appel.
- **Sortie d'une commande** : cumulée dans `rawOutput.output`, en octets.
- **Éditions** : blocs `diff` (`path`, `oldText`, `newText`). Pour `search_replace`, ce
  sont les extraits remplacés, pas les fichiers entiers : le diff affiché est partiel.
- **Permission** : `session/request_permission` propose `allow-once`,
  `allow-edits-session`, `always-allow`, `reject-once`… Grok lit la réponse par son
  genre (`allow_once`, `allow_always`, `reject_once`). Solera ne répond jamais
  `allow_always`, qui peut devenir une règle permanente dans `~/.grok` pour tous les
  projets : un accord « pour la session » est tenu par Solera (l'outil, et pour une
  commande la commande exacte), qui répond `allow_once` aux appels semblables. Sans
  `allow_once` proposé, l'accord devient un refus. **Un refus clôt le tour entier**
  (`cancelled`, catégorie `PermissionRejected`), journalisé en `permission_denied`.
- **Questions** : requête `_x.ai/ask_user_question`, réponses rangées par intitulé de
  question. L'outil est actif par défaut.
- **Élicitations MCP** : requête `_x.ai/mcp/elicit` (formulaire ou URL), close par
  `_x.ai/mcp/elicit_complete`.
- **Infléchir** : `_x.ai/interject`, pris au prochain point sûr du tour. Un second
  `session/prompt` pendant un tour attend dans la file de Grok.
- **Interrompre** : `session/cancel`. Le `session/prompt` en cours répond `cancelled`.
- **Compaction** : `_x.ai/compact_conversation`, fin annoncée par `auto_compact_completed`
  (tailles avant et après) sous `_x.ai/session_notification`.
- **Fork** : `_x.ai/session/fork` avec `targetPromptIndex`, le rang du dernier prompt à
  garder (à partir de zéro). Chaque tour de Solera en est un.
- **Consommation** : dans le `_meta.usage` de la réponse au `session/prompt`. `inputTokens`
  y compte le cache ; `costUsdTicks` vaut un dix-milliardième de dollar. La taille du
  contexte voyage dans le `_meta.totalTokens` de chaque `session/update`.
- **Images** : Grok annonce `image: false` mais lit les blocs image que son TUI lui
  envoie. Les fichiers mentionnés partent en liens `file://`, développés comme un `@chemin`.
- **Catalogue** : la réponse à `initialize` porte les modèles du compte connecté
  (`_meta.modelState`) et les commandes intégrées, sans ouvrir de session.

## Connexion, comptes et consommation

La connexion du CLI : `grok login --device-auth` sur la machine qui fait tourner Solera
(abonnement SuperGrok ou X Premium), ou `XAI_API_KEY`. Les identifiants vont dans
`~/.grok/auth.json`. Elle ne porte plus de session (#147) : une conversation Grok part
toujours sur un compte de Solera, et sans compte connecté le lancement est refusé.

Les comptes se déclarent dans **Réglages › Comptes Grok**, sur le modèle
des comptes Codex : un `GROK_HOME` par compte sous `<données>/grok-accounts/<id>`, sans
aucun lien vers le home de l'utilisateur (ADR 0001). Solera y recopie à chaque lancement
`config.toml` sans ce qui peut porter un secret, `rules/` et `skills/` ; la connexion, ses
caches et la mémoire (`memory-v2/`) restent ceux du compte. Pour changer de compte ou
forker, Solera recopie le dossier de la session (`sessions/<dossier encodé>/<id>/`) depuis
le home qui en a la dernière version, et le fork tourne dans le home du compte. Cette
reprise par copie n'a pas été sondée avec un compte connecté. Un fil qui ne choisit
aucun compte part sur le premier compte connecté, comme chez Claude. La
connexion passe par `grok login --device-auth` lancé dans ce home (Solera lit l'URL et le
code sur sa sortie), ou par la méthode ACP `xai.api_key`, qui accepte la clé passée par
`XAI_API_KEY`. Les sources de Grok l'écrivent alors dans l'`auth.json` du home ; 1.0.62 ne
le fait plus pour une clé reçue par variable, et Solera l'y écrit lui-même, sous la même
forme. La déconnexion joue `grok logout` puis retire cet `auth.json`.

### Clé masquée (D12, #679)

Confinée, masquage de Grok allumé dans Réglages › Agents, une session d'un compte à clé
d'API part sur le home masqué du compte (`<données>/grok-accounts/_masque/<id>`). Son
`auth.json` ne porte qu'une sentinelle (`xai-solera-sentinel-…`), la même pour toutes les
sessions du compte, et le home du compte n'est pas monté. La vraie clé passe par
`SOLERA_GROK_API_KEY`, que le masquage remplace par la sentinelle et que Grok ignore ;
`GROK_XAI_API_BASE_URL` reçoit l'URL de la passerelle suivie de `/v1`. Les sessions passent
d'un home à l'autre par copie, comme d'un compte à l'autre ; la mémoire reste propre à
chaque home. Un compte connecté par grok.com rafraîchit son jeton : sa session est
refusée (`credential_masking_refreshing_account`). Grok relit son `auth.json` à chaud :
Solera garde la sentinelle d'un lancement à l'autre et ne fait que retirer ce que l'agent
y aurait ajouté, pour ne pas couper les sessions déjà lancées.

Sondé sur 1.0.62, avec une clé factice, un proxy qui note les hôtes joints et une fausse
API sur la boucle locale :

- Avec `XAI_API_KEY`, Grok ne joint que `api.x.ai` : `GET /v1/api-key`, `GET /v1/models`,
  puis l'inférence et le titre de session par `POST /v1/responses`, en
  `Authorization: Bearer`. Aucun WebSocket.
- `GROK_XAI_API_BASE_URL=<url>/v1` y mène toutes ces requêtes, plus un `GET /` sans
  identifiant, à l'origine de l'URL et non sous son chemin, et plus rien ne part vers
  `api.x.ai`. Un 404 ne l'arrête pas : les passerelles de jetons ne relaient pas la racine,
  et dans un pod ce `GET /` tombe sur le 404 du port des agents (#748). `GROK_MODELS_BASE_URL` ne suffit pas :
  le titre part encore vers `api.x.ai`, et l'inférence passe en `/chat/completions`.
- `auth.json` est une table par émetteur. Une clé d'API s'y range sous `xai::api_key` :
  `{"key": "xai-…", "auth_mode": "api_key", "create_time": "…", "user_id": ""}`, que Grok
  lit sans `XAI_API_KEY`. Une connexion se range sous le nom de son émetteur
  (`https://auth.x.ai::<client>`), avec un `refresh_token`, et passe devant la clé comme
  devant `XAI_API_KEY` : seul un `auth.json` qui ne porte que `xai::api_key` vaut compte à
  clé.
- La passerelle parle HTTP sur la boucle locale et relaie en HTTPS vérifié : Grok n'a pas
  de certificat d'autorité à accepter. Le spike #405 avait vu qu'il ne prend celui d'un
  proxy qui termine TLS que par `SSL_CERT_FILE` ; le masquage n'en a pas besoin.

L'essai de nuit joue Grok une seconde fois clé masquée (`grok (clé masquée)` de
`pnpm cli:live grok`), avec `XAI_API_KEY`.

La jauge vient de l'extension `_x.ai/billing` (`creditUsagePercent`, `currentPeriod`,
`onDemandCap`/`onDemandUsed`, `prepaidBalance`, `subscription_tier`), lue sur un process
jetable, pour la connexion du CLI comme pour chaque compte.

## Hors périmètre

Fil des sous-agents (leurs `session/update` arrivent sous l'identifiant de leur propre
session), travaux de fond, import des sessions commencées dans le TUI.

## Vérifications

```sh
pnpm typecheck
pnpm test                 # dont test/grok-*.test.ts, sur un faux Grok (test/fixtures/grok-agent.mjs)
pnpm test:grok-ui         # rendu d'un fil Grok : outils, MCP, permission, question, plan
pnpm test:grok-accounts-ui # comptes Grok : connexion, choix du compte, jauge, déconnexion
```

Pour un essai réel : un serveur Solera jetable (`SOLERA_DATA_DIR`, `SOLERA_PORT`
libre, `SOLERA_CONFIG` qui pointe `[agents.grok] binary` sur le binaire voulu), puis
une conversation Grok depuis l'interface.
