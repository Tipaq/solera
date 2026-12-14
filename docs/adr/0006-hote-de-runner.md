---
status: proposed
date: 2026-12-14
---

# Les runners quittent le process du serveur

Aujourd'hui chaque `AgentRunner` vit dans le process du serveur, et ses CLI en sont des enfants. Un redémarrage du serveur (une mise à jour, un plantage, un `systemctl restart`) tue tous les agents : le démarrage marque leurs conversations `interrupted`, et le tour en cours est perdu. Le plan de production (#396, D4) sépare les runners du serveur : le serveur garde l'état et les identifiants, les runners portent les agents et survivent à ses redémarrages.

On décide qu'un **hôte de runner**, un process Node à part, porte les runners d'un environnement, et qu'il **se connecte lui-même au serveur**.

## La coupure

- **Au-dessus de l'adaptateur.** L'hôte porte l'`AgentRunner` entier (adaptateur, SDK, CLI), ses PTY et leurs enfants. Le SDK de Claude ne sait pas se rattacher à un CLI déjà lancé : couper plus bas obligerait à relancer le CLI à chaque redémarrage du serveur, c'est-à-dire à perdre le tour.
- **Côté serveur, un `RemoteRunner`** implémente `AgentRunner` et relaie chaque méthode à l'hôte. Le gestionnaire de sessions ne voit pas la différence : l'invariant I3 tient.
- **Côté hôte, un `RunnerContext` reconstruit.** Les runners ne dépendent que de lui, ce qui rend la coupure possible sans toucher aux quatre runners. Ses écritures (`emit`, `setStatus`, `setAgentSessionId`, `updateConfig`, demandes de permission) deviennent des événements de l'hôte. Ses lectures (`resolveMcpServers`, `skillRoots`, `memoryDir`, `projectOverview`, `maskedInstructionRoots`, `workTrees`) sont des fonctions synchrones d'une configuration : le serveur les calcule pour la configuration qu'il envoie, au lancement et à chaque `applyConfig`, et l'hôte rend l'instantané qui correspond (réglages poussés). `sessionReferenceContext` est calculé par le serveur et voyage avec le message.
- **Les demandes de permission** reçoivent leur identifiant de l'hôte et deviennent l'événement `permission.opened` ; la réponse revient par un appel. Rien de synchrone ne traverse la connexion.

## Topologie

- **Un hôte par environnement actif** (D4) : sur une machine, un hôte pour toutes les sessions non confinées de l'hôte. Une session confinée aura son hôte dédié, confiné par srt (#415) ; les conteneurs et les pods auront le leur (#416). Tant qu'un environnement n'est pas porté, ses runners restent dans le serveur, comme avant.
- **Le serveur lance l'hôte détaché** (`setsid`, sa propre sortie dans un fichier de log), et lui passe son jeton par stdin, jamais par l'argv ni l'environnement. L'hôte survit donc à la fin du serveur. Sous une unité systemd, il prend son propre scope (`systemd-run --user --scope`), hors du groupe de contrôle du service ; sous launchd, sa propre session suffit, launchd ne tuant que le groupe de process du job. Le mode d'arrêt du service ne change pas : les autres enfants du serveur (terminaux, services, serveurs de dev) meurent avec lui, comme avant. Un hôte déjà vivant est réutilisé : le serveur ne lance un hôte que s'il n'en a aucun de connecté pour cet environnement.
- **Le bundle** : un fichier JavaScript construit avec ses dépendances, et le Node qui le lance. Sur l'hôte, c'est le Node du serveur ; dans un conteneur, un Node à lui, monté en lecture seule comme les CLI (environ 80 Mo, mesuré dans le plan).

## La connexion

- **L'hôte appelle le serveur**, par WebSocket sur `GET /api/v1/runners/connect`, sur le port principal pour l'hôte de la machine, qui tourne à côté du serveur. Le port des agents (#716) ne sert que le MCP en HTTP : les hôtes des pods (#416) devront y ajouter cette route et le WebSocket. Le serveur n'a jamais à joindre l'hôte : rien à ouvrir dans un pod, rien à retrouver après un redémarrage. Un serveur qui revient voit ses hôtes revenir, l'hôte réessayant avec un délai croissant plafonné.
- **Protocole versionné** : un entier `RUNNER_PROTOCOL_VERSION` dans `@solera/protocol`. L'hôte l'annonce dans son `hello`, le serveur accepte sa version et la précédente, et refuse les autres avec un code qui dit laquelle il attend. La CI fait tourner un hôte de la version N-1 contre le serveur N.
- **Tout ce qui arrive est validé** par zod, événements compris (`soleraEventSchema`). Un message invalide coupe la connexion de l'hôte et se journalise ; il n'est jamais écrit à moitié.

## Le spool et l'acquittement

- L'hôte écrit chaque événement dans un **spool local**, numéroté par une séquence propre à l'hôte, avant de l'envoyer. Coupé du serveur, il continue d'écrire : les agents travaillent sans lui.
- Le serveur **écrit l'événement au journal et retient la séquence dans la même transaction SQLite**, puis acquitte. À la reconnexion, l'hôte renvoie tout ce qui n'est pas acquitté ; le serveur ignore ce qui est au-dessous de la séquence retenue. Une seule fois au journal, même si l'acquittement s'est perdu.
- L'hôte tronque son spool à chaque acquittement.

## La reprise au redémarrage

- Au démarrage, le serveur ne marque plus `interrupted` les conversations portées par un hôte : il leur laisse un délai de grâce. Un hôte qui revient annonce ses conversations dans son `hello` ; le serveur les rattache à un `RemoteRunner` neuf. Celles qu'aucun hôte n'a réclamées à la fin du délai sont marquées `interrupted`, comme avant.
- Les **jetons MCP** des sessions survivent eux aussi : le CLI garde celui qu'il a reçu. Ils sont gardés en base, hachés, et révoqués à l'arrêt du runner.

## La confiance

- L'hôte n'est **pas de confiance** : il tourne dans la frontière de l'agent. Son jeton, propre à lui et gardé haché en base, ne vaut que pour la connexion des runners, et seulement pour les conversations que le serveur lui a confiées. Un événement pour une autre conversation est refusé et coupe la connexion.
- Les identifiants restent au serveur : l'hôte ne reçoit que ce que le runner recevait déjà (environnement du compte, jetons MCP de ses sessions).

## Le cycle de vie

- L'hôte arrête un runner quand le serveur le lui demande (bouton Stop, inactivité : le serveur garde ces règles).
- **Orphelin et inactif**, il s'arrête seul : sans serveur depuis longtemps (24 h par défaut) et sans tour en cours. Un tour en cours le garde vivant, son spool attend le serveur.
- L'arrêt du serveur n'arrête plus les hôtes. Les arrêter tous reste un geste explicite (D14 pour l'app desktop).

Écartés :

- **Couper sous l'adaptateur** (le serveur garde l'adaptateur, l'hôte ne porte que le process du CLI) : le SDK de Claude ne se rattache pas à un CLI vivant.
- **Le serveur qui joint l'hôte** : il faudrait retrouver chaque hôte après un redémarrage, et ouvrir un port dans chaque conteneur et chaque pod.
- **Un hôte par conversation partout** : 80 Mo par session au lieu de 80 Mo par environnement. Gardé pour les seules sessions confinées, où l'hôte porte le bac à sable.
- **Acquitter avant d'écrire au journal** : un plantage entre les deux perdrait l'événement.
