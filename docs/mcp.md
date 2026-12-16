# Le serveur MCP de Solera, depuis une session ou un client extérieur

Solera monte dans chaque conversation un serveur MCP `solera` qui rend au CLI ce que la
plateforme sait : l'historique, le board, les sessions en cours, la mémoire, et les
gestes qui passent par le daemon (lancer une session, créer une carte, planifier). Ce
même serveur se branche aussi depuis un client
hors de Solera : un Claude Code sur un portable, une app de bureau, un assistant sur le
téléphone. Il sert alors toute l'instance, au nom d'un compte, et c'est la façon de
lire et piloter ses sessions de loin.

Le serveur de Solera le sert lui-même, par HTTP et derrière un jeton (ADR 0004) : les
outils appellent ses services, dans son process, comme le font ses routes. Il n'y a ni
process MCP à part, ni lancement en stdio.

**Les sessions de Solera le joignent elles aussi par HTTP**, jamais en le lançant
(ADR 0001, carte #138). Le CLI ne reçoit qu'une URL et un jeton de session ; c'est le
serveur de Solera qui répond, avec la portée de la session. Un agent
confiné ou dans un conteneur n'a donc ni la base ni son chemin. Voir « Depuis une
session » plus bas.

## Trois portées

Le jeton présenté à chaque requête dit laquelle :

| Portée | Jeton | Ce qu'elle sert |
|---|---|---|
| Conversation | jeton de session `solera_mcp_…` | le projet et la conversation de la session, filtrés par ses familles d'autorisation |
| Fil libre | jeton de session d'une conversation sans projet | la mémoire du compte et la partie globale de SOLERA.md |
| Mode global | jeton d'API de portée `mcp` | les projets que voit le compte du jeton, bornés par sa liste blanche |

**Le mode global s'ouvre par un jeton d'API, jamais par l'absence de projet.** Une
conversation sans projet est un *fil libre*. Déduire le mode global d'un projet absent
ouvrirait toute l'instance à une session lancée avec un oubli : un jeton de session ne
sert jamais le catalogue global.

## Ce que voit un client global

- `list_projects` donne les projets que le compte voit (les siens et les partagés,
  bornés par la liste blanche du jeton), avec leur dossier, leurs sessions en train de
  travailler et leur dernière activité.
- Les autres outils prennent un paramètre `project` : l'identifiant, le nom exact, ou un
  fragment du nom s'il ne désigne qu'un projet. Il est **requis** pour le board,
  l'historique, les lancements et les tâches planifiées ; **facultatif** pour
  `list_sessions` (omis : tous les projets du compte, et ses fils libres sans liste
  blanche), la mémoire (omis : celle du compte, la même que ses fils libres) et
  SOLERA.md (omis : la partie globale, en écriture pour les administrateurs seulement).
- `add_card_note` prend `card`, le numéro de la carte.
- Les écritures sont au nom du compte : la carte créée a cet auteur, la note aussi, sans
  note de provenance ; la session lancée appartient au compte et reçoit la mission nue,
  comme si elle avait été tapée dans Solera, à la racine du projet et sous Claude si
  `worktree` et `agent` sont omis.
- Dans un projet partagé dont le compte n'est pas propriétaire, les droits sont ceux de
  l'interface : il lit tout, crée des cartes, y laisse des notes, lance des sessions et
  planifie des tâches, mais SOLERA.md (`update_instructions`) et la mémoire
  (`write_memory`) n'y sont écrits que par le propriétaire. Ces deux outils refusent :
  « projet partagé : seul son propriétaire y écrit ».

### Dialoguer avec une session

Les outils de session sont ceux qu'une session Solera a déjà, au nom du compte cette
fois, plus deux qui n'ont d'équivalent que dans l'interface :

| Outil | En mode global |
|---|---|
| `read_conversation` | L'état d'abord (statut, outil en cours, et la permission, la question, le plan ou la saisie qu'elle attend, avec ce qu'il faut pour y répondre), puis le fil. `wait_seconds` attend la fin du tour, 100 s au plus. Lit toute session d'un projet que le compte voit. |
| `send_session_message` | Même outil et même plafond (4000 caractères) que dans une session, mais écrit comme l'utilisateur dans Solera : glissé dans le tour en cours si le CLI le permet, mis en file sinon ; une session au repos reprend. Sans enveloppe « d'une autre session », sans `reply_to`. |
| `interrupt_session` | Arrête le tour en cours ; un message la fait reprendre. |
| `reply_session` | Répond à la sollicitation ouverte, dans la forme qu'elle impose (`decision` et `scope` pour une permission, `answers` pour une question, etc.). |

Écrire, interrompre et répondre sont réservés aux sessions du compte, même dans un
projet partagé, comme dans l'interface et l'API. Le serveur sert ces trois gestes
lui-même (`sessions/mcp-tools.ts`), par `AgentRequests.perform` et sans ligne dans
`agent_requests`.

### Ce qui n'est pas proposé

- La messagerie entre sessions (l'annonce à toutes, `notify_when_done`,
  `read_session_messages`) : un client hors session n'a pas de tour où être relancé ;
  `read_conversation` avec `wait_seconds` en tient lieu.
- Les demandes qui attendent le clic d'une personne (`move_conversation`,
  `request_decision`), `write_cards`, dont `update` et `draft` en déposent ou rangent la
  carte d'une session, et `create_project` : en mode global,
  l'appelant est cette personne. Les familles d'autorisation, qui bornent ce qu'un agent
  fait sans l'utilisateur, ne s'y appliquent donc pas : la barrière est la portée `mcp`
  du jeton.
- Ce qui suppose le répertoire de travail d'une session (`create_worktree`, `set_project_image`, et les deux bouts de la revue d'une PR,
  `request_review` et `submit_review`) ou une vue Web à côté du fil (les outils du
  design system).

Les gestes qui lancent ou planifient restent soumis aux gardes du serveur : au plus six
lancements par heure et par compte pour tout ce qui vient hors session.

## Citer une session

`session:<id>` désigne une conversation de Solera. La forme survit à un renommage et à
l'archivage, et ne dépend ni de l'hôte du serveur ni du port du bureau. `list_sessions`,
`search_history` et `read_conversation` la rendent, et `read_conversation` l'accepte
comme `id`.

Dans un message, l'interface en fait une puce : le CLI et le titre courant de la
session, avec son aperçu au survol (ou par le ⓘ au doigt). Elle reconnaît aussi
l'adresse d'un fil copiée du navigateur, et un UUID nu quand il nomme une session du
projet. Le code reste du code, sauf un `` `session:<id>` `` seul. Dans la barre de
saisie, `@@` cherche une session du projet, archivées comprises. Le menu « + » →
**Insérer** liste les préfixes que le champ sait compléter : `@`, `@@`, `#`, `/` et `$`.

Un message qui cite des sessions part au modèle avec quelques lignes de plus : leur
titre, leur CLI, et si elles sont archivées. Le journal garde le texte tel qu'il a été
écrit. Rien du fil cité n'est joint, l'agent le lit avec `read_conversation`, et citer
une session ne réveille pas son agent. Une session d'un autre projet ne livre rien
d'elle, pas même son titre.

## Par HTTP, avec un jeton d'API

`POST /api/v1/mcp`, transport « streamable HTTP » de MCP, derrière un jeton d'API qui
porte la portée **`mcp`** (Réglages → API et MCP, « Créer un jeton MCP », qui affiche
aussi le guide de branchement avec le jeton dedans). Le serveur répond lui-même, avec le
SDK officiel v2 (`apps/server/src/mcp/server.ts`, ADR 0004) : sans état, une instance
par requête, la portée relue sur le jeton à chaque fois. Le jeton d'API ouvre le mode
global, au nom du compte du jeton et borné à la liste de projets du jeton s'il en a une.

- Les clients 2026-07-28 (sans `initialize`) et 2025 (avec `initialize`) sont servis
  sur la même route. Aucun `Mcp-Session-Id` n'est émis, et celui qu'un client présente
  est ignoré ; `GET` et `DELETE` répondent `405`.
- Réponse JSON, ou flux SSE quand le client l'accepte et qu'un message précède le
  résultat. Un client qui n'accepte pas `text/event-stream` reçoit toujours du JSON.
- Un en-tête `Origin` qui n'est pas celui d'une page de la machine est refusé (`403`) :
  un CLI n'en envoie pas, mais un client MCP qui tourne dans un navigateur, joint par
  Tailscale depuis un autre appareil, est refusé.
- La mémoire suit l'interrupteur de l'instance `mcp.agentMemory`.

`mcp/catalog.ts` liste les outils (`MCP_TOOLS`), chacun déclaré dans son domaine avec
`defineTool`. Un outil se déclare pour un appelant, session ou
jeton d'API (`mode` de `defineTool`) : `GLOBAL_TOOLS` donne le catalogue d'un jeton
d'API, dans l'ordre de sa liste. La plupart y sont la variante de l'outil de session
(`globalVariant`, `mcp/global.ts`) : même nom et même famille, le paramètre `project`
en plus, la description réécrite pour un appelant qui n'est pas une session. Le projet
est résolu parmi ceux que le jeton atteint (`visibleProjects`, les deux filtres de
`loadProjectForToken`) à chaque appel, avant le handler, qui le lit dans `ctx.project`.
Aucun état ne passe d'un appel à l'autre : deux clients du même jeton ne s'attendent pas.

Les gestes qui lancent, planifient ou demandent un clic appellent
`AgentRequests.perform`, qui les traite tout de suite (`mcp/requests.ts`). La table
`agent_requests` ne garde que ce que la base relit après coup : les demandes qui
attendent une personne (rangements, changements de cartes, brouillons, décisions), les
lancements (chaîne et cadence) et les projets déclarés (cadence). Elle ne sert plus de
relais : personne ne la relit pour y trouver un appel à traiter. Son balayage ne fait que
le ménage : appliquer un rangement accordé quand la conversation se tait, faire échoir
une décision, fusionner une PR au vert. Une demande qu'un arrêt du serveur a laissée en
cours est fermée au démarrage. L'outil rend la main à son délai (90 s pour
`start_session` et `request_review`) ou quand le client abandonne l'appel ; le
traitement, lui, va à son terme.

Les autres écritures appellent les services du serveur et annoncent ce qu'elles
changent, comme une route : SOLERA.md (`instructions/store.ts`), la mémoire
(`memory/store.ts`), l'image du projet, les artefacts (`ArtifactStore`), les notes de
carte et la messagerie entre sessions (`sessions/messages.ts`). Un fichier que l'agent désigne
(`set_project_image`, `share_artifact`) se lit sur l'hôte dans le handler, avec la
traduction des lecteurs montés d'une session en conteneur sous Windows (`mcp/paths.ts`).
Un message déposé, lu ou une surveillance posée préviennent `session-relay.ts`, qui
remet aussi sur chaque changement de statut d'une session : il ne relit plus la table
toutes les 2 s, seulement chaque minute pour ce qui dépend de l'heure (expiration,
relances par heure).

L'adresse est celle par laquelle on ouvre Solera. Depuis un autre appareil, c'est
l'adresse privée de l'instance, Tailscale d'ordinaire ([remote-access.md](remote-access.md)) :
la route n'ouvre aucun port de plus.

Claude Code :

```bash
claude mcp add --transport http solera https://<hôte>.<tailnet>.ts.net/api/v1/mcp \
  --header "Authorization: Bearer solera_pat_…"
```

Codex, dans `~/.codex/config.toml` :

```toml
[mcp_servers.solera]
url = "https://<hôte>.<tailnet>.ts.net/api/v1/mcp"
http_headers = { "Authorization" = "Bearer solera_pat_…" }
```

Le jeton est la frontière : il écrit consignes et mémoire, lance des sessions, répond à
leurs permissions. Le restreindre à quelques projets limite ce qu'il atteint s'il fuit ;
le révoquer ferme ses sessions au prochain message.

## Depuis une session

Au lancement d'un runner, `SessionManager` calcule la portée de la session (projet,
conversation, dossier de mémoire, drapeaux de rangement, de cartes, de décisions, de
brouillons, état du design system), en reçoit un jeton `solera_mcp_…` de
`McpSessionTokens`, et donne au CLI une entrée MCP `http` :
`<adresse de Solera>/api/v1/mcp` avec `Authorization: Bearer solera_mcp_…`. Les quatre
CLI (Claude, Codex, OpenCode, Grok) savent faire du MCP en HTTP streamable : il n'y a pas
de passerelle stdio.

- Le jeton n'ouvre que `/api/v1/mcp` (`403` ailleurs) et n'appartient à aucun compte :
  ses familles d'autorisation filtrent le catalogue, et sa portée (`McpSessionScope`,
  `agents/mcp-builtin.ts`) désigne la conversation servie.
- Le même jeton tant que la portée ne change pas, un autre sinon : les runners comparent
  les serveurs résolus pour décider d'une relance.
- En mémoire seulement. Il est révoqué à l'arrêt du runner ; un redémarrage du serveur
  les emporte tous.
- Jamais dans l'argv ni dans l'environnement du CLI : tous les agents tournent sous le
  même uid, et `ps` ou `/proc/<pid>/environ` le livreraient à une autre session (#708).
  Claude reçoit ses serveurs par `setMcpServers` (canal de contrôle, stdin), OpenCode par
  `POST /mcp`, Codex et Grok par JSON-RPC (`thread/start`, `session/new`).
- L'adresse vient de `soleraUrlForAgents` (`instance/agent-url.ts`) : la boucle locale
  quand le serveur écoute partout, son adresse d'écoute sinon, ou `server.agent_url`
  (`SOLERA_AGENT_URL`) pour l'imposer. Un CLI dans un conteneur aura besoin de
  l'adresse de l'hôte : c'est là qu'elle s'ajoutera.

## Dans le code

- `mcp/global.ts` : le mode global, `globalVariant` qui dérive un outil de session pour
  un jeton d'API, `resolveProject` qui désigne le projet d'un appel, `visibleProjects`.
  `list_projects` est dans `projects/mcp-tools.ts`, la lecture d'une session avec son
  état et `wait_seconds` dans `conversations/read-conversation.ts`, qui attend
  l'annonce de statut de la session (`statusBus`) plutôt que de la sonder.
- `http/v1/mcp.ts` : la route, qui tire l'appelant du jeton de chaque requête (portée `mcp` des
  jetons d'API, ou portée d'une conversation pour les jetons de session).
- `mcp/server.ts` : le serveur MCP sur le SDK v2 ; `mcp/tools.ts` : `defineTool` et les
  familles d'autorisation ; `mcp/catalog.ts` : le catalogue ;
  `mcp/event-loop-watch.ts` : tout blocage de la boucle au-delà de 100 ms est journalisé
  avec les outils en cours.
- `agents/mcp-session-tokens.ts` et `http/auth-hooks.ts` : les jetons de session, et le
  garde qui ne leur ouvre que la route MCP.
- `agent_requests.user_id` (migration 0050) : une demande à conversation vide porte le
  compte pour qui agir ; `AgentRequests.handleGlobal` et `principal` en font un
  demandeur sans session.
- Tests : `apps/server/test/mcp-global.test.ts`, `mcp-http.test.ts`,
  `mcp-session.test.ts` et `mcp-server.test.ts` ; `session-mcp-support.ts` fait passer
  les tests de portée par le jeton et la route. Les outils sont comparés, catalogue et
  réponses, à ce que rendait l'ancien `solera-mcp.mjs`, retiré en #365 : ses réponses
  sont figées dans `test/fixtures/mcp-legacy-responses.json` (relues par
  `mcp-legacy-responses.ts`). Aucun outil n'est appelable sans être annoncé (#792) : un
  nom retiré (`update_cards`, `create_card`, `list_actions`…) rend « Outil retiré » avec
  son remplaçant (`unknownToolText`).
