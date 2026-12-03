# Audit des runners d'agents et des environnements (2026-12-02)

Chemins relatifs à `apps/server/src/`. Déjà en commun : `interactions.ts`, `outgoing.ts`, `session-close.ts`, `tool-durations.ts`, `process-env.ts`.

## À traiter en premier

1. **Bug probable : images en ligne en mode confiné pour Codex et OpenCode.** `shareAttachments` ne copie pas les images en ligne (« le serveur la lit sur l'hôte ») : vrai pour Claude et Grok (base64), faux pour Codex (`localImage`, `codex/runner.ts:152-156`) et OpenCode (`file://`, `opencode/runner.ts:830-837`), dont le CLI lit le fichier alors que le dossier n'est pas monté (`confined/scope.ts:106`).
2. **Garde-fou d'interruption de Codex** : à l'échéance, `setStatus('idle')` sans `turn.completed` (`codex/runner.ts:1479-1484`) ; le web peut garder l'indicateur actif.
3. Un client JSON-RPC unique pour Codex et ACP.
4. Une interface commune `ProjectContainers`.
5. Les dossiers ouverts à l'agent décidés en un seul endroit.

## 1. Cycle de tour

- **Garde-fou d'interruption ×4, comportements différents (forte).** `claude/runner.ts:90,429-453,1384-1395`, `codex/runner.ts:115,1459-1491`, `opencode/runner.ts:62,986-1009`, `grok/runner.ts:103,982-1010`. Expiration des demandes en attente : Grok toutes, Codex `asyncQuestions` seulement, Claude aucune. Piste : `TurnGuard` qui émet toujours `turn.completed`.
- **`stopReason` non normalisé (moyenne).** Claude `subtype` brut, Codex `turn.status`, OpenCode normalisé, Grok partiel. Piste : `toStopReason`, union fermée.
- **Outils restés ouverts fermés en fin de tour seulement par OpenCode et Grok (moyenne).**
- `beginTurn` identique ×3, Claude ignore `hasBlocking` (faible).

## 2. Mort du process et erreurs

- **`onProcessExit` copié ×3 (moyenne)** : `codex/runner.ts:510-532`, `opencode/runner.ts:300-319`, `grok/runner.ts:412-434`. Codex et OpenCode ne joignent pas la fin de stderr ; Claude marque `recoverable: false`. Piste : `reportUnexpectedExit`.
- `notice()` et l'enveloppe `translation_failed` copiés ; **Claude n'a pas l'enveloppe** (`claude/runner.ts:350-351`) : une exception de traduction tue la session (faible, à vérifier).
- Conversion des codes d'erreur ×2 (`codex/errors.ts`, `opencode/errors.ts`), Grok brut (faible).

## 3. Transports JSON-RPC

- **`codex/app-server-client.ts` et `acp/client.ts` presque identiques (forte).** Écarts : queue stderr, fermeture douce, réponses annulées, délai optionnel. Piste : `JsonRpcStdioClient`.
- Queue de stderr réécrite une troisième fois dans `claude/spawn.ts` (faible).

## 4. Construction du lancement

- **Dossiers ouverts à l'agent différents par runner (forte).** Claude : tout ; Codex : sans pièces jointes ni mémoire ; OpenCode : sans `workTrees` ; Grok : rien. Piste : `ctx.extraDirectories(config)`.
- **Prompt système injecté à des moments différents (moyenne).** Grok seulement à `session/new` : une reprise garde l'ancien SOLERA.md. Codex a une consigne en dur que les autres n'ont pas.
- Env des sondes : `opencode/probe.ts`, `codex/model-catalog.ts:36` ne passent pas par `agentProcessEnv` (faible).
- `configuredBinary`/`INSTALLER_BINARY` en double (grok, opencode) (faible).

## 5. Permissions, questions, plans

- **Validation du plan (moyenne)** : Grok écrit `followUpMode` brut au journal (`grok/runner.ts:1074-1077`), Claude le normalise.
- Réponses d'élicitation ×3, conversions `AgentQuestion[]` ×4 (faible).

## 6. Messages, commandes, catalogues

- **Catalogue relu par le runner (moyenne)** : `grok/runner.ts:356-363` contre `grok/catalog.ts` ; `opencode/runner.ts:242-257` contre `opencode/adapter.ts:213-218`.
- `message.completed` utilisateur ×6, `parseSlashCommand` ×2, dédoublonnage `lastMcpPayload` ×2, `background.updated: []` seulement Claude (faible).

## 7. Helpers

DTO `unavailable` de `describeEdit` ×3, `file.edited` ×3, `fields()`/`text()` ×2, ensemble borné ×3, `ClaudeAuthReader`/`CodexAuthReader` identiques, `grok/auth.ts`/`opencode/auth.ts` lisent l'hôte en ignorant `cli.environment` (faible).

## 8. Fournisseurs d'environnement

- **`Devcontainers` et `PodEnvironments` : même cycle de vie, pas d'interface (forte).** Maps d'état, `status`, `startupLog`, `forget`, `ensureRunning`, `start` et journal, hash `instance`, `agents.ensure`, `target()`, `probe()` recopiés ; `environments.ts:70-150` fait des `if (this.pods)` partout. Piste : interface `ProjectContainers` + base commune.
- **Script de reap copié avec des différences (moyenne)** : `devcontainer/environment.ts:280-293`, `kubernetes/environment.ts:274-284`.
- Plomberie `spawnPty`/`exec` ×3-4, `maxBuffer` et `killSignal` divergents (faible à moyenne).
- **Méthodes hors contrat appelées par `instanceof` (moyenne)** : `shareAttachments` (`session-manager.ts:1113`), `forwardedPorts` (`conversations.ts:797`).
- `PodEnvironment` sans `urlFromHost` (latent, masqué par le refus des agents non-Claude).
- `pathInside`/`pathOutside`/`urlOfHost` identités recopiées (faible).

## 9. Rangement

Commentaire orphelin `codex/runner.ts:109-113` ; `resolveElicitation` inutile (`opencode/runner.ts:795-798`) ; `CLIENT_INFO` à remonter de `codex/` ; `toSlashCommands` exporté du runner OpenCode vers son catalogue ; une dizaine d'exports internes à désexporter.
