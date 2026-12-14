# Spike #405 — les quatre CLI sous srt avec une config `sealed`

Carte #405, jalon #396 (D10, D12). Essais faits les 11 et 14 décembre 2026 dans le pod k3s
de Solera (`tipaq-server`, Debian 12, noyau 6.8, uid 1000, aucune capacité,
`NoNewPrivs=1`, profil AppArmor `cri-containerd.apparmor.d`), avec
`@anthropic-ai/sandbox-runtime` **0.0.83**. Aucun vrai secret n'apparaît ici : les
clients ne tenaient qu'une sentinelle (`srt-sentinel-not-a-secret`), et l'injection sur
TLS a été prouvée avec une valeur factice.

## En bref

| CLI | Version | Démarre | API du modèle par le proxy | MCP de Solera par le proxy | Arrêt |
| --- | --- | --- | --- | --- | --- |
| Claude | 2.1.301 | oui | oui (TLS terminé, la sentinelle arrive à l'API, 401 attendu) | oui, jeton injecté par le proxy | propre (code 0, erreur d'API rendue en JSON) |
| Codex | 0.177.1 | oui | oui en HTTPS ; **le WebSocket Responses échoue**, Codex retombe en HTTPS après 5 essais | oui, jeton injecté | propre (code 1 sur le 401) |
| OpenCode | 1.19.6 | oui | voir [OpenCode](#opencode) | oui (`opencode mcp list` : `connected`) | voir plus bas |
| Grok | 1.0.62 | voir [Grok](#grok) | | | |

Ce qui est tranché :

1. **bwrap ne tourne pas dans le pod k3s** : le moteur sandbox de srt (Linux = bubblewrap)
   y est impossible sans changer le profil AppArmor du pod. Sur un hôte (WSL, Linux, macOS)
   rien ne l'empêche, mais ce spike n'a pas pu le vérifier depuis le pod.
2. **La moitié réseau de `sealed` marche pour les quatre CLI sans bwrap** : `srt proxy`
   avec un *décideur* externe (le rôle que tiendra Solera ou le runner) voit chaque requête
   en clair — méthode, hôte, port, **chemin**, en-têtes — et y injecte le jeton.
3. **Le MCP de Solera passe par le proxy, limité au seul chemin `/api/v1/mcp`** : pas
   besoin d'un port dédié pour filtrer (#604). Un port dédié reste souhaitable pour une
   autre raison, voir [Décision MCP](#décision-mcp-604).
4. **Le jeton MCP et les jetons de compte peuvent rester hors de l'agent** (#605) : le
   client tient une sentinelle, le proxy la remplace à la sortie, sur HTTP clair vers le
   MCP comme sur TLS vers l'API.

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

## 1. Le sandbox complet (bwrap) dans le pod : impossible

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

## 2. Le proxy : `srt proxy` et un décideur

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
| Grok | idem | voir [Grok](#grok) |

## 3. Le MCP de Solera par le proxy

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

Les quatre CLI joignent le MCP en HTTP streamable par le proxy : Claude et Codex font
leurs `POST` (initialize, initialized, tools/list), OpenCode aussi plus le `GET` du flux
SSE. Tous présentent la sentinelle, le proxy la remplace.

## 4. Claude

Lancé en `-p --output-format json`, `HOME` neuf, `CLAUDE_CODE_OAUTH_TOKEN=<sentinelle>`,
`--mcp-config` vers le MCP avec `Authorization: Bearer <sentinelle>`. Requêtes vues par le
décideur :

```
GET  api.anthropic.com /api/claude_code/settings        auth: sentinelle
GET  api.anthropic.com /api/claude_code/policy_limits   auth: sentinelle
POST api.anthropic.com /api/eval/sdk-…                  auth: sentinelle
POST 127.0.0.1:7517    /api/v1/mcp  (×2)                auth: sentinelle → injecté
GET  api.anthropic.com /api/claude_cli/bootstrap        auth: sentinelle
GET  api.anthropic.com /mcp-registry/v0/servers         auth: aucune
POST api.anthropic.com /v1/messages (×2)                auth: sentinelle
POST api.anthropic.com /api/event_logging/v2/batch      auth: aucune
```

Claude démarre, suit le proxy jusque pour `127.0.0.1`, fait confiance à la CA, joint le
MCP, et s'arrête proprement sur l'erreur d'API (`terminal_reason: api_error`). Seul
`api.anthropic.com` est nécessaire.

## 5. Codex

`codex exec`, `CODEX_HOME` neuf, `CODEX_API_KEY=<sentinelle>` (`OPENAI_API_KEY` ne suffit
pas : « Not logged in »), MCP par `-c mcp_servers.solera.url=…` et
`bearer_token_env_var`. Hôtes vus : `api.openai.com` (`/v1/responses`), `chatgpt.com`
(`/backend-api/codex/models`, `/backend-api/plugins/export/curated`), `ab.chatgpt.com`
(`/otlp/v1/metrics`), et le MCP (3 `POST`, injectés).

**Le WebSocket Responses ne passe pas** : 5 essais en échec (« peer closed connection
without sending TLS close_notify »), puis Codex retombe en HTTPS et finit sur le 401
attendu. Le décideur ne voit jamais la requête d'upgrade : c'est le proxy qui ne relaie
pas un WebSocket dans un tunnel terminé. Coût : une dizaine de secondes au premier tour.
À régler dans la config de Codex que Solera écrit (désactiver le transport WebSocket)
plutôt que dans le proxy. Codex avertit aussi qu'il ne crée pas ses binaires d'aide quand
`CODEX_HOME` est sous `/tmp`.

## OpenCode

_En cours._

## Grok

_En cours._

## Décision MCP (#604)

_En cours._

## Credential masking (#605)

_En cours._

## Ce que srt protège par défaut, et ce qu'il faudra ajouter

_En cours._
