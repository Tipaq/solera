# Intégration Codex

Solera utilise `codex app-server` sur stdio. Les bindings sont générés avec
**codex-cli 0.163.0**. La référence générale est la
[documentation officielle App Server](https://learn.chatgpt.com/docs/app-server).
Les champs récents, notamment `agentMessage.questions`, sont vérifiés dans les types
générés par le binaire installé.

## Questions

- `item/tool/requestUserInput` ouvre un formulaire et reçoit une réponse RPC avec
  l'identifiant natif exact, numérique ou chaîne. `isBlocking` détermine le statut ;
  son absence conserve le comportement des anciens CLI.
- `agentMessage.questions` ouvre un formulaire **non bloquant**. L'agent peut
  continuer, et la question reste répondable après une fin de tour normale. La
  réponse passe par `turn/start`, qui peut aussi injecter dans un tour actif.
  La résolution n'est journalisée qu'après l'accusé de réception du CLI.
- Aucun choix n'est envoyé automatiquement. `serverRequest/resolved` expire
  uniquement la demande correspondante ; plusieurs formulaires peuvent coexister.
- Les questions des sous-agents sont transmises à leur thread. Après arrêt du
  daemon, les formulaires restés ouverts sont expirés, même sur une conversation
  déjà au repos.

Les questions structurées sont activées aussi en mode Default par une surcharge
**du thread** (`features.default_mode_request_user_input`). Une courte instruction
(`STRUCTURED_QUESTIONS_HINT`), ajoutée au texte de projet dans `developerInstructions`,
indique au modèle comment utiliser les formulaires : c'est la seule consigne propre à
Codex, parce que ses outils de question sont facultatifs pour le modèle, qui liste sinon
ses choix en prose. Une liste de choix écrite uniquement en prose ne suffit pas à créer
un formulaire.

## Cycle de vie

Communs aux quatre CLI, et décrits ici pour ce qu'ils changent chez Codex :

- **Fin de tour** (`TurnGuard`) : `turn/completed` ferme les outils restés ouverts, sauf
  ceux des sous-agents qui travaillent encore, qui survivent au tour. Les demandes du
  tour clos sont expirées par le runner ; celles des sous-agents restent.
- **Interruption** : `turn/interrupt` expire tout de suite les demandes en attente.
  Si `turn/completed` ne vient pas dans les 15 s, le garde-fou clôt le tour en
  `interrupted`.
- **Mort de l'app-server** : la panne (`runner_failed`) porte les dernières lignes de
  stderr et est marquée sans retour (`recoverable: false`) ; le message suivant relance
  un process et reprend le thread.
- **Fermeture** : `close()` ferme stdin et laisse 2 s à l'app-server pour sortir de
  lui-même avant le signal. Sur une relance rapide, l'ancien et le nouveau process
  peuvent coexister ce temps-là, chacun sur son stdio.
- **Dossiers ouverts** (`extraDirectories`) : en `workspace-write`, hors confinement,
  les réglages, les worktrees, les prototypes et la mémoire du projet vont dans
  `writableRoots`. Les pièces jointes n'y sont pas : la sandbox de Codex lit partout.
  En confiné ou en conteneur, où le dossier des pièces jointes n'est pas monté, elles
  sont copiées par l'environnement (`shareAttachments`), comme pour les autres CLI.

## Bac à sable

Sous Linux, `read-only` et `workspace-write` passent par bwrap avec `--unshare-user`,
sans repli : le Landlock d'avant est refusé pour ces modes (`codex-rs/linux-sandbox`,
0.163.0). Sous macOS, par `sandbox-exec`, qui ne s'imbrique pas dans un autre
(`confinement_seatbelt_nested`). Une session confinée n'a ni l'un ni l'autre :
bwrap y tourne en `--disable-userns`, le seccomp de Docker refuse l'espace de noms,
seatbelt enveloppe déjà le CLI. Chaque commande échouerait. Le runner impose donc
`danger-full-access` à `thread/start`, `thread/resume` et chaque `turn/start` dès que
l'environnement est confiné (`sandboxMode()`), quel que soit le réglage de la session
(ADR 0001, #710).

## Entrée

Une image collée part en `{ type: 'image', url: 'data:…' }`, lue sur l'hôte, et non
en `localImage` : confiné ou en conteneur, le CLI ne voit pas le dossier des pièces
jointes (#338). Les mentions `@` restent des chemins, traduits par `pathInside`.

## Activités

Les messages, plans proposés, étapes de travail, commandes, modifications de fichiers,
outils MCP et dynamiques, recherches web et leurs résultats, images, attentes,
revues, hooks et compactions ont un rendu. Les sorties d'outils et les changements
de patch se mettent à jour pendant l'exécution. Les diffs successifs remplacent
le récapitulatif du tour.

Les sous-agents ont leur propre activité et leur fil, sans que leur fin de tour
clôture celui du parent. Les avertissements, changements de modèle, nouvelles
tentatives et vérifications automatiques sont visibles. Les jetons sont comptés
par tour, avec le cache, à partir des compteurs natifs.

`notification-policy.ts` classe chaque notification connue : traduction, détail
générique ou doublon volontairement ignoré. Un événement nouveau est conservé dans
le journal et consultable dans le fil ; ses mises à jour remplacent le même repère
visuel. Les items ont un repli générique et un contrôle d'exhaustivité TypeScript.
Une requête serveur non implémentée produit un avertissement et une erreur RPC
explicite. Afficher un outil dynamique ne fournit pas son exécution côté client.

La complétion d'un item fait foi sur son départ. Le runner republie l'entrée
(`tool.input_updated`) avant la sortie, sans recopier l'item natif : une recherche web
n'a souvent sa requête et son action (`search`, `openPage`, `findInPage`) qu'à la fin,
un `fileChange` ses changements définitifs sans `patchUpdated`, et une commande ses
`commandActions` (lire, lister, chercher), dont le résumé replié se sert. Le nom
d'action d'un connecteur (`appContext.actionName`) devient l'étiquette d'un outil MCP,
sans masquer sa requête. Un ancien journal garde la requête web dans la sortie, et le
fil l'y retrouve (`tool-web-input.ts`).

## Compatibilité 0.163.0

`thread/readState/changed` est ignorée : l'état lu/non lu natif ne pilote pas celui
de Solera. Les méthodes de lecture d'items et de mise à jour de cet état ne sont
pas utilisées. Les outils concurrents restent suivis par identifiant, même quand
leurs sorties s'entrecroisent et qu'ils se terminent dans l'ordre inverse.

Le 17 octobre 2026, le binaire 0.163.0 a été sondé avec un compte connecté :
questions asynchrones et bloquantes, réponses et comptage des jetons passent par
le vrai runner.
`model/list` renvoie `gpt-6.1-sol` par défaut ; le catalogue reste lu dynamiquement.
Les bindings sont vérifiés contre ce même binaire, isolé du CLI de production.

Un appel d'outil MCP est coupé au bout de `tool_timeout_sec`, qui vaut 300 s par défaut
dans le code de 0.163.0 (`DEFAULT_TOOL_TIMEOUT`, `codex-rs/codex-mcp/src/rmcp_client.rs`),
et non les 60 s qu'annonce sa documentation. Solera le pose quand même à 180 s pour son
serveur intégré (`BUILTIN_MCP_TOOL_TIMEOUT_SEC`), au-dessus des 120 s du pont, dans la
surcharge `mcp_servers` de `thread/start` et `thread/resume`. Les serveurs du registre
gardent le défaut.

## Steer pendant la réponse

Depuis 0.162.1, `instant_interrupt` est actif par défaut : `turn/steer` coupe la
réponse en cours. Sondé le 17 octobre 2026 sur 0.163.0 (`gpt-6-astra`), steer envoyé
au milieu des `item/agentMessage/delta` :

1. `turn/steer` répond `{ turnId }`, le même tour ; quelques deltas de la réponse
   coupée arrivent encore après l'accusé.
2. Cette réponse n'a **jamais** d'`item/completed`, et `thread/read` ne la garde pas.
3. Écho `userMessage` du steer (`item/started` puis `item/completed`), nouvelle
   réponse `agentMessage` complète, puis un seul `turn/completed` au statut `completed`.

Le runner ignore l'écho, puisque le message est journalisé par `steer`, donc il
apparaît une seule fois. Il clôt la réponse coupée avec le texte déjà reçu en flux,
à l'arrivée de l'écho ou, à défaut, avant `turn.completed`. Sans cela, elle
n'existerait dans le journal que sous forme de deltas, absente de la recherche, du
transfert vers un autre CLI et de `read_conversation`. Un `item/completed` tardif pour
le même item serait ignoré. La séquence est rejouée dans `test/codex-runner.test.ts` ;
la sonde manuelle `pnpm --filter @solera/server codex:steer-probe` la relève sur le
vrai CLI (`--raw` pour la séquence app-server brute, sans Solera).

## Fork

Le fork passe par `thread/fork { lastTurnId, excludeTurns }` : le dernier tour conservé,
inclus, dont l'identifiant natif se relit dans le `turn/completed` gardé en `raw` de
l'événement `turn.completed`. `thread/rollback` n'existe plus depuis 0.156.0. Un fork à
la fin du fil n'indique aucun tour ; un fork avant le premier tour terminé est refusé,
la branche n'aurait rien à reprendre.

## Comptes

Chaque compte de Solera a son `CODEX_HOME` sous `<données>/codex-accounts/<id>`, sans
aucun lien vers `~/.codex` (ADR 0001). Solera y recopie à chaque lancement `config.toml`
sans ce qui peut porter un secret (un serveur MCP qui en portait est retiré en entier),
`AGENTS.md`, `AGENTS.override.md`, `rules/` et `skills/` hors `.system`. La connexion
(`auth.json`) et les mémoires restent celles du compte. Un fil qui ne choisit aucun
compte part sur le premier compte connecté, comme chez Claude. Aucune session ne tourne
sur la connexion du CLI (#147) : un fil qui la désigne encore part sur le premier compte
connecté, et sans compte connecté le lancement est refusé.

Un thread change de compte par copie de son fichier, au même chemin relatif
(`sessions/AAAA/MM/JJ/rollout-<date>-<id>.jsonl`), depuis le home qui en a la version la
plus récente. Sondé sur 0.167.0 : sans le fichier, `thread/resume` répond `no rollout
found for thread id` ; copié au même chemin, il reprend sans que la base du home connaisse
le thread ; copié sous un autre nom, il est refusé (`does not have a canonical rollout
file name`). Le fork tourne dans le home du compte de la conversation.

### Clé masquée (D12, #678)

Confinée, masquage de Codex allumé dans Réglages › Agents, une session d'un compte à clé
d'API part sur le home masqué du compte (`<données>/codex-accounts/_masque/<id>`). Son
`auth.json` ne porte qu'une sentinelle, la même pour toutes les sessions du compte, et le
home du compte n'est pas monté. Les fils passent d'un home à l'autre par copie, comme
d'un compte à l'autre ; les mémoires restent propres à chaque home. Un compte connecté
par ChatGPT rafraîchit son jeton : sa session est refusée
(`credential_masking_refreshing_account`).

Sondé sur 0.163.0 :

- `codex login --with-api-key` écrit `{"auth_mode": "apikey", "OPENAI_API_KEY": "sk-…"}`.
  Une connexion ChatGPT porte `"auth_mode": "chatgpt"` et des `tokens`, parfois aussi une
  clé échangée : seul `auth_mode` les départage.
- `OPENAI_BASE_URL` ne change rien : les requêtes partent toujours vers
  `api.openai.com`. Seul `-c openai_base_url="<url>/v1"` est suivi, accepté après
  `app-server`. Le masquage l'ajoute au lancement (`baseUrlArgs`). Le fournisseur
  intégré `openai` ne se surcharge pas par `model_providers.openai`.
- Codex ouvre d'abord un WebSocket vers `<url>/responses`. Une connexion coupée, un 404
  ou un 501 lui font réessayer environ 6 s avant de repasser en HTTPS ; un 426 l'y
  fait passer aussitôt, après un seul essai. Les passerelles répondent donc 426.

## Vérification et mise à jour

```sh
pnpm codex:types:check # compare les bindings au binaire installé
pnpm test             # transport RPC, runner, questions et rejeu du journal
pnpm test:codex-ui     # vrais composants, API simulée, ordinateur et mobile
pnpm typecheck
pnpm build
```

La sonde manuelle `pnpm --filter @solera/server codex:probe` utilise un vrai compte
Codex pour poser une question, y répondre et vérifier la confirmation du modèle.
Elle consomme un court tour, n'est pas exécutée en CI, et accepte `CODEX_BIN` et
`CODEX_MODEL` pour choisir le binaire et le modèle. Ajouter `--blocking` vérifie
également les questions bloquantes en mode Plan. En mode Default, le CLI peut
aussi annoncer `request_user_input` comme non bloquant : le champ `isBlocking`
fait foi, pas le nom de l'outil.

Pour mettre à jour le protocole : lancer `pnpm codex:types`, relire les changements,
compléter les traductions signalées par TypeScript et aligner la version du CLI
dans `.github/workflows/ci.yml`. Codex n'est pas nécessaire pour construire une
release à partir des bindings committés.
