# Spike #405 — les quatre CLI sous srt avec une config `sealed`

Carte #405, jalon #396 (D10, D12). Essais faits les 11 et 14 décembre 2026 dans le pod k3s
de Solera (`tipaq-server`, Debian 12, noyau 6.8, uid 1000, aucune capacité,
`NoNewPrivs=1`, profil AppArmor `cri-containerd.apparmor.d`), avec
`@anthropic-ai/sandbox-runtime` **0.0.83**. Aucun vrai secret n'apparaît ici : les
clients ne tenaient qu'une sentinelle (`srt-sentinel-not-a-secret`), et l'injection sur
TLS a été prouvée avec une valeur factice.

## En bref

| CLI | Version | Démarre | Hôte de l'API joint par le proxy, sentinelle transmise | MCP de Solera par le proxy | Arrêt |
| --- | --- | --- | --- | --- | --- |
| Claude | 2.1.301 | oui | oui (TLS terminé, 401 sur la sentinelle) | oui, jeton injecté par le proxy | propre, en 4 à 6 s (code 1, erreur d'API rendue en JSON) |
| Codex | 0.177.1 | oui | oui en HTTPS (401 sur la sentinelle) ; **le WebSocket Responses échoue**, Codex retombe en HTTPS après 5 essais | oui, jeton injecté | propre (code 1 sur le 401) |
| OpenCode | 1.19.6 | oui | hôte joint, mais **pas de sentinelle** (clé publique du palier gratuit) ; ce palier répond 429 par le proxy et pas en direct (cause non trouvée) | oui (`opencode mcp list` : `connected`) | **non** : après le 429, ignore SIGINT et SIGTERM, il faut SIGKILL |
| Grok | 1.0.62 | oui | oui (la sentinelle arrive à `api.x.ai`, refusée : « Not signed in ») | oui (`grok mcp doctor` : handshake OK, 33 outils) | propre, en 2 s |

Aucun CLI n'a obtenu de réponse du modèle par le proxy : pas de compte pour Codex,
OpenCode et Grok, et le vrai jeton de Claude n'a pas été utilisé (voir
[masking](#credential-masking-605)). « Joint » veut dire : l'hôte est atteint, TLS terminé
par le proxy, et l'API répond à la requête authentifiée par la sentinelle. « Arrêt » veut
dire : le CLI sort de lui-même après l'erreur d'API ; l'arrêt par SIGTERM en plein tour
n'a été essayé que pour OpenCode.

Ce qui est tranché :

1. **bwrap ne tourne pas dans le pod k3s** : le moteur sandbox de srt sur Linux
   (bubblewrap) y est impossible sans changer le profil AppArmor du pod. Sur un hôte Linux
   ou WSL (bubblewrap) et sur macOS (Seatbelt), rien ne l'empêche a priori, mais ce spike
   n'a pas pu le vérifier depuis le pod.
2. **Le proxy de `sealed` fonctionne avec les quatre CLI, sans bwrap** (aux réserves près
   de Codex et d'OpenCode, plus bas) : `srt proxy` avec un *décideur* externe (le rôle que
   tiendra Solera ou le runner) voit chaque requête en clair — méthode, hôte, port,
   **chemin**, en-têtes — et y injecte le jeton. Le proxy seul n'est pas `sealed` : rien
   n'oblige un client à l'emprunter. Il faut que le réseau soit contraint ailleurs — bwrap
   ou Seatbelt sur un hôte, pod de session séparé et NetworkPolicy dans le cluster.
3. **Le MCP de Solera passe par le proxy, limité au seul chemin `/api/v1/mcp`** : pas
   besoin d'un port dédié (#604), à condition que l'agent ne partage pas la pile réseau du
   serveur, voir [Décision MCP](#décision-mcp-604).
4. **Le jeton MCP peut rester hors de l'agent, et le mécanisme vaut pour les jetons de
   compte** (#605) : le client tient une sentinelle, le proxy la remplace à la sortie, sur
   HTTP clair vers le MCP (essayé avec un vrai jeton) comme sur TLS (essayé avec une valeur
   factice). Restent à faire : l'essai avec le vrai jeton de Claude, et le mode natif de srt
   (`credentials.envVars`). Condition : le décideur (qui tient le vrai jeton) tourne sous
   un autre uid, dans un autre pod ou hors du sandbox ; sinon l'agent lit le jeton dans
   `/proc/<pid>/environ` du décideur. Les comptes à rafraîchissement ne se masquent pas
   (inférence, voir plus bas).

## Installation de srt dans le pod

- `npm install @anthropic-ai/sandbox-runtime` dans un répertoire à part (jamais dans un
  chemin inscriptible par l'agent : srt le dit lui-même, une copie réécrite par le
  sandbox s'exécute ensuite hors sandbox).
- srt veut sur Linux `bwrap`, `socat` et `rg` (un vrai binaire : la fonction shell `rg`
  de Claude Code ne compte pas). Le pod n'a ni sudo ni listes apt ; sans root :
  `apt-get -o Dir::State::Lists=… -o Dir::Cache=… -o Debug::NoLocking=1 update`, puis
  `download bubblewrap socat libwrap0 libnsl2 ripgrep`, `dpkg -x`, et `bwrapPath` /
  `socatPath` dans la config (socat a besoin de `LD_LIBRARY_PATH` vers `libwrap.so.0`,
  d'où un petit script qui l'enveloppe). bubblewrap de bookworm : 0.8.0.

## Le sandbox complet (bwrap) dans le pod : impossible

```
$ srt --settings base.json -- sh -c 'echo inside'
bwrap: Failed to make / slave: Permission denied
```

Même résultat avec `enableWeakerNestedSandbox: true`. La cause est sous srt :

```
$ unshare -Ur id                      → uid=0(root)          (les user namespaces passent)
$ unshare -Urm sh -c 'mount -t tmpfs none /mnt'
unshare: cannot change root filesystem propagation: Permission denied
$ cat /proc/self/attr/current         → cri-containerd.apparmor.d (enforce)
```

Le profil AppArmor par défaut de containerd refuse `mount`, même dans un user namespace.
bubblewrap ne peut donc rien monter. Pour un sandbox srt *dans* un pod, il faudrait un
profil AppArmor qui permette `mount` dans un user namespace (ou `unconfined`), ce qui
affaiblit le pod lui-même. Conséquences pour le jalon :

- **Dans le cluster, le confinement d'un agent vient du pod** (pod de session ou
  conteneur, #408, #416), avec une NetworkPolicy qui ne laisse sortir que vers le proxy ;
  srt n'y sert que de proxy (`srt proxy`), pas de sandbox.
- **Sur les hôtes (WSL, Linux, macOS), srt fait les deux**, comme le veut D10. Ce spike
  n'a pas d'hôte : l'essai bwrap sur le PC (WSL2, Ubuntu 24.04, voir la note
  `apparmor_restrict_unprivileged_userns` du README de srt) reste à faire, il conditionne
  #415.

## Le proxy : `srt proxy` et un décideur

`srt proxy` lance le seul proxy HTTP de srt, sans enfant sandboxé, pour une charge qui
tourne ailleurs. Tout passe par un décideur, un autre processus joint sur un descripteur
hérité (trames JSON préfixées par leur longueur) :

```
proxy    → décideur  {"t":"hello","proto":1}
décideur → proxy     {"t":"hello","proto":1,"allowedDomains":[…],"deniedDomains":[]}
proxy    → décideur  {"t":"req","id","method","host","port","path","query"?,"headers"?}
décideur → proxy     {"t":"verdict","id","action":"allow","cred"?,"credential"?}
                   | {"t":"verdict","id","action":"deny","status":403,"reason"?}
```

Propriétés vérifiées :

- **Fermé par défaut** : un hôte absent de la liste du `hello` est refusé avant même que
  le décideur soit consulté ; une requête sans verdict à temps est refusée.
- **TLS terminé obligatoirement** : un CONNECT qui ne peut pas être terminé est refusé
  (un `CONNECT 127.0.0.1:7517` en clair rend une erreur). Le client doit donc faire
  confiance à la CA du proxy (`--ca-fd`, paire PEM **RSA** : une clé EC est refusée,
  « OID is not RSA »).
- **Les en-têtes de credential ne se posent que par `cred`/`credential`** :
  `setHeaders` sur `authorization`, `cookie`, `x-api-key` ou `proxy-authorization` est un
  verdict invalide (« bad verdict frame », 503). Avec `cred`, le proxy **retire d'abord
  tous les en-têtes de credential envoyés par le client** (vérifié : le `cookie` du client
  disparaît), puis pose `Authorization: Bearer <credential>`.
- Injecter sur HTTP clair demande `--plaintext-header-set` (le MCP local est en clair).
- Les adresses locales ne passent que listées comme littéral IP (`127.0.0.1:7517`) :
  un nom (`localhost`) qui résout vers la boucle locale est refusé.

### Configuration des clients

Le proxy n'est qu'une adresse ; dans le pod, rien ne force un client à l'utiliser, d'où
la NetworkPolicy. Pour chaque CLI :

| CLI | Proxy | Confiance en la CA |
| --- | --- | --- |
| Claude (binaire Bun) | `HTTPS_PROXY`, `HTTP_PROXY` ; `NO_PROXY` vide pour que `127.0.0.1` passe aussi par le proxy | `NODE_EXTRA_CA_CERTS=<ca.crt>` |
| Codex (Rust) | idem | `CODEX_CA_CERTIFICATE` ou `SSL_CERT_FILE=<bundle système + ca>` |
| OpenCode (Bun) | idem | `NODE_EXTRA_CA_CERTS` |
| Grok (binaire natif) | idem | `SSL_CERT_FILE=<bundle système + ca>` seulement ; sans lui, rien ne sort et rien ne s'affiche |

## Le MCP de Solera par le proxy

Le décideur de l'essai n'autorise vers `127.0.0.1:7517` que le chemin exact
`/api/v1/mcp` :

| Requête (par le proxy) | Résultat |
| --- | --- |
| `POST /api/v1/mcp` (initialize) avec la sentinelle | **200**, `serverInfo: solera` (jeton réel injecté) |
| `GET /api/v1/mcp?x=1` | autorisé (la query est un champ à part) |
| `GET /api/v1/health` | 403 |
| `GET /api/v1/mcp/../projects` (`--path-as-is`) | 403 (le décideur reçoit le chemin tel qu'écrit) |
| `GET /api/v1/mcp/%2e%2e/projects` | 403 |
| `CONNECT 127.0.0.1:7517` | refusé (tunnel opaque) |
| `http://localhost:7517/api/v1/mcp` | 403 (nom vers la boucle locale) |
| `127.0.0.1:22` | 403 (hors liste) |

Les quatre CLI joignent le MCP en HTTP streamable par le proxy, la sentinelle remplacée
par le proxy : Claude (2 `POST` avant l'échec d'API), Codex (3 `POST`), OpenCode (`POST`
et `GET` du flux SSE), Grok (`grok mcp doctor` seulement, faute de session).

## Claude

Lancé en `-p --output-format json`, `HOME` neuf, `CLAUDE_CODE_OAUTH_TOKEN=<sentinelle>`,
`--mcp-config` vers le MCP avec `Authorization: Bearer <sentinelle>`. Requêtes vues par le
décideur :

```
GET  api.anthropic.com /api/claude_code/settings        auth: sentinel
GET  api.anthropic.com /api/claude_code/policy_limits   auth: sentinel
POST api.anthropic.com /api/eval/sdk-…                  auth: sentinel
POST 127.0.0.1:7517    /api/v1/mcp  (×2)                auth: sentinel → injected
GET  api.anthropic.com /api/claude_cli/bootstrap        auth: sentinel
GET  api.anthropic.com /mcp-registry/v0/servers         auth: absent
POST api.anthropic.com /v1/messages (×2)                auth: sentinel
POST api.anthropic.com /api/event_logging/v2/batch      auth: absent
```

Claude démarre, suit le proxy jusque pour `127.0.0.1`, fait confiance à la CA, joint le
MCP, et s'arrête proprement sur l'erreur d'API (`terminal_reason: api_error`). Seul
`api.anthropic.com` est nécessaire.

## Codex

`codex exec`, `CODEX_HOME` neuf, `CODEX_API_KEY=<sentinelle>` (`OPENAI_API_KEY` ne suffit
pas : « Not logged in »), MCP par `-c mcp_servers.solera.url=…` et
`bearer_token_env_var`. Hôtes vus : `api.openai.com` (`/v1/responses`), `chatgpt.com`
(`/backend-api/codex/models`, `/backend-api/plugins/export/curated`), `ab.chatgpt.com`
(`/otlp/v1/metrics`), et le MCP (3 `POST`, injectés).

**Le WebSocket Responses ne passe pas** : 5 essais en échec (« peer closed connection
without sending TLS close_notify »), puis Codex retombe en HTTPS et finit sur le 401
attendu. Le décideur ne voit jamais la requête d'upgrade : le proxy ne relaie
vraisemblablement pas un WebSocket dans un tunnel terminé (hypothèse, non creusée). Coût : une dizaine de secondes au premier tour.
À régler sans doute dans la config de Codex que Solera écrit (désactiver le transport
WebSocket) plutôt que dans le proxy ; pas essayé. Codex avertit aussi qu'il ne crée pas ses binaires d'aide quand
`CODEX_HOME` est sous `/tmp`.

## OpenCode

Pas de compte : l'essai passe par le palier gratuit d'OpenCode (`opencode.ai`, modèle
`big-pickle`), MCP par `OPENCODE_CONFIG_CONTENT` (`type: remote`, en-tête
`Authorization` à la sentinelle).

- **MCP** : `opencode mcp list` rend `✓ solera connected` ; `opencode run` fait ses
  `POST` et le `GET` du flux SSE sur `/api/v1/mcp`, tous injectés.
- **Hôtes** : `opencode.ai` (`/inference/openai/v1/chat/completions`),
  `models.opencode.ai` (catalogue ; refusé dans le premier essai, OpenCode continue sans),
  et **`registry.npmjs.org`** : au démarrage, OpenCode installe ses paquets
  (`@opencode-ai/plugin`, `@opencode-ai/sdk`, `zod`, `effect`…), 78 requêtes dans un home
  neuf. En `sealed`, il faut soit autoriser le registre pendant une phase de préparation
  (#412), soit livrer ces paquets dans la toolchain.
- **Le palier gratuit répond 429 par le proxy** (« Free usage limit reached ») alors que
  le même `opencode run`, lancé juste après sans proxy, répond « Bonjour ! ». Les
  en-têtes vus par le décideur sont ceux d'OpenCode (`x-opencode-client`,
  `x-opencode-project`, `x-opencode-session`…) ; ce n'est pas IPv6 contre IPv4. Cause
  non trouvée, temps limité : à revoir avec un vrai compte de fournisseur, que les
  sessions de Solera utilisent de toute façon.
- **Arrêt** : après ce 429, OpenCode réessaie puis reste en vie sans rien faire, et
  **ignore SIGINT et SIGTERM** ; seul SIGKILL l'arrête. En direct, il n'a pas rencontré
  de 429 : on ne sait donc pas si c'est OpenCode face à une erreur d'API ou le proxy.
  Dans les deux cas, le runner doit finir par SIGKILL après un délai.

## Grok

**Pas de compte** (`~/.grok/auth.json` absent ; Grok refuse d'ouvrir une session sans
connexion). Ce qui a pu être vérifié :

- **MCP** : `grok mcp add solera http://127.0.0.1:7517/api/v1/mcp -H 'Authorization:
  Bearer <sentinelle>'` dans un `GROK_HOME` neuf, puis `grok mcp doctor` : `handshake OK
  (protocol 2026-07-28)`, `33 tools discovered`, jeton injecté par le proxy.
- **API** : `grok -p … --output-format json` avec `XAI_API_KEY=<sentinelle>` :
  `GET api.x.ai/v1/models` (×2) et `GET api.x.ai/v1/api-key`, sentinelle présente,
  refusée ; Grok rend `Not signed in` et sort en 2 s. Le masking d'une clé xAI passerait
  donc par le même chemin (en-tête `Authorization` vers `api.x.ai`).
- **CA** : seul `SSL_CERT_FILE` compte ; avec `NODE_EXTRA_CA_CERTS` seul, aucune requête
  ne sort et Grok n'affiche rien jusqu'au délai.

## Décision MCP (#604)

**Le MCP local passe par le proxy, filtré au chemin près ; pas de port dédié pour
l'instant.** Le relais par le runner vient avec #414, sans attendre de port dédié.

- Le décideur voit le chemin brut (`..` et `%2e%2e` compris) et n'autorise vers
  `host:port` de `agentUrl` que `/api/v1/mcp` (toutes méthodes : `POST`, `GET` du flux
  SSE, `DELETE` de fin de session). Le reste de l'API de Solera est refusé, et le tunnel
  opaque (`CONNECT`) aussi. Cela ne ferme l'accès à l'API que si l'agent ne peut pas
  joindre le serveur autrement que par le proxy : **pod de session séparé (#408) avec une
  NetworkPolicy, ou bwrap/Seatbelt**. Dans le pod actuel, où l'agent partage la pile
  réseau du serveur, la NetworkPolicy ne filtre pas la boucle locale et `NO_PROXY` n'est
  qu'un réglage du client : un agent joint `127.0.0.1:7517` en direct.
- L'hôte se liste en **littéral IP avec son port** (`127.0.0.1:7517`) : srt refuse un nom
  qui résout vers la boucle locale, et `srt proxy` refuse par défaut les plages privées
  (`10/8`, `172.16/12`, `192.168/16`, `100.64/10`, `fc00::/7`). Dans un pod de session,
  `agentUrl` est une adresse de service : lister son IP et son port de la même façon (un
  littéral IP en `10/8` accepté par `srt proxy` malgré ses plages refusées par défaut :
  lu dans le code, pas essayé).
- Les clients doivent envoyer `127.0.0.1` au proxy : `NO_PROXY` vide (Claude, Codex,
  OpenCode et Grok le suivent tous). Sous bwrap, de toute façon, la boucle locale du
  sandbox n'est pas celle de l'hôte : sans proxy, le MCP serait injoignable.
- Le **runner** (#414) pourra relayer le MCP et tenir le jeton à la place du serveur ;
  ce sera la même règle de décideur, sur sa propre adresse. Un port dédié au MCP sur le
  serveur n'est pas nécessaire : il n'apporterait qu'une défense de plus contre une erreur
  du décideur, à reconsidérer si le décideur grossit.

Constat en passant, à corriger indépendamment de srt : **les jetons MCP des sessions
Claude et OpenCode sont lisibles par n'importe quel processus du pod**. Claude les reçoit
dans son argv (`--mcp-config {"…":{"headers":{"Authorization":"Bearer solera_mcp_…"}}}`,
vu dans `ps`), OpenCode dans son environnement (`OPENCODE_CONFIG_CONTENT`, lisible par
`/proc/<pid>/environ`), et tous les agents tournent sous le même uid. Un agent peut ainsi
appeler le MCP au nom d'une autre session. Codex et Grok reçoivent la config par JSON-RPC
(`thread/start`, `session/new`) et n'ont pas ce problème. L'injection par le proxy le
règle (ils ne portent plus que la sentinelle) ; d'ici là, passer la config de Claude par
un fichier lisible du seul CLI.

Corrigé par #708 sans fichier (un fichier `0600` reste lisible du même uid) : Claude
reçoit ses serveurs par le canal de contrôle (`setMcpServers`, sur stdin), OpenCode par
`POST /mcp` une fois en écoute. Ni l'argv ni l'environnement du CLI ne portent plus de
jeton ; un serveur MCP stdio reçoit toujours ses secrets par son propre environnement.

## Credential masking (#605)

**Le mécanisme marche ; l'essai bout en bout avec le vrai jeton de Claude reste à faire,
avec l'accord de Tim** (la lecture du jeton d'un autre processus a été refusée, à raison,
par le garde-fou de la session).

Condition à tenir dans tous les cas : **le décideur, qui tient le vrai jeton, ne doit pas
être lisible par l'agent** — autre uid, autre pod, ou hors du sandbox. Sous le même uid
sans sandbox, l'agent lirait le jeton dans `/proc/<pid>/environ` du décideur : la faille
relevée plus haut pour les jetons MCP.

Ce qui est établi :

- **Injection sur TLS** : vers un service d'écho (`postman-echo.com/headers`), le client
  envoie `Authorization: Bearer <sentinelle>` et un `cookie` ; le service reçoit
  `Authorization: Bearer valeur-factice-injectee` et plus de cookie.
- **Injection sur HTTP clair** : vers le MCP, avec le vrai jeton de la session d'essai,
  `initialize` rend 200.
- **Claude n'a besoin que de `CLAUDE_CODE_OAUTH_TOKEN`**, et c'est déjà ce que Solera lui
  passe (un jeton de longue durée, sans rafraîchissement). Avec une sentinelle, Claude
  démarre, envoie la sentinelle dans `Authorization` sur toutes ses requêtes authentifiées
  vers `api.anthropic.com` (`/v1/messages`, `/api/claude_code/settings`,
  `/api/claude_cli/bootstrap`…), avec les mêmes en-têtes qu'un vrai jeton
  (`anthropic-beta` compris). Une sentinelle à préfixe `sk-ant-oat01-` est routée par
  l'API vers la validation OAuth (« OAuth access token is invalid ») : garder ce préfixe,
  pour que l'API traite la requête injectée comme celle d'un vrai jeton.
- **Pas de masking des comptes à rafraîchissement** (inférence, pas essayé) (`.credentials.json` OAuth de
  Claude, `auth.json` ChatGPT de Codex, Grok connecté) : la réponse d'un rafraîchissement
  porte un jeton neuf en clair dans le corps, et srt ne masque pas les réponses. D12 doit
  refuser ces comptes en `sealed` plutôt que les exposer, ou Solera rafraîchit lui-même et
  ne donne au sandbox qu'une sentinelle.
- Deux façons d'injecter, même effet :
  - **mode sandbox** (`srt` en bibliothèque) : `credentials.envVars: [{ name:
    "CLAUDE_CODE_OAUTH_TOKEN", mode: "mask", injectHosts: ["api.anthropic.com"] }]`,
    avec `network.tlsTerminate` (obligatoire, sauf `allowPlaintextInject`) ; srt fabrique
    la sentinelle et la remplace. Pas essayé ici faute de bwrap.
  - **mode proxy** (`srt proxy` + décideur) : le décideur rend
    `{"action":"allow","cred":"claude","credential":"<jeton>"}` pour
    `api.anthropic.com`. C'est ce que ce spike a essayé.
  - `credentials.files` (Linux seulement, macOS refuse la lecture à la place) masque un
    fichier entier ou, avec `extract`, les seules valeurs capturées : la piste pour un
    fichier de jeton, pas pour un compte qui se rafraîchit.
- **L'interrupteur par CLI de D12** se traduit simplement : une entrée de
  `credentials.envVars` (ou une règle du décideur) par CLI et par hôte ; sans elle, la
  session `sealed` est refusée plutôt que lancée avec le jeton en clair.

L'essai qui reste, à lancer par Tim ou avec son accord (le jeton ne passe que par
l'environnement du décideur, jamais par celui de Claude) :

```sh
SPIKE_ALLOW=api.anthropic.com SPIKE_INJECT_HOST=api.anthropic.com \
SPIKE_INJECT_VALUE="$CLAUDE_CODE_OAUTH_TOKEN" node proxy.mjs 18080 p.log &
env -i PATH=/usr/bin:/bin HOME=$(mktemp -d) HTTPS_PROXY=http://127.0.0.1:18080 NO_PROXY= \
  NODE_EXTRA_CA_CERTS=ca.crt CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-srt-sentinel-not-a-secret \
  claude -p "dis bonjour" --output-format json < /dev/null
```

Attendu : une réponse du modèle, et dans `p.log` des requêtes `auth: sentinel,
injected: true`.

## Ce que srt protège par défaut, et ce qu'il faudra ajouter

Source : README de la 0.0.83, sections « Filesystem Configuration », « Mandatory Deny
Paths (Auto-Protected Files) », « Unix Socket Restrictions » et « Platform-Specific
Dependencies » ; vérifié dans les journaux de `wrapWithSandbox` (les
montages de `/dev/null` sur les chemins protégés apparaissent avant l'échec de bwrap).

**Par défaut** :

- **Réseau** : rien ne sort ; sur Linux, le sandbox n'a pas d'interface réseau, seulement
  les sockets Unix des proxys montés dedans.
- **Écriture** : refusée partout sauf `allowWrite`, plus `/tmp/claude`, `~/.npm/_logs`
  et `~/.claude/debug`.
- **Toujours protégés en écriture**, même dans `allowWrite` : `.bashrc`,
  `.bash_profile`, `.zshrc`, `.zprofile`, `.profile`, `.gitconfig`, `.gitmodules`,
  `.ripgreprc`, `.mcp.json`, `.vscode/`, `.idea/`, `.claude/commands/`,
  `.claude/agents/`, `.git/hooks/`, `.git/config`, et le fichier `.git` d'un worktree ;
  cherchés jusqu'à 3 niveaux sous le dossier de travail (`mandatoryDenySearchDepth`), et
  posés même s'ils n'existent pas encore.
- **Sockets Unix** bloqués par seccomp ; **pas de user namespace imbriqué** (sinon les
  montages de protection se défont).

**Pas protégé par défaut, à ajouter par Solera** :

- **La lecture** : tout est lisible par défaut, `~` compris — donc `~/.ssh`, les comptes
  des CLI (`~/.claude`, `~/.codex`, `~/.grok`), et toute la donnée de Solera
  (`solera.db`, `secret.key`, les worktrees des autres sessions). Il faut
  `denyRead: ["~"]` (et le dossier de données de Solera s'il est ailleurs), puis
  `allowRead` du worktree, de la toolchain et du home privé de la session. Sur Linux, un
  `denyRead` sur un chemin qui n'existe pas encore ne cache rien.
- **Le dossier commun git d'un worktree** : srt ne protège que `.git/config` et
  `.git/hooks` *du dossier de travail*. Un worktree de Solera a son dossier commun
  ailleurs, et un commit doit y écrire. Reprendre les règles de
  `apps/server/src/environments/confined/git.ts` : écrire `objects`, `refs`, `logs` et le dossier admin du
  worktree ; jamais `config`, `hooks`, `commondir`, `gitdir`, `config.worktree`,
  `packed-refs`. Sur Linux, `denyWrite` ne prend que des chemins littéraux : les donner
  un par un.
- **Les fichiers exécutés plus tard hors sandbox** (#399) : `.claude/settings.json` et
  `.claude/hooks` (srt ne couvre que `commands/` et `agents/`), `.codex/`, `.grok/`,
  `opencode.json`, `.envrc`, `.husky/`, `.devcontainer/` (#402), les fichiers compose
  (#409), les actions du projet, les scripts de `package.json`, `Makefile`,
  `.github/workflows/`. À décider par Solera selon ce que le serveur ou l'utilisateur
  exécute ensuite.
- **L'environnement** : srt ne nettoie pas l'environnement hérité ; garder
  `confinedEnv` et `HOST_BINDINGS`.

## Suites pour le jalon

- **#412 (S1, `sealed`)** : `srt proxy` + décideur, liste par CLI (ci-dessous), MCP
  filtré au chemin et injecté, CA de terminaison fournie par variable selon le CLI. Le
  proxy seul ne suffit que si le réseau est contraint ailleurs : dans le cluster, pod de
  session séparé (#408) et NetworkPolicy qui ne laisse sortir que vers le proxy ; sur un
  hôte, bwrap ou Seatbelt (D10), à essayer d'abord (#415).
- **#415 (runners sous srt)** : d'abord l'essai bwrap sur un hôte (WSL2 Ubuntu 24.04 :
  `kernel.apparmor_restrict_unprivileged_userns`), impossible depuis le pod. Dans le
  cluster, le confinement reste celui du pod.
- **D12 (#423)** : masking par le décideur pour `CLAUDE_CODE_OAUTH_TOKEN`, puis les clés
  d'API des autres CLI ; refus des comptes à rafraîchissement en `sealed`.
- **Codex** : désactiver le transport WebSocket dans la config écrite par Solera.
- **OpenCode** : SIGKILL après délai à l'arrêt ; ses paquets npm dans la toolchain ou en
  phase de préparation.
- **Jetons MCP lisibles** (argv de Claude, environnement d'OpenCode) : à corriger tout de
  suite, carte #708.
- srt est une préversion (0.0.x) : épingler la version, relire le changelog à chaque
  montée (le format de config et le protocole du décideur bougent).

Hôtes vus par CLI dans ces essais (liste minimale, sans télémétrie optionnelle) :

| CLI | Hôtes |
| --- | --- |
| Claude | `api.anthropic.com` |
| Codex | `api.openai.com`, `chatgpt.com`, `ab.chatgpt.com` (métriques) |
| OpenCode | `opencode.ai`, `models.opencode.ai`, `registry.npmjs.org` (au démarrage) + le fournisseur du compte |
| Grok | `api.x.ai` |

## Annexe : le décideur de l'essai

Lancé par `node proxy.mjs <port> <journal>` ; il démarre `srt proxy --listen
127.0.0.1:<port> --decider-fd 3 --ca-fd 4 --plaintext-header-set`, lui passe la paire PEM
de la CA (RSA), répond au `hello` avec `SPIKE_ALLOW` plus l'hôte du MCP, refuse vers le MCP
tout chemin autre que `/api/v1/mcp`, injecte `SPIKE_MCP_TOKEN` vers le MCP et
`SPIKE_INJECT_VALUE` vers `SPIKE_INJECT_HOST` par `cred`/`credential`, et journalise
chaque requête (méthode, cible, chemin, et si l'en-tête d'autorisation est absent, la
sentinelle ou autre chose ; jamais une valeur). Le protocole est décrit en tête de
`dist/sandbox/decider-client.d.ts` du paquet. Les chemins `/tmp/spike405/…` sont ceux de
l'essai.

```js
// Spike #405 : `srt proxy` + un décideur qui joue le rôle de Solera.
// node proxy.mjs <port> <log.jsonl>
// Env : SPIKE_ALLOW (liste séparée par des virgules), SPIKE_MCP (host:port du MCP),
//       SPIKE_MCP_TOKEN (jeton injecté vers le MCP), SPIKE_INJECT_HOST + SPIKE_INJECT_VALUE
//       (valeur injectée vers cet hôte). Les valeurs ne sont jamais journalisées.
import { spawn } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'

const [port, logFile] = process.argv.slice(2)
const allow = (process.env.SPIKE_ALLOW || '').split(',').filter(Boolean)
const mcp = process.env.SPIKE_MCP || '127.0.0.1:7517'
if (!allow.includes(mcp)) allow.push(mcp)
const SENTINEL = 'srt-sentinel-not-a-secret'

const log = (o) => appendFileSync(logFile, JSON.stringify({ at: Date.now(), ...o }) + '\n')
const frame = (o) => {
  const b = Buffer.from(JSON.stringify(o))
  const h = Buffer.alloc(4)
  h.writeUInt32BE(b.length)
  return Buffer.concat([h, b])
}

const srt = spawn(
  '/tmp/spike405/srt/node_modules/.bin/srt',
  ['proxy', '--listen', `127.0.0.1:${port}`, '--decider-fd', '3', '--ca-fd', '4', '--plaintext-header-set'],
  { stdio: ['ignore', 'inherit', 'inherit', 'pipe', 'pipe'] },
)
const decider = srt.stdio[3]
srt.stdio[4].end(readFileSync('/tmp/spike405/ca/ca.key', 'utf8') + readFileSync('/tmp/spike405/ca/ca.crt', 'utf8'))

const authKind = (h) => {
  const v = h?.authorization?.[0] || h?.['x-api-key']?.[0] || ''
  if (!v) return 'absent'
  return v.includes(SENTINEL) ? 'sentinel' : 'other'
}

function decide(req) {
  const target = `${req.host}:${req.port}`
  const base = { method: req.method, target, path: req.path, auth: authKind(req.headers), ...(process.env.SPIKE_LOG_HEADERS ? { headers: Object.keys(req.headers || {}) } : {}) }
  if (target === mcp) {
    if (req.path !== '/api/v1/mcp') return { v: { action: 'deny', status: 403, reason: 'only /api/v1/mcp' }, ...base }
    const tok = process.env.SPIKE_MCP_TOKEN
    return { v: tok ? { action: 'allow', cred: 'solera-mcp', credential: tok } : { action: 'allow' }, injected: !!tok, ...base }
  }
  if (req.host === process.env.SPIKE_INJECT_HOST && process.env.SPIKE_INJECT_VALUE) {
    return { v: { action: 'allow', cred: 'account', credential: process.env.SPIKE_INJECT_VALUE }, injected: true, ...base }
  }
  return { v: { action: 'allow' }, ...base }
}

let buf = Buffer.alloc(0)
decider.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk])
  while (buf.length >= 4) {
    const n = buf.readUInt32BE(0)
    if (buf.length < 4 + n) break
    const msg = JSON.parse(buf.subarray(4, 4 + n).toString('utf8'))
    buf = buf.subarray(4 + n)
    if (msg.t === 'hello') {
      decider.write(frame({ t: 'hello', proto: 1, allowedDomains: allow, deniedDomains: [] }))
      log({ ev: 'hello', allow })
    } else if (msg.t === 'req') {
      const { v, ...rest } = decide(msg)
      decider.write(frame({ t: 'verdict', id: msg.id, ...v }))
      log({ ev: 'req', verdict: v.action, ...rest })
    }
  }
})
srt.on('exit', (code, sig) => { log({ ev: 'srt-exit', code, sig }); process.exit(0) })
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => srt.kill('SIGTERM'))
```
