# Audit du front : lib, hooks, état et réseau (2026-12-02, seconde passe du 2026-12-03)

Périmètre : `apps/web/src/lib`, hooks, état local, persistance, adresse et accès réseau, sur la branche du jalon #337 après la fusion de #349 (9283fb61e). Pour `lib/display-settings.ts` et `routes/ConversationPage.tsx`, la lecture porte sur la branche `feat/353-allegement-ui-lot-1` (148cc9b69). Depuis le 2026-12-02, `apps/web` a reçu quatre commits : #349, #333 (livraisons de sous-agents), #316 (worktrees retirés) et #335 (pastille du terminal). Seul #349 touche au socle. Les trois autres n'ajoutent pas de dette dans ce périmètre : #333 passe bien par `isSoleraTool` et `isSpawnTool`.

Bilan : #349 a réglé le client réseau, les clés de cache, le stockage et les largeurs. Les formats, l'adresse, les correspondances et les écrans en double restent entiers. Le lot #353 réintroduit `localStorage` en direct et **entre en conflit** avec #349 dans `display-settings.ts`.

## 1. Accès réseau

- **Multipart écrit cinq fois** — [résolu, #349]. Les cinq envois passent par `api.upload` (`lib/api.ts:106-107`). Le XHR des envois de fichiers lit son erreur par `apiErrorFrom` (`lib/uploads.ts:267-269`). Deux reliquats faibles :
  - Les codes `upload_failed` et `stt_failed` sont devenus `unknown`, et le message de repli d'une pièce jointe a perdu le nom du fichier (`lib/attachments.ts:7-22`).
  - Le commentaire de `lib/stt.ts:18-21` dit encore « passe par `fetch` directement ».
  - Piste : rendre au serveur des codes précis, ou passer un code de repli à `api.upload`. Carte : aucune.
- **`fetch` bruts hors du client** — [résolu, #349]. `api.text` et `api.blob` servent les artefacts (`lib/artifacts.ts:38,43`). Deux `fetch` restent, et ils sont justifiés :
  - `routes/AboutSection.tsx:338` : sonde publique `/api/health` pendant un redémarrage.
  - `components/panel/ImageView.tsx:214` : `HEAD` sur une image, pour lire son poids.
- **Requêtes et mutations dans les composants (moyenne)** — [toujours vrai, en partie résolu]. Les clés passent maintenant par `queryKeys`. Il reste :
  - `routes/ServicesPage.tsx:32-40, 721-724` ;
  - `components/board/CardAttachments.tsx:18-35`, avec la clé littérale locale `['card-attachments', cardId]` ;
  - `components/activity/ForYouItem.tsx:321-324` ;
  - `components/chat/MermaidDiagram.tsx:12` ;
  - `components/panel/ArtifactPane.tsx:31` ;
  - `routes/DictationSettingsPage.tsx:57`.
  - Piste : un hook par ressource dans `lib/`, que le composant ne fait qu'appeler. Carte : aucune (#349 n'en parlait pas).
- **Deux requêtes des demandes ouvertes (moyenne)** — [modifié]. La requête est unifiée : `useOpenPrompts` (`lib/session-requests.ts:47-55`) sert `lib/for-you.ts:126` comme les portées projet et portefeuille. La double notion « Ce qui t'attend » reste :
  - `lib/for-you.ts` sert `SidebarActivity`, `ActivityDialog` et `ForYouItem` ;
  - `lib/inbox.ts:137` (`buildInbox`) sert `AskInbox`, `ActivityRail`, `StateBoard` et `CardSheet`.
  - Piste : décider si `for-you` est absorbé par `buildInbox`. Carte : aucune.

## 2. Cache et clés react-query

- **Clés mi-constantes, mi-littérales** — [résolu, #349]. `lib/query-keys.ts` (171 lignes) donne une racine `all` par famille. Plus aucun `['conversations']` littéral. Restes, de gravité faible :
  - `lib/web-pane.ts:160` : les clés des ports sont littérales et rangées sous les racines `projects` et `conversations`. Chaque invalidation de `queryKeys.conversations.all`, qui est fréquente, relance donc la lecture des ports.
  - `components/chat/RestoreCheckpointDialog.tsx:56-60` invalide par un prédicat sur la chaîne (`head.startsWith('git-') || head === 'tree'`), sans passer par `queryKeys.git.reads`.
  - `lib/query-keys.ts:115-118` : `git.overview` et `git.reads` réécrivent les noms de famille à la main.
  - `lib/query-keys.ts:162` : `webPage.all` est une fonction, alors que `all` est une constante partout ailleurs.
  - Clés locales sous forme de constantes (`vault.ts:27`, `skill-library.ts`, `milestones.ts:79,270-300`…). C'est conforme à la règle de #349.
  - Piste : ranger les ports sous `queryKeys.ports(source)` et remplacer le prédicat par `git.reads(scope)` et `tree.all`. Carte : aucune (suite de #349).
- **Comptes Codex et Grok dupliqués (forte)** — [toujours vrai]. `lib/codex-accounts.ts` et `lib/grok-accounts.ts` ne diffèrent que d'une ligne de commentaire, une fois le nom remplacé. `routes/CodexAccountsSettingsPage.tsx` et `routes/GrokAccountsSettingsPage.tsx` font 315 lignes chacun, dont 14 diffèrent après la même substitution. Piste : `deviceAccounts(agent)` et une page paramétrée. Carte : #346.

## 3. Temps réel et minuteries

- **Terminal hors du contexte `TerminalSockets` (faible)** — [toujours vrai]. `components/panel/TerminalView.tsx:126` ouvre sa propre `WebSocket`. `lib/terminal-output.ts:16-22` en fait autant derrière un contexte que les stories remplacent. Piste : passer `TerminalView` par le même fournisseur de sockets. Carte : aucune.
- **« Maintenant qui avance » ×4** — [résolu, #349]. `useNow(active, periodMs)` (`lib/now.ts:7`) sert `ConversationPage.tsx:255`, `AgentsPane.tsx:123,506`, `CommandRuns.tsx:82,209`, `AgentInstallRow.tsx:82` et `ActionsAgenda.tsx:78`. Reste un compteur de secondes fait main dans `components/chat/DictationStrip.tsx:33-36` (faible). Piste : `useNow` et un écart au départ. Carte : aucune.

## 4. État local et persistance

- **Store maison réécrit ~30 fois (moyenne)** — [en grande partie résolu, #349]. `createStoredStore` (`lib/storage.ts:72`) sert `vault-panel`, `panel`, `tool-style`, `markdown-view`, `theme`, `syntax-theme`, `sidebar` et deux magasins de `display-settings`. Trois stores restent faits à la main :
  - `lib/display-settings.ts:43-75` : les sept interrupteurs, avec leur propre `listeners` et leur propre `useSyncExternalStore` ;
  - `lib/appearance.ts:95-139` ;
  - `lib/i18n/index.ts:54-160`, défendable à cause du chargement asynchrone.
  - S'y ajoute `useStoredPref` (`lib/use-view.ts:37+`), une troisième forme fondée sur un état React, utilisée par quatre pages (`SchedulesPage.tsx:101`, `PortfolioTravailPage.tsx:61-62`, `ProjectTravailPage.tsx:149,151`, `PortfolioTableauPage.tsx:57`).
  - Piste : un `createStoredStore` par interrupteur avec `flag.read(défaut)` (déjà dans `storage.ts:115-118`), et documenter pourquoi `useStoredPref` reste à part. Carte : #349 (reliquat).
- **localStorage protégé ou non selon le fichier (moyenne)** — [résolu côté jalon, **réintroduit par #353**].
  - Côté jalon : plus aucun accès direct hors de `lib/storage.ts`. `lib/editor-documents.ts:31,46-47,123,152` reste sur `sessionStorage`, sous `try`, par choix assumé : il doit savoir que l'écriture a échoué.
  - Côté #353 : `display-settings.ts:56,79-80` (lignes de la branche) remet `localStorage.getItem`, `setItem` et `removeItem` en direct. La branche est partie avant #349 : elle garde aussi les anciens stores écrits à la main de `projectFocus` et `sessionLimit`.
  - Carte : #349 (fusionnée), à reprendre dans la résolution de #353.
- **Largeur redimensionnable ×5** — [résolu, #349]. `persistedWidth` (`lib/storage.ts:127`) est utilisé dans `sidebar.ts:14`, `panel.ts:19-21` et `board-panel.ts:12`.

## 5. Adresse

- **Trois stratégies pour écrire les paramètres (forte, bug connu #296/#297/#299)** — [toujours vrai, une quatrième variante relevée].
  - Paramètres du rendu : `routes/BoardPage.tsx:101-105`, `routes/ArtifactsPage.tsx:34-38`.
  - Forme fonctionnelle : `ProjectTravailPage.tsx:159,176`, `BoardPage.tsx:110`, `milestones/MilestonePage.tsx:101`, `travail/CommitSessions.tsx:92`, `cards/CardInfoButton.tsx:19`, `cards/CardSheetHost.tsx:30-31`, `code/CardRef.tsx:27`, `travail/ProjectGitGraph.tsx:281,290`, `cards/PortfolioCardSheetHost.tsx:24`.
  - `window.location.search` : `lib/use-view.ts:24-26`, `routes/SessionsPage.tsx:119-121`, `routes/ProjectActionsPage.tsx:283,292`.
  - Nouveau relevé : `routes/VaultBrowsePage.tsx:98` écrit un objet littéral (`{ liste }` ou `{}`), qui efface tous les autres paramètres.
  - Piste : `useParamWriter()` qui part de l'adresse courante. Carte : #348.
- **Paramètres et chemins en dur (moyenne)** — [toujours vrai].
  - `/c/new?card=` réécrit hors de `lib/card-destination.ts:48` : `panel/ProjectPane.tsx:788`, `cards/CardSheet.tsx:182`, `board/CardDetail.tsx:197`.
  - `/c/new?worktree=` dans quatre fichiers : `ProjectTravailPage.tsx:738` et `travail/useTreeActions.tsx:42` portent la même expression, puis `code/CodeGraph.tsx:304` et `travail/BranchLane.tsx:47`.
  - Deux helpers pour l'adresse d'une action : `actionsTabPath` (`lib/overview-actions.ts:12`) et `actionHref` (`lib/portfolio-actions.ts:97`).
  - `?carte=` construit à la main : `lib/card-refs.ts:48`, `lib/inbox.ts:185`, `cards/CardSheet.tsx:190`, à côté de `?fiche=`.
  - Piste : `newSessionHref({ card, worktree })`, un seul helper d'action et `cardEditorHref`. Carte : #348.

## 6. Formatage

- **Deux `formatBytes` incompatibles (forte)** — [toujours vrai]. `lib/attachments.ts:30` (via `sizeParts` et le catalogue) est importé par 16 fichiers. `lib/code-model.ts:446` (`Intl` unit, qui prend `locale` en paramètre) en sert 9 (Travail, portefeuille, `CleanDialog`, `TreeDrawer`). Piste : une seule fonction, dans `lib/format.ts`. Carte : #347.
- **Neuf variantes de durées et anciennetés (forte)** — [toujours vrai, une dixième relevée].
  - `lib/dates.ts:19,50,85` ;
  - `lib/loops.ts:45` (`formatAgo`, unités en dur) ;
  - `lib/automations.ts:303,316` ;
  - `lib/command-runs.ts:73` ;
  - `components/chat/ToolCall.tsx:87` (non traduit) ;
  - `routes/ServicesPage.tsx:281` ;
  - `components/schedule/CheckSection.tsx:144` ;
  - `components/chat/UsageSummary.tsx:22` (`formatCountdown`).
  - Piste : `formatDuration(ms, grain)` et `formatAge(ts, now)`. Carte : #347.
- **Dates formatées à la volée (moyenne)** — [toujours vrai]. `ServicesPage.tsx:418,460,528,630` utilise `toLocaleString()` sans `locale()`. `formatDateTime` existe en deux exemplaires : `lib/schedules.ts:194` et `lib/automations.ts:332`. On compte 69 appels `toLocale*` ou `Intl` dans `src`. Piste : un `formatDateTime` unique, qui lit `locale()`. Carte : #347.
- **Trois formateurs de tokens, sans `Intl` (faible)** — [toujours vrai]. `lib/tokens.ts:7` (une décimale), `components/chat/ContextMeter.tsx:18` (arrondi) et `lib/chat-fold.ts:17`. Piste : `formatTokens(count, { compact })`. Carte : #347.

## 7. Pluriels i18n (forte)

[Toujours vrai, inchangé.] `pluralOf` (`lib/i18n/index.ts:82` → `plural.ts:12`) est appelé 131 fois. À côté, on trouve encore une quarantaine de sites qui écrivent `count > 1 ? … : …`.

- Avec `.many` :
  - `lib/signals.ts:208`, `lib/brief.ts:166` ;
  - `WorktreeCleanupDialog.tsx:23,66`, `panel/ProjectPane.tsx:412` ;
  - `cards/CardSheet.tsx:334`, `project/MilestoneBanner.tsx:51` ;
  - `inbox/AskInbox.tsx:95,231`, `ArchiveRequestsDialog.tsx:59` ;
  - `chat/McpControl.tsx:302,341,346`, `chat/ToolCall.tsx:608,617,629`.
- Avec `.other` :
  - `ProjectSettingsPage.tsx:115,338`, `lib/agent-files.ts:230` ;
  - `SidebarActivity.tsx:118-119` ;
  - `panel/AgentsPane.tsx:197,218,395` ;
  - `panel/FileTree.tsx:291,359,383,834` ;
  - `served/ServedLine.tsx:29,33,39`, `served/ServedBlock.tsx:104` ;
  - `chat/ToolCall.tsx:602,625`.

Le recomptage sur `catalog-fr.ts` donne 37 clés `.many` (et non 54) et 102 `.other`, sans changement depuis le 2026-12-02. En anglais, on lit encore « 0 file ». Piste : tout passer par `pluralOf`, et `.many` → `.other`. Carte : #347 (absorbe #291).

## 8. Correspondances dupliquées

- **Statut de session : cinq vocabulaires, cinq tables de couleurs (forte)** — [toujours vrai].
  - Vocabulaires : `lib/sessions-view.ts:14` et `lib/graph-model.ts:162-168` (deux `SessionState`), `lib/signals.ts:263-277`, `lib/code-data.ts:11`.
  - Tons : `lib/teammates.ts:32`, `panel/ProjectPane.tsx:597` (oublie toujours `interrupted`), `cards/CardSheet.tsx:32`, `sessions/SessionLine.tsx:12,20`, `chat/Signals.tsx:150`, `travail/CommitSessions.tsx:30`.
  - Ordres : `lib/card-sheet.ts:68`, `lib/signals.ts:277`.
  - Piste : un `sessionState(status)` et une table de tons uniques. Carte : #342 côté composants ; le vocabulaire de `lib` n'est couvert par aucune (#288 hors jalon).
- **Libellés d'agents en double (faible)** — [toujours vrai]. `chat/DraftAccount.tsx:31`, `AgentIcon.tsx:102-130` (`AGENT_LABELS`) et `settings/AgentLoginDialog.tsx:37` (union littérale au lieu d'`AgentKind`). Piste : `AGENT_LABELS` et `AgentKind` partout. Carte : aucune.
- **Nom d'outil testé à la main (moyenne)** — [toujours vrai]. `lib/agent-files.ts:42-44`, `lib/tool-edits.ts:91,110`, `lib/tool-presentation.ts:117`, `lib/tool-summary.ts:22,70`. `lib/solera-tools.ts:8` montre la bonne voie, et #333 l'a suivie. Piste : `toolKind(name)` dans le même module. Carte : aucune.

## 9. Helpers quasi identiques (faible)

- **Lecture d'un champ sur `unknown`** — [toujours vrai]. `lib/agent-files.ts:36`, `lib/subagents.ts:53`, `lib/tool-payload.ts:11`. Piste : un `field()` exporté de `tool-payload.ts`. Carte : aucune.
- **Presse-papiers** — [toujours vrai, un troisième exemplaire relevé]. `panel/TerminalView.tsx:43-45` et `panel/git/menus.tsx:436-441` écrivent à côté de `lib/clipboard.ts:11` (`copyText`, avec repli `execCommand`). Les deux exemplaires n'ont pas ce repli sur HTTP. Piste : `copyText` partout. Carte : aucune.
- **Nom de fichier** — [résolu en partie, #349]. `baseName` (`lib/paths.ts:5`) remplace les `split('/').pop()`. Restent `lib/session-works.ts:138` et `chat/Markdown.tsx:138` (URL). La découpe nom + dossier est réécrite à la main : `git/HistoryView.tsx:67-68`, `git/WorkingView.tsx:357-358`, `git/ConflictsView.tsx:111`, `CommandPalette.tsx:468`, `lib/palette.ts:82`, `lib/entries.ts:101`. Note : `baseName('a/b/')` rend désormais le chemin entier. Piste : `splitPath(path) → { dir, name }` dans `paths.ts`. Carte : aucune (suite de #349).

## 10. Types

- **Forme d'`ApiError` réécrite en ligne ×4** — [résolu, #349]. Elle ne vit plus que dans `lib/api.ts:31`.
- **Réponses absentes du protocole** — [résolu en partie, #349]. `ConversationPromptListDto`, `FileMatchDto` et `AgentAuthListDto` sont dans `@solera/protocol`. Restent des réponses déclarées côté web dans `lib/decisions.ts`, `lib/push.ts` et `lib/usage-peek.ts` (relevé de la revue de #273). Carte : aucune.
- **Collisions de noms** — [toujours vrai]. `CardDraft` : `lib/card-drafts.ts:4` contre `@solera/protocol` (importé dans `refinement.ts:6`, `milestones.ts:6`, `CardDraftPrompt.tsx:7`). `SessionState` : `lib/sessions-view.ts:14` contre `lib/graph-model.ts:162`. Piste : renommer les versions locales (`ComposerCardDraft`, `GraphSessionState`). Carte : aucune.

## 11. Constats nouveaux

- **Conflit #353 contre #349 sur `lib/display-settings.ts` (forte, immédiat)** — [nouveau]. `git merge-tree` entre la tête du jalon et 148cc9b69 donne un `CONFLICT (content)` sur ce fichier. `ConversationPage.tsx` fusionne seul : #349 n'y touche que les imports, `useTicker` → `useNow` et les clés, et #353 le bloc de saisie et `TurnNav`.
  - Causes : #353 réécrit `read()` et `setDisplay()` et garde les stores écrits à la main de `projectFocus` et `sessionLimit`, que #349 a remplacés par `createStoredStore`.
  - Résolution conseillée : garder la version du jalon, ajouter `searchEntry` et `OFF_BY_DEFAULT`. Lire par `storage.local.get(KEYS[name])`, comparé à `'1'` ou `'0'` selon le défaut, ce qui revient à `flag.read(!OFF_BY_DEFAULT.has(name))`. Écrire par `storage.local.set(KEY, value === défaut ? null : flag.write(value))`. Garder `createStoredStore` pour `focus` et `sessionLimit`.
  - Carte : #353. **Réglé le 2026-12-03** : le lot est rebasé sur le jalon, `display-settings.ts` reprend la version de #349 avec `searchEntry`, `flag.read` et `flag.write`.
- **Clés de ports rangées sous des racines métier (faible)** — [nouveau relevé]. Voir §2 (`lib/web-pane.ts:160`). Carte : aucune.
- **`storage.keys()` jamais appelé (faible)** — [nouveau, #349]. `lib/storage.ts:30-36` : code mort, à retirer ou à faire servir à `editor-documents.ts:123`. Carte : aucune.
- **Une quatrième façon d'écrire l'adresse (moyenne)** — [nouveau relevé]. `VaultBrowsePage.tsx:98` écrase tous les paramètres (§5). Carte : #348.

## Écarts avec les cartes

- **#349** a tenu ses neuf points. Ses reliquats n'ont pas de carte : stores faits main de `display-settings`, `appearance` et `useStoredPref` ; `web-pane.ts:160` ; prédicat de `RestoreCheckpointDialog` ; `storage.keys` mort ; codes `upload_failed`/`stt_failed` perdus ; `splitPath` ; DTO restant dans `decisions`, `push` et `usage-peek`. Une petite carte de suite suffit.
- **#347** cite « 54 clés `.many` ». On en compte 37 dans `catalog-fr.ts`. Elle devrait aussi nommer `formatCountdown` (`UsageSummary.tsx:22`), `formatAgo` (`loops.ts:45`) et le double `formatDateTime`.
- **#348** ne cite pas `VaultBrowsePage.tsx:98`, ni les trois constructions de `?carte=` hors helper.
- **#346** couvre bien Codex et Grok.
- **Sans carte :** statuts de session dans `lib` (#288 reste hors jalon), libellés d'agents, noms d'outils testés à la main, presse-papiers, terminal hors contexte, dualité `for-you`/`inbox`, requêtes dans les composants, collisions de types.
- **#345** ne touche aucun constat de ce périmètre.
- **#353** : conflit de `display-settings.ts` réglé au rebase sur le jalon (2026-12-03).
