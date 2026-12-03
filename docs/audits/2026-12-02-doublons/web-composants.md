# Audit du web : composants et pages (2026-12-02, seconde passe du 2026-12-03)

Périmètre : `apps/web/src/components` et `routes` de la branche `feat/341-…` (jalon #337), plus le lot d'allègement #353 lu dans `feat/353-allegement-ui-lot-1` pour les sept fichiers qu'il touche (`TurnNav.tsx` y est supprimé). Ça fait 551 fichiers, ~81 000 lignes hors stories. `@solera/ui` (efdcb50) n'a toujours ni `Dialog` générique, ni Drawer, ni case à cocher, ni spinner. Il a `Tabs`/`tabItemClass`, `SegmentedControl`, `Select`, `ChoiceList`/`ChoiceCards`, `Popover`, `EmptyState`/`PanelEmpty`, `PanelStatusIcon`.

Ce qui a bougé depuis le 2026-12-02 dans le périmètre :
- `9283fb61e` (#349) : `useNow` à la place de trois minuteries locales, `queryKeys`, `baseName`. Côté lib, sans effet sur les constats ci-dessous.
- `fc035e7c1` (#316) : bandeau du worktree disparu passé au neutre.
- `9299c2ba6` (#333) : livraisons des sous-agents.
- `b8c6aeecb` (#335) : un libellé.
- Lot #353 : la colonne, la case unique de la ligne de fil, `rowDotState`, la suppression de `TurnNav`, le bloc de saisie collé au fil, l'entrée *Rechercher* optionnelle.

Attention : le `ConversationPage.tsx` du lot part d'avant #349. Il garde `useTicker` (l.111-121) et les clés littérales que le jalon a déjà retirées. Au rebase, garder la version de #349. Les lignes de ce fichier sont celles du lot.

Aucun constat de la première passe n'est résolu. Le lot en résout un qui n'était pas relevé : deux façons de sauter d'un tour à l'autre (flèches `TurnNav` et réglette). Il reste la réglette.

## Ordre conseillé

1. Tables de tons uniques : états de session, de PR, de carte, worktree disparu (1.1 à 1.3, 1.11, 1.12) → #342.
2. Une seule fiche de carte, `Subtasks` compris (1.4) → #343.
3. Un `Dialog` partagé (3.1) → #344.
4. `ComposerSuggestList` et `PanelTab` (2.1, 2.2) → #345.
5. Supprimer `ActionEditorDrawer` (4.1) et fusionner les dialogues Nettoyer (1.6) → #346.
6. Formats côté composants (5.1, 5.2) → #347.

## 1. Un objet métier, plusieurs rendus

- **1.1 État d'une session : 8 tables, 8 palettes (forte). [aggravé] → #342 (absorbe #288).** Le comptage passe de 7 à 8 avec une table qui existait déjà mais avait été oubliée. Le lot ajoute en plus deux marques dans la même case (voir 1.11).
  - Tables : `sessions/SessionLine.tsx:20-26`, `chat/Signals.tsx:150-155`, `project/SessionRow.tsx:244-258` (« à relire » `bg-positive` l.254), `code/SessionStack.tsx:7-11`, `travail/CommitSessions.tsx:30-36`, `cards/CardSheet.tsx:32-38`, `travail/TreeDrawer.tsx:20`.
  - Table oubliée en première passe : `panel/ProjectPane.tsx:189-193` (`SESSION_DOT`, sans `interrupted`).
  - Contradictions toujours là : « à relire » est accent pâle dans `/sessions` et vert dans l'Activité ; « en cours » est accent dans la fiche et gris dans le tiroir.
  - Le nom `SessionStateDot` visé par #342 est déjà pris : `sessions/SessionLine.tsx:29`, avec la palette de `/sessions`.
  - Piste : une table état → {mot, point, texte}, et le `StateDot` de `Signals` comme seul point.
- **1.2 PR : 2 composants, 8 rendus en ligne, couleurs contradictoires (forte). [toujours vrai] → #342.**
  - Composants : `project/PrBadge.tsx:12` (checks = caution) contre `code/PrTag.tsx:43` + `lib/code-model.ts:186-192` `PR_TONE` (checks = accent).
  - `Badge` monté à la main : `travail/BranchLane.tsx:104`, `travail/TreeDrawer.tsx:250`, `code/TreeFacts.tsx:29-30`, `travail/TableView.tsx:188`.
  - `PanelStatusIcon` + couleur à la main : `panel/ProjectPane.tsx:426-430`.
  - Couleur maison : `code/CodeGraph.tsx:360-361`.
  - Texte seul : `travail/TravailIndex.tsx:104`, `TableView.tsx:243`.
  - Piste : un seul `PrBadge` sur `PR_TONE`.
- **1.3 État d'une carte (forte). [toujours vrai] → #342.**
  - Deux palettes dans le même dossier : `board/ColumnDot.tsx:6-17` (todo = `line-strong`, via `COLUMN_TONES`, `board/columns.ts:25`) et `COLUMN_DOTS` (`columns.ts:33-35`, todo = `ink-faint`).
  - `gantt/tones.ts:14` (review = positive) contre `columns.ts:28` (review = caution).
  - Tables à part dans `milestones/tones.ts:5-35` (`STATE_NODE`, `STATE_MIX`).
  - Piste : une table colonne → ton, dont `ColumnDot`, le Gantt et le graphe des vagues dérivent.
- **1.4 Fiches de carte : deux fiches montées sur la même page, et un troisième rendu (forte). [toujours vrai] → #343.**
  - Les deux fiches : `board/CardDetail.tsx` via `CardPanel` et `CardSheetHost`, toutes deux montées par `routes/BoardPage.tsx:351-361`. `CardPanel` recode un tiroir alors que `shell/Drawer.tsx` existe.
  - Le troisième rendu, à ajouter à #343 : `panel/ProjectPane.tsx:446` (`SessionCard`, la carte « à plat » de la session). Il recopie le composant `Subtasks` : `ProjectPane.tsx:516` et `cards/CardSheet.tsx:215`, même hook, même barre.
  - Piste : une fiche, et un `CardSubtasks` partagé par la fiche et le panneau.
- **1.5 Ligne d'un worktree : au moins 6 rendus (moyenne). [toujours vrai] → #346.** `TableView`, `PortfolioWork`, `PortfolioCode`, `CodeGraph`, `Lane` (avec `code/TreeFacts.tsx`), `TravailIndex`. Le tiroir (`TreeDrawer.tsx:236`) a son propre `Fact`, distinct de celui de `TreeFacts.tsx:8`. Piste : un modèle de ligne et deux densités.
- **1.6 Nettoyer un worktree : deux dialogues (moyenne). [toujours vrai] → #346.** `WorktreeCleanupDialog.tsx`, appelé seulement par `code/CodeGraph.tsx:142` (monté par `overview/CodeInProgress.tsx`), contre `travail/CleanDialog.tsx`, appelé par `TravailActions.tsx:49` et `portfolio/PortfolioClean.tsx:27`. Piste : garder `CleanDialog`.
- **1.7 Jalon (moyenne). [aggravé] → #346 (étiquettes), #348 (chemins).**
  - Étiquettes : `code/MilestoneChip.tsx:11` (`MilestoneChip`) et `:37` (`MilestoneTag`), `board/BoardTile.tsx:13` (`BoardMilestoneTag`), plus une quatrième oubliée en première passe, homonyme : `inbox/AskInbox.tsx:171` (`MilestoneChip` local).
  - Chemins de jalon : `/p/${id}/timeline/${n}` en ligne 15 fois dans 13 fichiers. Deux `milestoneHref` locaux (`milestones/MilestoneGantt.tsx:113`, `overview/MilestoneBeacon.tsx:39`) portent le nom d'un helper sans rapport (`lib/new-milestone.ts:67`).
  - Chemins de conversation : `/p/${id}/c/${id}` en ligne 27 fois dans 22 fichiers malgré `conversationPath` (`lib/conversation-route.ts:11`), par exemple `travail/useTreeActions.tsx:42`, `CardDetail.tsx:191,380`, `CardThread.tsx:136,176`.
  - Piste : une étiquette `MilestoneTag`, `milestonePath()` et `conversationPath` partout.
- **1.8 Port (moyenne). [toujours vrai] → #346.**
  - `PortLink` : `automations/session-works/parts.tsx:104`.
  - `<a target=_blank>` brut : `automations/served/ServiceInstances.tsx:64`.
  - `Badge` : `routes/ServicesPage.tsx:352,710`.
  - Lien vers Actions : `code/ServiceMark.tsx`.
  - Piste : `PortLink` partout.
- **1.9 Environnement (faible). [toujours vrai] → #346.** `routes/ServicesPage.tsx:600` refait `EnvironmentIcon` (`components/Environment.tsx:17`).
- **1.10 Référence « #n titre » en ligne (faible). [toujours vrai] → aucune carte.** Environ 45 fichiers écrivent `#{….number}` (cartes et PR mêlées) ; `CardRef` n'est importé que dans 6. Exemple : `ProjectPane.tsx:462-463,469`.
- **1.11 Worktree disparu : trois marques, deux tons (moyenne). [nouveau, introduit par #316 et le lot] → #342 (à ajouter).**
  - Le bandeau est passé au neutre (`chat/WorktreeGoneNotice.tsx:41`, `GitMerge` en `ink-faint` : « rien n'est en panne »).
  - La colonne le marque d'un anneau ambre dessiné à la main (`sidebar/ConversationLine.tsx:256-266`, `border-caution`).
  - L'aperçu garde l'ancien `FolderX` ambre (`chat/SessionReference.tsx:54-55`).
  - Piste : une marque `WorktreeGoneMark` et un ton décidé une fois.
- **1.12 Non-lu sans point : règle répétée, une ligne l'oubliait (faible). [nouveau, lot] → #342 (à ajouter).**
  - `rowDotState` (`chat/Signals.tsx:170`) et un `sr-only` « non lu » sont recopiés dans `ConversationLine.tsx`, `SidebarActivity.tsx` et `activity/ActivityDialog.tsx`.
  - L'oubli du `sr-only` dans `ActivityDialog` a été corrigé dans le lot après cette passe.
  - Piste : une `RowMark` partagée qui porte le point et l'annonce.
- **1.13 Une session en ligne : 8 rendus, noms croisés (moyenne). [nouveau, préexistant ; le lot l'expose] → aucune carte.**
  - Les rendus : `sidebar/ConversationLine.tsx:45`, `SidebarActivity.tsx:298` (`ActivityLine`), `activity/ActivityDialog.tsx:302` (`SessionRow` local), `project/SessionRow.tsx:85` (`SessionRow` exporté), `sessions/SessionLine.tsx:44`, `travail/CommitSessions.tsx:164` (`SessionLine` local), `travail/StateBoard.tsx:87` (`SessionCard`), `TreeDrawer.tsx` (session du tiroir).
  - Le nom `SessionCard` de `ProjectPane.tsx:446` désigne une carte, pas une session.
  - Le lot a dû toucher trois de ces lignes à la main pour une même règle.
  - Piste : une `SessionLine` à deux densités (colonne, page), et renommer les homonymes.
- **1.14 Icône de nature d'une action en double (faible). [nouveau, préexistant] → aucune carte.** `portfolio/PortfolioActions.tsx:16` recopie `automations/ActionMarks.tsx:29` (`NatureIcon` exporté). Piste : importer celle d'`ActionMarks`.

## 2. Mêmes composants, noms différents

- **2.1 Sélecteurs du composer copiés-collés (forte). [toujours vrai] → #345.**
  - `chat/CardPicker.tsx:45-53`, `MentionPicker.tsx:46-54`, `SessionPicker.tsx:46-54`, `TokenPicker.tsx:49-57` : 78 à 87 lignes chacun, même listbox.
  - La liste de `writing/BriefField.tsx:296-340`.
  - Trois autres listbox maison : `RepoCombobox.tsx:129`, `panel/QuickOpen.tsx:105`, `settings-page/SettingsSearch.tsx:94`.
  - Piste : `ComposerSuggestList<T>`, puis les trois autres si la forme tient.
- **2.2 Onglets de panneau ×4 (forte). [toujours vrai] → #345.** `panel/SidePanel.tsx:671`, `vault/VaultPanel.tsx:232`, `panel/EditorPane.tsx:216`, `panel/git/HistoryView.tsx:234`, tous nommés `Tab`. `Tabs` du DS n'est utilisé qu'une fois (`routes/AgentsSettingsPage.tsx:52`), `tabItemClass` une fois (`places/PlaceShell.tsx:104`). Piste : `PanelTab` sur `tabItemClass`.
- **2.3 Aperçus au survol ×3 (moyenne). [toujours vrai] → #345.** `gantt/FloatingTip.tsx:21`, `board/CardRefPreview.tsx:39` (`useCardRefPreview`), `chat/SessionReference.tsx:100`. Piste : une primitive d'aperçu.
- **2.4 États vides et chargements (moyenne). [toujours vrai] → #345.**
  - `Empty` locaux : `tools/parts.tsx:64`, `vault/VaultPanel.tsx:424`, `travail/StateBoard.tsx:75`, `panel/ActionsPane.tsx:334` (`EmptyPane`).
  - 48 `animate-spin` dans 39 fichiers.
  - Les `<p>` vides en ligne n'ont pas été recomptés.
  - Piste : `EmptyState`/`PanelEmpty` du DS et un `InlineLoading`.
- **2.5 Titres de section (faible). [toujours vrai] → aucune carte.** Deux `SectionTitle` homonymes et différents (`panel/diff-parts.tsx:34`, `places/SectionTitle.tsx:11`), `settings/SectionHeader.tsx:11`, et 8 `Section` locaux (`ServicesPage`, `WorkingView`, `BranchesView`, `VaultPanel`, `tools/parts`, `Horizon`, `CardSheet`, `GestureView`). Piste : `places/SectionTitle` partout.
- **2.6 Lignes « libellé : valeur » ×4 (faible). [nouveau, préexistant] → aucune carte.** `Fact` dans `travail/TreeDrawer.tsx:236`, `code/TreeFacts.tsx:8`, `automations/ActionDetail.tsx:538`, `settings/AgentPanels.tsx:62`. Piste : un `FactList` partagé.

## 3. Primitives du DS recodées

- **3.1 Dialogues (forte). [toujours vrai, recompté] → #344.** 24 fichiers importent `@radix-ui/react-dialog` en direct (même nombre au 2026-12-02 : le « 22 » de la première passe était un sous-comptage). Le gabarit « feuille en bas au téléphone » (`inset-x-0 bottom-0`) est repris dans 11 d'entre eux. `ConfirmDialog` du DS sert 33 fois, mais seulement pour les confirmations. Piste : `Dialog`/`Sheet` partagé.
- **3.2 Popover Radix direct (moyenne). [toujours vrai] → #344.** `chat/ComposerSettings.tsx:2,330`, alors que le DS a `Popover`.
- **3.3 Boutons maison (moyenne). [toujours vrai] → #345.**
  - `automations/ActionGestures.tsx:31,39` (`quietGestureClass`, `outlineGestureClass`), utilisés dans 5 fichiers.
  - `toolbar/OneLineToolbar.tsx:130` (`IconTool`).
  - Les boutons du panneau git.
  - Le lot retire les deux boutons maison de `TurnNav`. Il reste le bouton rond « en bas » (`ConversationPage.tsx:1413`), jumeau de celui de `PullToRefresh.tsx:136`.
- **3.4 Contrôles segmentés et choix du CLI (moyenne). [aggravé : plus large que relevé] → #345 (`SegmentedControl`), #346 (deux sélecteurs).**
  - Segmenté à la main : `panel/ProjectPane.tsx:143-150`.
  - Thème, deux fois, en boutons `aria-pressed` : `sidebar/AccountMenu.tsx:121-135`, `routes/AppearanceSection.tsx:80-95`.
  - Le CLI se choisit de cinq façons, toutes préexistantes : `SegmentedControl` (`project-settings/AgentSettingRows.tsx:87`), `ChoiceList` (`settings/LayeredSettings.tsx:76`, `AgentPicker`), `Select` (`board/CardMilestone.tsx:288`), boutons à la main (`automations/ActionEditor.tsx:331-346`), `Tabs` (`AgentsSettingsPage.tsx:52`).
  - Piste : un `AgentPick` unique, décliné en `SegmentedControl` ou `Select` selon la place.
- **3.5 Champs de recherche à la main ×11 (moyenne). [toujours vrai] → #345.** `ArrangeConversation`, `panel/SearchPane`, `panel/QuickOpen`, `board/CardChooser`, `chat/SkillsInventory`, `toolbar/OneLineToolbar`, `CommandPalette`, `chat/ThreadSearch`, `settings-page/SettingsSearch`, `panel/git/SearchView`, `chat/SettingsPanel`. Piste : `Field icon hideLabel`.
- **3.6 Cases à cocher nues et `<select>` natifs (faible). [aggravé : plus large que relevé] → #345 pour les `<select>` (à ajouter) ; aucune carte pour les cases.**
  - `type="checkbox"` dans 11 fichiers (`ProjectPane`, `RunPanel`, `CardSheet`, `MemoryPanel`, `CleanDialog`, `UpdateDialog`, `SkillUpdates`, `CatalogDialog`, `ElicitationPrompt`, `RestoreCheckpointDialog`, `ApiTokensSettingsPage`).
  - Trois `<select>` natifs, pas un, alors que le DS a `Select` : `routes/ArtifactsPage.tsx:52`, `chat/ElicitationPrompt.tsx:264`, `settings-page/SettingsPage.tsx:162`.
- **3.7 Deux stratégies de clic droit (faible). [toujours vrai] → aucune carte.** `ContextMenu` du DS contre `sidebar/row-menu.ts` par faux keydown (utilisé par `ConversationLine` et `PlaceProjects`).
- **3.8 Taille d'élément observée à la main ×10 (faible). [nouveau, le lot en ajoute un] → aucune carte.** `new ResizeObserver` dans `ConversationPage.tsx:723` (nouveau), `SidebarActivity.tsx:236`, `EditorPane.tsx:80`, `GitPane.tsx:395`, `TerminalView.tsx:210`, `ImageView.tsx:194`, `ActionsPane.tsx:372`, `ActionEditor.tsx:200`, `WaveGraph.tsx:60`, `ConversationMinimap.tsx:50`. Piste : `useElementSize(ref)`.

## 4. Code mort et commentaires faux

- **4.1 `automations/ActionEditorDrawer.tsx` (forte). [toujours vrai] → #346.** Seule sa story l'importe. `ActionEditor.tsx:97` le cite encore en commentaire.
- **4.2 Exports utilisés seulement dans leur fichier (faible). [non recompté] → aucune carte.**
- **4.3 Commentaires contredits par le code (faible). [toujours vrai] → #343 pour `CardDetail.tsx:28` (« une seule fiche ») ; aucune carte pour `travail/CleanDialog.tsx:15` (« le seul »), qui suivra #346.**

## 5. Formats dans les composants

- **5.1 Dates et heures formatées sur place (moyenne). [nouveau dans ce rapport, préexistant] → #347 (à ajouter).**
  - `dayTitle` et l'heure de `portfolio/PortfolioWork.tsx:164,177` recopient `dayLabel` et `timeOf` d'`activity/ActivityRail.tsx:167,176`.
  - Une trentaine de `toLocaleString(locale(), …)` en ligne, par exemple `CardThread.tsx:111`, `MessageBubble.tsx:20`, `Instructions.tsx:114`, `VaultPanel.tsx:395`, `DraftConversationPage.tsx:49`.
  - `ServicesPage.tsx:418,460,528,630` sans `locale()`.
  - `useDuration` local : `ServicesPage.tsx:281`.
- **5.2 Pluriels maison (moyenne). [nouveau dans ce rapport, préexistant] → #347.**
  - Deux helpers `plural` locaux, dont un exporté : `WorktreeCleanupDialog.tsx:22`, `project/MilestoneBanner.tsx:51`.
  - 14 ternaires `count > 1 ? '….many'`, par exemple `ArchiveRequestsDialog.tsx:59`, `inbox/AskInbox.tsx:95,231`, `ProjectPane.tsx:412`, `CardSheet.tsx:334`, `chat/McpControl.tsx:302,341,346`, `ToolCall.tsx:617`.
  - Ailleurs, 65 fichiers passent par `pluralOf`.

## Écarts avec les cartes

- **#342** : ajouter `ProjectPane.tsx:189` (8e table), le worktree disparu (1.11) et la marque partagée du non-lu (1.12). Signaler que le nom `SessionStateDot` est déjà pris (`SessionLine.tsx:29`).
- **#343** : ajouter le troisième rendu de carte de `ProjectPane.tsx:446` et le `Subtasks` en double (`ProjectPane.tsx:516` / `CardSheet.tsx:215`).
- **#344** : corriger le compte, 24 fichiers et non 22.
- **#345** : ajouter les trois `<select>` natifs, les trois listbox hors composer (`RepoCombobox`, `QuickOpen`, `SettingsSearch`), le bouton rond flottant en double, `Fact` ×4.
- **#346** : élargir « deux sélecteurs de CLI » à cinq. Ajouter la quatrième étiquette de jalon (`AskInbox.tsx:171`), `NatureIcon` en double et la ligne de session à 8 rendus (1.13), ou ouvrir une carte à part pour cette dernière.
- **#347** : la carte ne cite que `web-lib.md`. Y ajouter le côté composants (5.1, 5.2).
- **#348** : dire explicitement qu'elle couvre aussi les 27 `/p/…/c/…` et les 15 `/timeline/…` écrits en ligne dans les composants.
- **Aucune carte, à ranger dans une petite carte « reliquats »** : `CardRef` partout (1.10), titres de section (2.5), cases à cocher (3.6), clic droit (3.7), `useElementSize` (3.8), exports morts (4.2).
- **Lot #353, avant fusion** : rebaser `ConversationPage.tsx` et `display-settings.ts` sur #349, qui retire `useTicker`, les clés littérales et les accès directs à `localStorage`.
