---
status: accepted
date: 2026-12-03
---

# Les outils MCP de Solera vivent dans le serveur

Aujourd'hui, `POST /api/v1/mcp` lance un process `solera-mcp.mjs` par session MCP (60 à 68 Mo chacun, mesuré le 2026-12-03) et lui relaie le JSON-RPC en stdio. Ce process lit SQLite lui-même. Il écrit en SQL brut pour une dizaine d'outils, sans événement ni règle partagée avec le serveur. Pour 25 autres, il dépose une ligne dans `agent_requests`, que le serveur relit toutes les 500 ms : 400 à 600 ms d'attente par appel. Ce découpage date de Sillage (2026-08), quand le CLI lançait lui-même deux outils en lecture seule. Depuis #138, c'est le serveur qui lance le process, et la raison n'existe plus.

On décide que **le serveur répond lui-même au MCP**, sur la même route et derrière les mêmes jetons, en appelant ses services. `solera-mcp.mjs` et le pont qui lance des process disparaissent.

- **Le SDK officiel v2** (`@modelcontextprotocol/server` et l'adaptateur `@modelcontextprotocol/fastify`), sans état, comme la spec 2026-07-28. Il sert aussi les clients qui ouvrent encore par `initialize` (Codex). Les schémas d'outils sont en zod 4, comme le SDK l'exige. Le reste du serveur reste en zod 3 pour l'instant.
- **La portée vient du jeton**, à chaque requête : celui de la session (projet, conversation, familles d'autorisation) ou un jeton d'API de portée `mcp` (mode global). Plus de variables d'environnement.
- **Un outil se déclare dans son domaine**, avec `defineTool({ name, family, schema, handler })`, et non dans un fichier unique. C'est l'ébauche du contrat de module de #340.
- **Migration outil par outil, à l'identique** : mêmes noms, mêmes paramètres, mêmes textes. Pendant la transition, le handler relaie un outil pas encore porté à l'ancien `.mjs`, lancé seulement à la demande. Ordre : socle, outils d'`agent_requests`, écritures directes, lectures, mode global, suppression. La fusion des outils identiques (#340) vient après, quand tout est dans le serveur.
- **`agent_requests`** ne sert plus de relais aux appels d'outils. La table garde les demandes qui attendent une personne (le modèle unique de #340). `session-relay` réagit à un événement au lieu de relire la table toutes les 2 s.
- **Isolation** : un outil fautif peut désormais bloquer le serveur entier, et non plus son seul process. Garde-fous : une erreur rattrapée par appel, l'annulation par `AbortSignal`, des requêtes SQL bornées. `monitorEventLoopDelay` journalise tout blocage avec le nom de l'outil en cours. Un worker thread ne viendra que si ces mesures le justifient. Un redémarrage du serveur emportait déjà tous les process MCP : l'isolation perdue ne jouait que dans un sens.
- **Fichiers lus pour l'agent** (`share_artifact`, `set_project_image`, la mémoire) : le handler lit sur l'hôte, comme le faisait le `.mjs` lancé sur l'hôte avec le même compte. ADR 0003 tient : le serveur n'expose aucune route qui servirait un chemin, la lecture reste celle d'un appel d'outil, à la portée de la session.
- **Le lancement à la main en stdio disparaît** de `docs/mcp.md`. On le remplace par HTTP avec un jeton d'API. La spec range un proxy qui lance des process stdio parmi les chemins d'escalade.

Rien ne change pour les quatre CLI ni pour un client distant : même URL, même jeton, mêmes outils.

Écartés :

- **Le statu quo.** Le code est en double, avec sondages et latence, et le pont repose sur `Mcp-Session-Id`, que la spec 2026 supprime.
- **Les écritures seules par le serveur.** Les lectures resteraient en double, avec un process par session.
- **Un process MCP partagé.** Un plantage coupe tout le monde, et l'état global du projet sérialise les appels de toutes les sessions, sans rien retirer du code en double.

Sources et mesures : `docs/research/2026-12-03-mcp-dans-le-serveur.md`, notes de la carte #356.

Mesuré après la suppression (#365, 2026-12-03, serveur construit, 10 sessions, pod chargé) : plus aucun process MCP. Le serveur passe de 213 Mo au repos à 232 Mo avec 10 sessions et 100 appels, contre 60 à 68 Mo par session avant. `list_models` répond en 25 ms et `list_worktrees` en 1,9 ms (médianes), contre 407 et 608 ms par `agent_requests`. `read_card` prend 7 ms de bout en bout par HTTP.
