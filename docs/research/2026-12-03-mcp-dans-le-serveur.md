# MCP dans le serveur : ce que disent la spec, les SDK et les éditeurs

**Question** (carte #356) : faut-il garder le pont actuel (un process `solera-mcp.mjs` par
session MCP, relais JSON-RPC en stdio, écritures via `agent_requests` relues toutes les
500 ms) ou implémenter les outils dans le serveur Fastify, derrière la même route
`POST /api/v1/mcp`, en appelant les services métier ?

**Date** : 2026-12-03. Sources lues ce jour (spec, dépôts officiels, docs éditeurs, code).

## Résumé

1. La spec courante est **2026-07-28** (publiée le 2026-07-28) : MCP devient **sans état**.
   Plus d'`initialize`, plus de `Mcp-Session-Id`, plus de flux GET ; chaque requête porte
   sa version et ses capacités dans `_meta` (SEP-2567, SEP-2575). C'est vérifié.
2. Le SDK TypeScript **v2** (`@modelcontextprotocol/server` 2.4.0) sert ce modèle avec
   `createMcpHandler(factory)` : une instance de serveur **par requête HTTP**, rien gardé
   entre deux requêtes. Il fournit un adaptateur Fastify officiel. Les clients 2025 (avec
   `initialize`) sont servis par défaut, sans état, avec la même factory.
3. GitHub et Sentry font la même chose : une instance de serveur MCP par requête, dans le
   process du service, posée comme une **couche mince** sur leur API. Aucun des deux ne lance
   un process par client.
4. Côté hôtes : Claude Code négocie 2026-07-28 par défaut. **Codex reste par défaut en
   2025-06-18 avec `initialize`** (le mode 2026 est un drapeau « en développement »).
   OpenCode (branche `dev`) et Grok Build gèrent les deux époques. Solera doit donc encore
   servir les clients legacy.
5. Sécurité : la spec demande un jeton vérifié **à chaque requête**, émis pour ce serveur.
   Un identifiant d'état ne doit jamais tenir lieu d'authentification. La portée se
   déduit du jeton, pas d'une session.

---

## 1. Spécification MCP : transports et sessions

**Vérifié dans la source :**

- La version courante est `2026-07-28`. Un `_meta.io.modelcontextprotocol/protocolVersion`
  accompagne chaque requête, et le serveur accepte ou rejette chaque requête
  indépendamment. Sur HTTP, l'en-tête `MCP-Protocol-Version` porte la même valeur. —
  [Versioning](https://modelcontextprotocol.io/specification/versioning)
- Publication le 28 juillet 2026, d'après le billet officiel : « MCP is transforming from a
  bidirectional stateful protocol into a request/response stateless protocol ». Les quatre
  SDK Tier 1 (TS, Python, Go, C#) la parlent dès ce jour. —
  [Blog MCP, The 2026-07-28 Specification](https://blog.modelcontextprotocol.io/posts/2026-07-28/)
- Le changelog de la révision liste ces changements —
  [Key Changes 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/changelog) :
  - **SEP-2567** : suppression des sessions de protocole et de l'en-tête `Mcp-Session-Id`.
    `tools/list` ne varie plus par connexion. L'état entre appels passe par des
    « handles » émis par le serveur et rendus comme arguments d'outil.
    ([PR #2567](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/2567))
  - **SEP-2575** : suppression d'`initialize`/`notifications/initialized`. Chaque requête
    porte `protocolVersion` et `clientCapabilities` dans `_meta`. Un nouvel RPC
    `server/discover` est **obligatoire** côté serveur. `ping` et `logging/setLevel`
    disparaissent, ainsi que la reprise SSE (`Last-Event-ID`). Le GET et
    `resources/subscribe` sont remplacés par `subscriptions/listen`.
    ([PR #2575](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/2575))
  - **SEP-2322** (MRTR) : le serveur ne lance plus de requêtes vers le client
    (élicitation, sampling). Il rend un `InputRequiredResult` et le client rejoue la
    requête avec `inputResponses`. Toute réponse porte désormais `resultType`.
  - **SEP-2243** : les en-têtes `Mcp-Method` et `Mcp-Name` deviennent obligatoires sur
    chaque POST. `x-mcp-header` recopie un paramètre d'outil dans un en-tête.
  - **SEP-2577** : Roots, Sampling et Logging sont dépréciés (au moins douze mois de
    fenêtre, SEP-2596).
- La page Streamable HTTP 2026-07-28 précise —
  [Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) :
  - Le serveur a un seul endpoint, en POST. Chaque message est un POST, et la réponse est
    soit un JSON unique, soit un flux SSE propre à cette requête.
  - **Annulation** : « Closing the SSE response stream MUST be treated by the server as
    cancellation of that request. » En HTTP, il n'y a pas de `notifications/cancelled`.
  - **Sécurité** : le serveur MUST valider `Origin` (403 sinon), SHOULD écouter sur
    localhost seulement en local, et SHOULD authentifier toutes les connexions.
  - **Compatibilité** : un serveur qui ne parle que 2026-07-28 et reçoit un ancien client
    SHOULD répondre 405 à GET et DELETE, et ignorer `Mcp-Session-Id` sans en émettre.
    Pour servir 2025-11-25, il faut implémenter aussi le comportement de cette révision.
  - La même page décrit l'ancien modèle (2025-03-26 à 2025-11-25) : session posée par le
    serveur via `Mcp-Session-Id` à l'initialisation, fermée par DELETE, flux GET, requêtes
    serveur→client sur SSE, reprise par `Last-Event-ID`.
- L'affirmation « une révision 2026 rend le protocole sans état et supprime
  `initialize` » est donc **exacte** : révision `2026-07-28`, SEP-2567 et SEP-2575.

**Incertain ou non trouvé :** la date de la release candidate. Un billet existe
([RC](https://blog.modelcontextprotocol.io/posts/2026-07-28-release-candidate/)), mais je
ne l'ai pas lu.

## 2. SDK TypeScript officiel

**Vérifié dans la source :**

- Le dépôt [modelcontextprotocol/typescript-sdk](https://github.com/modelcontextprotocol/typescript-sdk)
  a `main` en **v2**, la ligne stable qui implémente 2026-07-28. Les paquets sont
  `@modelcontextprotocol/server`, `client` et `core`, plus les adaptateurs `node`, `express`,
  **`fastify`** et `hono`. La v1 (`@modelcontextprotocol/sdk`, branche à part) reçoit des
  correctifs au moins six mois après la sortie de la v2 (2026-07-27). Dernières releases :
  `server@2.4.0` et `1.32.2`, le 2026-10-23
  ([releases](https://github.com/modelcontextprotocol/typescript-sdk/releases)).
- **Monter dans une app existante** : `createMcpHandler(factory)` renvoie
  `{ fetch, close, notify, bus }`. « The factory runs once per request », et le handler
  « holds nothing between requests ». Sous Node, `toNodeHandler(handler)` l'adapte. —
  [Serve over HTTP](https://ts.sdk.modelcontextprotocol.io/v2/serving/http.md)
- **Adaptateur Fastify officiel** : `@modelcontextprotocol/fastify` (`createMcpFastifyApp`,
  `hostHeaderValidation`, `localhostHostValidation`) —
  [README du paquet](https://github.com/modelcontextprotocol/typescript-sdk/tree/main/packages/middleware/fastify).
  Exemple de la doc ([Serve with Fastify](https://ts.sdk.modelcontextprotocol.io/v2/serving/fastify.md)) :

  ```ts
  const handler = createMcpHandler(() => {
      const server = new McpServer({ name: 'notes', version: '1.0.0' });
      server.registerTool('add-note', { description: 'Append a note', inputSchema: z.object({ text: z.string() }) },
          async ({ text }) => ({ content: [{ type: 'text', text: `Saved: ${text}` }] }));
      return server;
  });
  const node = toNodeHandler(handler);
  publicApp.all('/mcp', async (request, reply) => {
      const auth = await verifyToken(request.headers.authorization);
      return node(Object.assign(request.raw, { auth }), reply.raw, request.body);
  });
  ```

  Fastify a déjà parsé le corps : on le passe en troisième argument. Les outils lisent
  l'auth dans `ctx.http.authInfo`. La factory reçoit aussi `authInfo`. On peut donc
  **n'enregistrer que les outils permis par le jeton**. Avec `createMcpFastifyApp`, Host et
  Origin sont validés par défaut sur un bind localhost. En `0.0.0.0`, il faut
  `allowedHosts`.
- **Sans état ou avec état** : la v2 est sans état par défaut. Les sessions
  (`sessionIdGenerator` sur `NodeStreamableHTTPServerTransport`) n'existent que pour le
  transport 2025 câblé à la main. Le seul point qui traverse les nœuds est
  `subscriptions/listen`, via un `ServerEventBus`, en mémoire par défaut. —
  [Sessions, state, scaling](https://ts.sdk.modelcontextprotocol.io/v2/serving/sessions-state-scaling.md)
- **Clients legacy** : par défaut (`legacy: 'stateless'`), un `initialize` 2025 reçoit un
  `InitializeResult` d'une instance fraîche. GET et DELETE répondent 405. `legacy: 'reject'`
  rend l'endpoint « modern-only ». `isLegacyRequest` permet de router vers un déploiement
  2025 avec sessions. —
  [Legacy clients](https://ts.sdk.modelcontextprotocol.io/v2/serving/legacy-clients.md)
- **Outils** : `registerTool(name, { description, inputSchema: z.object(...) }, handler)`.
  Le schéma accepte tout Standard Schema (Zod v4, Valibot, ArkType). Des arguments refusés
  par le schéma donnent un résultat `isError: true` sans appeler le handler. —
  [Tools](https://ts.sdk.modelcontextprotocol.io/v2/servers/tools.md)
- **Annulation et progression** : le handler reçoit `ctx`. `ctx.mcpReq.signal` est un
  `AbortSignal`, abandonné sur `notifications/cancelled` **et à la fermeture de la
  connexion**. Le handler lit `ctx.mcpReq._meta.progressToken` et émet avec
  `ctx.mcpReq.notify({ method: 'notifications/progress', … })`. Le handler répond en JSON,
  et passe en SSE seulement si une notification part avant le résultat. —
  [Logging, progress, cancellation](https://ts.sdk.modelcontextprotocol.io/v2/servers/logging-progress-cancellation.md)
- **Délais** : ils sont **côté client** (`timeout`, `resetTimeoutOnProgress`,
  `maxTotalTimeout`) — [Calling](https://ts.sdk.modelcontextprotocol.io/v2/clients/calling.md).
  Côté serveur, je n'ai trouvé aucun délai d'outil intégré. Ceux qui comptent sont ceux
  des hôtes (§4 et §6).

**Non trouvé :** aucun plafond de requêtes concurrentes côté serveur dans la doc v2.
Solera aujourd'hui (`apps/server/src/mcp/solera-mcp.mjs`) écrit son JSON-RPC à la main,
sans SDK, et répond à `initialize` en `2025-06-18` par défaut.

## 3. Serveurs MCP distants d'éditeurs

**GitHub** ([github/github-mcp-server](https://github.com/github/github-mcp-server)) — vérifié dans le code :

- Le mode HTTP crée **un `mcp.Server` par requête** :
  `NewStreamableHTTPHandler(..., &mcp.StreamableHTTPOptions{ Stateless: true })`. Il
  partage un cache de schémas « when a new MCP Server is created per request in stateless
  mode ». L'inventaire des outils est construit **par requête**, d'après le jeton, les
  en-têtes (toolsets, read-only, insiders) et les drapeaux de fonctionnalité. —
  [pkg/http/handler.go](https://github.com/github/github-mcp-server/blob/main/pkg/http/handler.go)
- **Couche mince sur l'API publique** : les outils appellent REST et GraphQL via
  `go-github/v92` et `githubv4` ([go.mod](https://github.com/github/github-mcp-server/blob/main/go.mod)).
- **Toolsets** : `--toolsets`, `--tools` et `--read-only`, ce dernier passant avant tout.
  Ils servent à « reduce the context size »
  ([README](https://github.com/github/github-mcp-server#tool-configuration)). Les outils sont
  filtrés selon les scopes d'un PAT classique, ou demandent un scope à la volée en OAuth
  (403 + `WWW-Authenticate`) —
  [scope-filtering.md](https://github.com/github/github-mcp-server/blob/main/docs/scope-filtering.md).
- En 2026-07-28, `owner` et `repo` sont annotés `x-mcp-header`. Les confirmations MRTR sont
  scellées dans un état chiffré que le client garde, avec une clé partagée par les
  réplicas : il n'y a pas d'état côté serveur. —
  [streamable-http.md](https://github.com/github/github-mcp-server/blob/main/docs/streamable-http.md)
- **Incertain** : je n'ai pas vérifié que le service hébergé (`api.githubcopilot.com/mcp`)
  tourne exactement sur ce code. Le dépôt ne publie que le mode HTTP auto-hébergeable.

**Sentry** ([getsentry/sentry-mcp](https://github.com/getsentry/sentry-mcp)) — vérifié dans la doc du dépôt :

- Le README dit : « This remote MCP server acts as middleware to the upstream Sentry API ».
- Un cœur privé (`mcp-core` : client d'API, outils, `buildServer()`) est partagé entre le
  stdio et l'hébergé. Les requêtes hébergées « build independent servers », une instance par
  requête. — [docs/architecture/overview.md](https://github.com/getsentry/sentry-mcp/blob/main/docs/architecture/overview.md)
- Le service est donc à part du monolithe Sentry, mais il est fin : il appelle l'API
  publique et ne touche pas la base.

**Cloudflare Agents** — vérifié :

- `createMcpHandler` est le chemin recommandé. Il ne sert que Streamable HTTP : « The
  stateless handler has no MCP session ». L'ancien `McpAgent` est documenté comme API
  dépréciée. Les données qui doivent durer se rangent « keyed by the authenticated user
  rather than an MCP session ID ». —
  [Transport](https://developers.cloudflare.com/agents/model-context-protocol/transport/)

**Conclusion factuelle** : chez les trois, le MCP est une couche fine sur des services
ou une API existants. Ils créent une instance par requête, dans le process du service, et
aucun process par client. Je n'ai pas cherché Linear ni Stripe.

## 4. Hôtes : Claude Code et VS Code

**Claude Code** — vérifié ([MCP](https://code.claude.com/docs/en/mcp), [changelog](https://code.claude.com/docs/en/changelog)) :

- Transports : `http` (« recommended option » pour le distant, alias `streamable-http`),
  `stdio`, SSE (déprécié) et WebSocket. L'en-tête `Authorization: Bearer` se passe par
  `--header`, ou par `headersHelper` pour un jeton calculé.
- Un serveur stdio vit avec la session Claude Code : « When Claude Code disconnects a
  stdio server, for example when your session ends… » et « A stdio server's process stops
  when Claude Code exits ». Il est relancé au prochain appel d'outil s'il meurt. Un process
  Claude Code par conversation (c'est le cas dans Solera) a donc **ses propres**
  connexions MCP.
- Délais : `MCP_TIMEOUT` pour le démarrage. `MCP_TOOL_TIMEOUT` ou le champ `timeout` par
  serveur pour les outils, avec un défaut d'environ 28 h s'il n'est pas posé. Inactivité :
  5 min en HTTP et 30 min en stdio (`CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT`).
- Sorties : avertissement à 10 000 tokens et plafond par défaut de 25 000
  (`MAX_MCP_OUTPUT_TOKENS`). Une réponse HTTP de plus de 16 Mio fait échouer la requête.
- Protocole : depuis **2.1.274 (2026-09-17)**, le client MCP v2 et la négociation
  2026-07-28 sont actifs par défaut vers les serveurs HTTP directs. Le stdio suit en
  2.1.292 (2026-10-06). Opt-out : `MCP_PROTOCOL_NEGOTIATION=legacy` ou
  `MCP_SDK_GENERATION=v1`. En 2.1.302 (2026-10-16), le client tolère les serveurs 2026 sans
  `resultType`, `ttlMs` ou `cacheScope`.
- Les outils natifs (Bash, Read…) tournent dans le process Claude Code. Les serveurs MCP
  sont des connexions externes, filtrées par la recherche d'outils (active par défaut).

**VS Code** — vérifié ([MCP servers](https://code.visualstudio.com/docs/copilot/customization/mcp-servers),
[référence de configuration](https://code.visualstudio.com/docs/copilot/reference/mcp-configuration)) :

- Types `stdio`, `http` et `sse`. Le client éditeur « first tries the Streamable HTTP
  transport and falls back to SSE ». `chat.mcp.autostart` démarre les serveurs à l'envoi
  d'un message.
- Le stdio peut tourner en bac à sable (`sandboxEnabled`, règles `filesystem`/`network`,
  macOS et Linux).
- **Non trouvé** : si une instance de serveur est partagée entre conversations. Le code
  `microsoft/vscode` n'a pas été lu.

## 5. Isolation, jeton, portée par requête

**Vérifié dans la source :**

- L'autorisation est OPTIONNELLE dans MCP. Si elle est implémentée en HTTP, « authorization
  MUST be included in every HTTP request ». Le serveur « MUST validate that access tokens
  were issued specifically for them » (RFC 8707). Il doit répondre 401 sur un jeton invalide
  et 403 + `insufficient_scope` sur un scope manquant. En stdio, il « SHOULD NOT » suivre
  cette spec et lit ses identifiants dans l'environnement. —
  [Authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)
- *State Handle Hijacking* (remplace *Session Hijacking*) : « MCP servers MUST NOT treat
  possession of a state handle as authentication ». Les handles doivent être aléatoires et
  liés côté serveur à l'utilisateur, par exemple `<user_id>:<handle>`, où « the user ID is
  derived from the verified token rather than supplied by the client ». —
  [Security Best Practices](https://modelcontextprotocol.io/specification/2026-07-28/basic/security_best_practices)
- *Token passthrough* interdit : il ne faut jamais relayer le jeton du client vers une API
  aval.
- *Scope minimization* : un petit jeu de scopes au départ, puis une élévation par défi.
  Les scopes omnibus (`*`, `all`) sont à éviter, et un scope déclaré ne suffit pas sans
  contrôle côté serveur.
- *Local MCP Server Compromise* : un serveur local en HTTP SHOULD exiger un jeton ou passer
  par un socket unix ou un autre IPC restreint. Le stdio est cité comme limitant l'accès au
  seul client.
- *stdio Transport Security in Proxy Scenarios* : un proxy qui **lance des process stdio**
  à la demande est un chemin d'escalade si son jeton fuit. La spec recommande alors le bac
  à sable, la journalisation et le moindre privilège pour ces process. Ce cas décrit la
  forme actuelle du pont, même si Solera ne lance qu'un binaire fixe.

**Non trouvé :** aucune section ne traite du « serveur multi-locataire » en tant que tel.
Les éléments qui s'y rapportent sont ceux ci-dessus : jeton vérifié à chaque requête,
identité tirée du jeton, handles liés à l'utilisateur, et `cacheScope: "private"` pour
que des intermédiaires ne partagent pas des listes propres à un utilisateur
([changelog, SEP-2549](https://modelcontextprotocol.io/specification/2026-07-28/changelog)).

## 6. Codex, OpenCode, Grok Build

**Codex** — vérifié (doc et code) :

- Streamable HTTP est supporté (`url`, `bearer_token_env_var`, `http_headers`,
  `env_http_headers`), ainsi qu'OAuth (CIMD, DCR). `startup_timeout_sec` vaut 10 s par
  défaut et **`tool_timeout_sec` 60 s**. — [Codex MCP](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)
- Le client est `rmcp` 3.6.0 (SDK Rust officiel). `McpProtocolMode::Legacy` est **le
  défaut** : version préférée `2025-06-18`, cycle `Initialize`. Le mode 2026-07-28 se
  trouve derrière la fonctionnalité `mcp_2026_07_28`, au stade `UnderDevelopment` et
  désactivée par défaut. —
  [protocol_mode.rs](https://github.com/openai/codex/blob/main/codex-rs/rmcp-client/src/protocol_mode.rs),
  [features/src/lib.rs](https://github.com/openai/codex/blob/main/codex-rs/features/src/lib.rs)
- **Incertain** : c'est l'état de `main`, la release installée par Solera peut différer.

**OpenCode** (dépôt devenu [anomalyco/opencode](https://github.com/anomalyco/opencode), branche `dev`) — vérifié dans le code :

- OpenCode utilise `@modelcontextprotocol/client` 2.4.0 (SDK v2, patché) avec
  `StreamableHTTPClientTransport`. Il retient la version négociée : `true` pour 2026-07-28
  ou plus, `false` pour l'ancien `initialize`. Les connexions partagées n'existent qu'en
  2026-07-28. — `packages/core/src/mcp/client.ts`, `connection.ts`
- **Incertain** : je n'ai pas vérifié que la version publiée utilisée par Solera inclut
  déjà ce client v2.

**Grok Build** ([xai-org/grok-build](https://github.com/xai-org/grok-build)) — vérifié dans le code :

- Streamable HTTP passe par `rmcp` (`StreamableHttpClientTransport`). Les en-têtes se
  configurent par `headers`. Grok gère MRTR et les serveurs « 2026-07-28-era », avec une
  re-négociation pour les sessions legacy. —
  `crates/codegen/xai-grok-mcp/src/servers.rs`,
  [guide MCP](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/07-mcp-servers.md)
- Les sorties MCP sont tronquées à 20 000 octets par défaut (`GROK_MAX_MCP_OUTPUT_BYTES`).
  Dans Solera, les serveurs MCP passent par `mcpServers` de l'ACP `session/new`
  (`docs/GROK.md`).
- **Incertain** : le dépôt public a été poussé pour la dernière fois le 2026-09-29.
  L'intégration Solera date de Grok Build 1.0.62.

## Ce que ça implique pour Solera

- La spec courante n'a plus de session MCP. Le `Mcp-Session-Id`, sur lequel le pont
  attache un process (`apps/server/src/http/v1/mcp.ts`), n'existe plus qu'en 2025-11-25 et
  avant. Un client 2026 enverrait chaque requête sans ce lien.
- Les clients branchés sur Solera parlent les deux époques. Codex est encore en
  `initialize` 2025-06-18 par défaut, Claude Code en 2026-07-28. Il faut donc servir les
  deux sur la même route, ce que le SDK v2 fait par défaut, sans état, avec une seule
  factory.
- Le modèle « une instance de serveur par requête dans le process, outils filtrés d'après
  le jeton » est celui du SDK v2, de GitHub, de Sentry et de Cloudflare. Aucun d'eux ne
  lance un process par client.
- La portée qui vient aujourd'hui de variables d'environnement (`SOLERA_MCP_PROJECT`,
  `SOLERA_MCP_CONVERSATION`, `SOLERA_MCP_PROJECTS`…) aurait pour équivalent direct
  l'`authInfo` passé à la factory, puis `ctx.http.authInfo` dans chaque outil.
- L'annulation en HTTP 2026 est la fermeture du flux de réponse, que le SDK change en
  `AbortSignal`. Les outils longs (`read_conversation` avec `wait_seconds` jusqu'à 100 s,
  `start_session` jusqu'à 90 s) devront s'y raccorder. Codex coupe à 60 s par défaut
  (`tool_timeout_sec`), ce qui est plus court que ces deux attentes.
- Les identifiants qu'un outil rend et qui reviennent plus tard (cartes, sessions,
  décisions) sont des « state handles » au sens de la spec. Leur accès doit être vérifié
  contre le compte du jeton à chaque appel, pas supposé.
- `agent_requests` sert aussi de stockage durable pour les décisions qui attendent une
  personne (`apps/server/src/decisions/decisions.ts`). Ce rôle est distinct du relais à
  500 ms (`POLL_MS`, `apps/server/src/sessions/agent-requests.ts`). Retirer le relais ne
  supprime donc pas forcément la table.
- La section sécurité de la spec range « un proxy qui lance des process stdio » parmi les
  chemins d'escalade. Elle recommande, pour un serveur HTTP local, un jeton exigé et la
  validation `Origin`/`Host`, que l'adaptateur Fastify officiel fournit.
- `server/discover` est obligatoire en 2026-07-28, ainsi que les en-têtes `Mcp-Method` et
  `Mcp-Name` (avec vérification d'accord en-tête/corps). Un serveur écrit à la main comme
  `solera-mcp.mjs` devrait les ajouter lui-même. Le SDK v2 les gère.
