---
status: accepted
date: 2026-11-30
---

# Environnements d'exécution sous Kubernetes : un pod par dev container, sans Docker

Solera tourne désormais dans le cluster k3s du serveur de Tim, `tipaq-server` (chart `deploy/helm/solera`, opérateur Tailscale, `server-infra` runbook 011 étape 10). Cette instance remplacera à terme celle du PC. Tim veut y créer et développer des projets de toutes les piles (Node, Python, Rust, PHP…), avec des serveurs de dev et leur HMR, depuis le PC comme depuis le téléphone.

Dans le conteneur de Solera, les agents n'ont que l'image : Node, npm et git, sans root et sans Docker. L'environnement « dev container » de l'[ADR 0001](0001-environnements-d-execution.md) passe par `@devcontainers/cli`, donc par Docker, que le serveur doit perdre (`server-infra` ADR-0003). Et parce qu'ils tournent dans le même conteneur que le serveur, les agents lisent la base, `secret.key` et les connexions de tous les CLI. Un build qui déborde de la limite mémoire tue Solera et toutes les sessions d'un coup (#302).

On ajoute un **fournisseur d'environnement « pod Kubernetes »**. C'est le même « où » que le dev container de l'ADR 0001, sur un autre moteur : le `devcontainer.json` reste la source de vérité, et seul le fournisseur change. Le serveur et l'interface restent dans le pod de Solera ; les CLI des agents, leurs terminaux et leurs serveurs de dev tournent dans des pods à part.

## Les décisions

- **Un pod par dev container de projet**, partagé par les sessions non confinées du projet, comme le conteneur du projet de l'ADR 0001. L'image est celle du `devcontainer.json` du dépôt, ou celle du `devcontainer.json` gardé par Solera pour un projet qui n'en a pas : **une pile par dépôt**, jamais une image qui réunit toutes les piles. Revu le 2026-12-14 (#741) : le pod s'arrête après `environments.idleMinutes` (30 par défaut, 0 l'éteint) sans session vivante, sans terminal (les actions et les services lancés par l'utilisateur en sont), sans démarrage en cours et sans personne branché de l'extérieur sur son aperçu ; le pod des sessions hors projet suit la même règle. La session suivante le recrée, les volumes de ses services gardés ; Services annonce l'échéance et dit l'arrêt.
- **Le code est monté, pas construit.** Le dépôt et les worktrees sont montés en direct dans le pod, aux mêmes chemins que dans le pod de Solera, pour que les liens git des worktrees restent valides. Les worktrees vivent dans le volume de données (`<données>/worktrees`), les dépôts dans celui des projets : le pod monte les deux. L'agent édite, le serveur de dev surveille le même système de fichiers, et la HMR marche sans reconstruction.
- **Lancer passe par l'API `exec` de Kubernetes**, PTY compris : `spawn`, `spawnPty` et `exec` du contrat `EnvironmentProvider` deviennent des `exec` dans le pod. (Remplacé par #652 : tout passe par l'hôte de runner du pod, voir l'ADR 0006.) Le CLI de l'agent vient, comme dans l'ADR 0001, du volume de données de Solera, monté en lecture seule. Rien n'est installé dans l'image.
- **Les services docker-compose** du projet (Postgres, Redis…) deviennent des conteneurs du pod du projet, ou des pods voisins. Comme dans l'ADR 0001 : partagés par les sessions non confinées, une copie à chaque session confinée (sans réglage depuis #409). Choisi à la livraison (#311) : des **conteneurs du pod**, pas des pods voisins. Ils partagent son réseau, chaque nom de service y mène à la boucle locale (`hostAliases`), et la NetworkPolicy n'a pas à ouvrir un pod à l'autre. Solera lit lui-même les fichiers compose, sans `docker compose config`. Les services tournent sous l'uid 1000 du pod, et leurs volumes sont des `emptyDir`, qui vivent autant que lui : un pod recréé repart de bases vides. Partagés, ils sont dans le pod du projet ; une copie par session, dans le pod éphémère de la session. Une session confinée ne peut pas joindre ceux du pod du projet, que la NetworkPolicy ne lui ouvre pas : elle prend toujours sa copie (décision de Tim du 2026-12-03, #380). Une session de dev se contente en général d'une base vide. Le pod éphémère ne redémarre aucun conteneur : un service qui s'arrête y reste arrêté. Revu le 2026-12-03 (#386) : les volumes nommés des services **partagés** du pod du projet se montent depuis `solera-data`, sous `service-data/<projet>/<volume>`, et survivent au pod comme des volumes Docker ; Services les efface à la demande (« Réinitialiser les données »), et ils partent avec le projet. Les volumes anonymes et ceux d'une copie par session restent des `emptyDir`.
- **Une session confinée a son pod éphémère**, sur la même image, avec son seul worktree monté, supprimé à la fin de la session, comme le conteneur éphémère de l'ADR 0001. Il remplace aussi bwrap dans le cluster, où les espaces de noms utilisateur non privilégiés ne sont pas garantis (Ubuntu 24.04 les restreint).
- **Les images ne se construisent pas sur le serveur.** Un `devcontainer.json` qui demande un `Dockerfile` ou des features se **préconstruit en CI** (action `devcontainers/ci`), et l'image est poussée sur un registre (ghcr). Le pod ne fait que la tirer. C'est la pratique que recommande la spec des dev containers, et elle évite un constructeur privilégié dans le cluster. Le `devcontainer.json` gardé par Solera part d'images de base toutes faites.
- **Un namespace verrouillé, pas un équivalent root.** Les pods d'environnement vivent dans un namespace dédié, `solera-envs`. Ce sont des garde-fous que Kubernetes fait respecter lui-même, pas Solera, sur le modèle de Coder, Actions Runner Controller ou Tekton :
  - le compte de service de Solera n'a de droits que dans ce namespace : pods, journaux, et ses Services d'aperçu. Pas de Secret (revu par #652 : un Secret par pod, le boot de son hôte de runner, voir l'ADR 0006). Plus de `pods/exec` depuis #654 : tout ce qui tourne dans un pod passe par son hôte de runner ;
  - le namespace impose **Pod Security « restricted »** : ni pod privilégié, ni dossier de l'hôte, ni root, ni capacité Linux, même si Solera est compromis ;
  - un **ResourceQuota** et un **LimitRange** le plafonnent ;
  - une **NetworkPolicy** n'ouvre que la sortie vers internet et le MCP de Solera, pas l'API Kubernetes ni les autres services du cluster ;
  - les pods d'agents ne reçoivent **aucun jeton de compte de service**.
- **La mémoire se règle par projet.** Chaque pod d'environnement a sa limite, réglable dans les réglages du projet, à l'intérieur du quota du namespace. Un dépassement ne fait tomber que les sessions de ce projet. Le pod de Solera n'a plus à porter les agents et redescend à 1 ou 2 Gio. Pas de plafond de sessions, ni par projet ni pour l'instance (décision du 2026-12-01, #310) : une session est admise tant que la mémoire du pod où elle tournera, ou celle de Solera, peut la loger ; sinon les sessions au repos s'arrêtent d'abord, puis la nouvelle est refusée avec ce qu'il reste. La limite réglée couvre tout le pod : le dev container reçoit ce que ses services docker-compose lui laissent.
- **L'aperçu passe par le tailnet, en TCP brut.** Chaque environnement a un Service publié sur le tailnet par l'opérateur Tailscale (`loadBalancerClass: tailscale`), par exemple `syncwave-dev.taildd6425.ts.net`. Solera y ajoute les ports qu'il détecte déjà (`forwardPorts`, détection des ports ouverts). Pas de proxy HTTP : la HMR et ses WebSockets passent telles quelles. L'ACL du tailnet limite ces machines (`tag:solera-dev`) aux appareils de Tim, comme Solera.
- ~~**Le mode hôte reste**~~ (retiré le 2026-12-14, voir l'amendement plus bas), pour un projet sans dev container : il tourne dans le pod de Solera. On sait que ses agents y voient Solera, comme sur le PC. En attendant les pods d'environnement, l'image de Solera est enrichie des outils de base (compilateurs, `python3`, `pnpm`, `gh`, `mise`) et son HOME devient persistant, pour que les agents installent eux-mêmes ce qui manque sans root.

## Options écartées

- **Docker dans le pod de Solera (sidecar Docker-in-Docker)** : il faut un conteneur privilégié, et un agent qui lance `docker run --privileged` devient root sur le serveur, donc sur tout le cluster et ses secrets. Tim refuse de donner aux agents l'équivalent de root.
- **Docker rootless sur l'hôte, branché sur Solera** : une évasion ne donne qu'un utilisateur sans droits, mais il faut monter son socket et un dossier de l'hôte dans le pod de Solera, et faire correspondre les chemins de l'hôte et du pod. On mêle deux moteurs pour garder un outil que le serveur doit perdre. Son seul vrai usage, construire les images, va en CI.
- **Solera hors du cluster, sur l'hôte comme sur le PC** (`install.sh`, systemd, Docker gardé) : c'est la parité immédiate avec le PC, mais les agents sont alors l'utilisateur de l'hôte, et l'on revient sur l'ADR-0003 de `server-infra`.
- **Une image unique avec toutes les piles** : lourde, toujours en retard d'une version, et contraire au « une pile par dépôt » des dev containers.
- **L'aperçu par un reverse proxy sous un chemin** (`/preview/5173/`) : plus simple, mais il casse souvent la HMR et les chemins absolus des frameworks.
- **gVisor pour les pods d'agents** : il intercepte les appels système, ce qui ralentit nettement les entrées-sorties et gère mal la surveillance des fichiers dont dépend la HMR. Le profil « restricted » suffit à ce modèle de menace.
- **Construire les images dans le cluster (BuildKit rootless)** : BuildKit rootless demande un profil seccomp et AppArmor relâché, contraire au profil « restricted ». À reconsidérer seulement si la CI ne suffit pas.

## Ce qui reste à mesurer

Les performances attendues sont celles du natif : même noyau, `local-path` monté tel quel, une latence d'`exec` payée une fois par session, un pod démarré en 1 à 3 s quand son image est là. Les vraies limites sont la RAM (16 Go jusqu'au retour à 32) et le disque (une image de 1 à 3 Go par projet sur le disque système). On le mesure sur un vrai projet avant de déclarer le fournisseur prêt : démarrage, lancement d'une session, HMR depuis le téléphone, mémoire de trois sessions et deux serveurs de dev.

## Ordre de livraison

1. Image de Solera enrichie et HOME persistant : le mode hôte devient utilisable dans le cluster (retiré depuis, voir l'amendement).
2. Le fournisseur « pod Kubernetes » non confiné, le namespace verrouillé et l'aperçu par le tailnet, pour les dev containers à image toute faite.
3. Les services docker-compose dans le pod du projet.
4. Les pods éphémères des sessions confinées.
5. La préconstruction en CI des dev containers à `Dockerfile` ou à features.

Docker ne quitte le serveur (`server-infra`, runbook 011, étape 11) qu'une fois le point 2 livré, si un projet en dépend d'ici là.

## Amendement du 2026-12-14 : plus de mode hôte dans le cluster (#408)

Le plan de mise en production (#396) retire le mode hôte du cluster : les agents du pod de Solera y voyaient la base, `secret.key` et toutes les connexions. Décision de Tim, sur le modèle de l'environnement « Default » de Claude Code on the web :

- **Le résolveur refuse la chaîne « machine » dans un cluster** (`machine_in_cluster`). Chaque session a le pod de son projet ou le sien, confinée ; le moteur `pod-machine` disparaît.
- **Une image par défaut** pour les pods d'un projet sans `devcontainer.json` : l'image `workstation` de Solera (compilateurs, `python3`, `pnpm`, `gh`, `mise`), posée par le chart (`environments.defaultImage`). Ce n'est pas l'image qui réunit toutes les piles écartée plus haut : elle porte les outils de base, et un projet qui veut sa pile garde son `devcontainer.json`. Le serveur, lui, revient à l'image sobre.
- **Les sessions hors projet** partagent un pod de l'instance sur cette image, qui ne monte que leurs dossiers, leur mémoire et les homes de leurs utilisateurs. Elles ne se confinent pas. Ce pod monte aussi le vault du Savoir, s'il est sous le volume des projets, pour les tâches Savoir ; jamais rien du dossier de l'instance, dont les sous-dossiers tiennent les comptes de chacun ; un vault réglé après son démarrage demande de le redémarrer depuis Services, où il figure comme le pod d'un projet (#731, #729). Les tâches Instance y restent refusées : le dossier de l'instance tient la base et `secret.key`, et aucun pod ne le monte.
- **Au démarrage**, projets et sessions restés sur la machine passent au dev container, au même profil ; le transcript des sessions Claude ouvertes est copié dans le dossier de Claude que le pod monte.
