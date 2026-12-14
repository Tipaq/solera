# Glossaire

**Artefact** — un fichier que l'agent livre à l'utilisateur par l'outil MCP `share_artifact`, pour qu'il le voie et le télécharge depuis la session. C'est une copie figée au moment du partage, stockée une seule fois par empreinte sha256, et qui survit à la suppression de la session. À ne pas confondre avec une *pièce jointe*, qui va dans l'autre sens (de l'utilisateur vers l'agent) et suit sa session, ni avec un lien de chemin, qui pointe vers le fichier vivant du workspace.

**Carte** — un travail du projet, distinct des sessions qui l'exécutent : elle leur survit et en porte plusieurs. Une carte est récursive : elle se découpe en *sous-cartes*. Une carte qui a des sous-cartes est leur *carte mère* (ou *parente*). On ne dit plus « jalon » : une carte mère n'est qu'une carte, ni « board » : on parle des cartes du projet, ou de son onglet Cartes. Dans le code : `cards`.

**Sous-carte** — une étape d'une carte, qui est elle-même une carte. Une sous-carte n'implique pas une session : la session de la carte mère peut la terminer elle-même. « Lancer » fait partir les sous-cartes prêtes, vague par vague, selon leurs liens « bloque ». Les anciennes « sous-tâches », des cases `- [ ]` dans la description, ont été migrées en sous-cartes (#450).

**Session** — un échange entre l'utilisateur et un agent, dans un CLI, que Solera garde et laisse reprendre. C'est le seul mot de l'interface et des textes des agents : ni « fil », ni « conversation ». Le code et l'API gardent `conversation` (`conversations`, `/api/conversations`, `read_conversation`). À ne pas confondre avec la *session du CLI* (l'identifiant de reprise de Claude Code, Codex…), qu'une session Solera porte.

**Paramètres** — la page des choix du compte, de l'instance ou d'un projet (« Paramètres du projet »), et chacun de ces choix (« un paramètre »). On ne dit plus « réglage ». Dans le code et les routes : `settings`, `/cartes/:id/reglages`.
