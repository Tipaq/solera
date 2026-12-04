# Audit du serveur, hors agents (2026-12-02)

Chemins relatifs à `apps/server/src/`.

## 1. Processus et git

- **`git()` recopié dans ~15 fichiers (forte).** `git.ts`, `git-write.ts`, `git-rebase.ts`, `git-graph.ts`, `git-conflicts.ts`, `commit-turn.ts`, `cards/close.ts`, `cards/parent-branch.ts`, `worktrees/revive.ts`, `worktrees/release-merged.ts`, `vault/git.ts`, `reviews/reviews.ts`, `skill-library/sources.ts`, `devcontainer/worktree-links.ts`, `journal.ts`. Délais, `maxBuffer`, `GIT_TERMINAL_PROMPT=0` et `core.quotePath=false` divergent ; retours string, `{ok, stdout}` ou boolean. Piste : `git/exec.ts` (`git`, `gitOk`, `gitLines`, `GitError`).
- Config git lue en synchrone ×2 (`session-manager.ts:2676`, `confined/scope.ts:16-30`) (moyenne).
- `gitMessage()` ×2 (`git.ts:213`, `git-write.ts:112`) ; `parseNumstat` ×3 et `MAX_DIFF_BYTES` ×2 ; `worktree list --porcelain` lu ×3 (moyenne).
- Branche courante lue de trois façons (faible).
- **`gh` appelé à la main ×3 (moyenne)** : `reviews/forge.ts:110`, `issues/github.ts:114`, `reviews/pull-requests.ts:52`.
- `systemctl` appelé séparément ×3 (faible).

## 2. Événements vers le client

- **Deux mécanismes pour `lists-changed` (forte).** Liste blanche de routes dans `ws/hub.ts:36-73,110-119` et 11 `statusBus.emit('lists')` explicites. Une route renommée sort silencieusement de la liste. Piste : émission explicite seulement.
- `statusBus` non typé (`session-manager.ts:259`) (moyenne).

## 3. Chemins et visibilité

- **Test de visibilité d'un projet recopié ~25 fois (forte)** alors que `projects/scope.ts:19` existe ; plus 9 `loadProject`/`requireProject` locaux. Piste : `requireVisibleProject`.
- Portées de dossier en double (`ws/hub.ts:78-88`, `workspace-scopes.ts:26`) ; `projectCwd` ne vérifie pas `directoryGone` (moyenne).
- **Sous-dossiers de données hors de `Paths` (moyenne)** : `terminals`, `design-systems`, `prototypes`, `process-origins`, `schedule-state`, `container-agents`, `bin`, clés push ; `secret.key` construit ×2.

## 4. HTTP, erreurs, logs

- `request.params as` 204 fois sans zod, `request.query as` 24 fois (faible à moyenne).
- `badRequest('git_failed', …)` ×10 (`git-views.ts`, `git-actions.ts`) ; `err instanceof Error ? …` ×86. Piste : traduire `GitError` dans `http/errors.ts` (moyenne).
- Classes d'erreur en double : deux `ForgeError`, quatre « refus » (moyenne).
- Pino et `console.warn` mêlés (`session-manager.ts`, `worktrees/status-service.ts`…) (moyenne).

## 5. Outils MCP (`mcp/solera-mcp.mjs`, 4674 lignes)

- **Le MCP écrit en SQL brut et recopie le serveur (forte).** `session_messages`, `session_watches`, `card_notes`, `project_images`, `instructions` ; `saveInstructions`, `projectInstructionsMode`, `delete_memory` et leurs constantes recopiés. Piste : tout par `agent_requests`, ou exception documentée.
- **Constantes recopiées « d'accord avec » (moyenne)** : ~15 `MAX_*` (l. 263-430). Piste : importer le protocole ou tester l'égalité.
- **Outils qui se recoupent (moyenne).** Cartes : `create_card`/`propose_cards`/`promote_subtask`, `edit_subtasks` contre `request_card_change.add_subtasks`, `move_card` contre `request_card_change.column`, `link_card` contre `relate_cards` (nommage), `add_card_note` contre `append_card_description`. Instructions : `write_` contre `edit_`. Sessions : `list_sessions`/`count_active_sessions`, `send_`/`broadcast_session_message`, `read_session_messages`/`read_conversation`. Planification : `schedule_task` contre `register_action` planifiée. Accords : quatre familles, quatre chemins de réponse (`request_decision`, `move_conversation`, `request_card_change`, `propose_cards`), plus les revues.
- **Le `switch` de réponse permission/question/plan/élicitation ×3 (forte)** : `http/v1/tasks.ts:378-410`, `agent-requests.ts:713-742`, `http/routes/conversations.ts` (~1204). Piste : `sessions.reply(...)`.
- **Notes de carte insérées en ~15 endroits, `session_messages` en 6 (moyenne).** Piste : exporter `addCardNote()` et `postSessionMessage()`.

## 6. Routes incohérentes (faible)

`:projectId` contre `:id` ; `PUT` contre `PATCH` pour les instructions ; `POST …/remove` au lieu de `DELETE` (push) ; trois formes de connexion des comptes ; trois routes de services qui se recoupent ; trois routes de prompts ; `?projet=` en français.

## 7. Types redéfinis (moyenne)

`DiffFile` = `DiffFileDto` ; `PromptKind`, `PendingKind` = `TaskPendingDto['kind']` ; `TreeScope` ; `QueuedMessage` homonyme de forme différente ; `CloseTarget` = `CARD_CLOSED_COLUMNS`.

## 8. Helpers (faible)

`clip()` ×4, `shellQuote()` ×2, dossiers `git-credential/` et `git-credentials/`.

## 9. Code mort

`git.ts:551-572` (`readHeadCommit`, `HeadCommit`) ; `forgetRemoteReads` testé seulement ; exports internes à désexporter.
