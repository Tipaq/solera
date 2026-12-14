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
- **Le bundle** : un fichier JavaScript construit avec ses dépendances, et le Node qui le lance. Sur l'hôte, c'est le Node du serveur ; dans un conteneur, un Node à lui, monté en lecture seule comme les CLI (environ 80 Mo, mesuré dans le plan). Voir « Le bundle dans un pod ou un conteneur ».

## La connexion

- **L'hôte appelle le serveur**, par WebSocket sur `GET /api/v1/runners/connect`, sur le port principal pour l'hôte de la machine, qui tourne à côté du serveur. Les hôtes des conteneurs passent par le port des agents (#716), qui sert le MCP en HTTP et cette seule route en WebSocket, sans les en-têtes de proxy. Ceux des pods passent par le port des hôtes, qui ne sert que cette route (#416, voir « Le port des hôtes » plus bas). `connectUrl` reçoit la clé de l'hôte : celui de la machine garde le port principal, celui d'un pod joint le Service de Solera au port des hôtes, ceux des conteneurs l'adresse de leur MCP (#653). Le serveur n'a jamais à joindre l'hôte : rien à ouvrir dans un pod, rien à retrouver après un redémarrage. Un serveur qui revient voit ses hôtes revenir, l'hôte réessayant avec un délai croissant plafonné.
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

## L'API de processus (protocole v2, #637)

Dans un pod ou un conteneur, l'hôte porte **tous** les processus de l'environnement, pas seulement les CLI de ses runners : terminaux, services, actions, connexions, sondes. Ils passaient par un `exec` de l'API (ou `docker exec`) par processus, et un script (`reap.ts`) les tuait par un fichier pid ; des processus survivaient à leur WebSocket.

- **Les messages** : le serveur demande `process.spawn` (commande, arguments, dossier, environnement ajouté à celui de l'hôte, et `pty` pour un pseudo-terminal), `process.stdin`, `process.end`, `process.resize`, `process.kill` et `process.release` ; l'hôte rend `process.output` (stdout et stderr, en base64), `process.data` (la sortie d'un pseudo-terminal, en texte) et `process.exit`, après toute la sortie. Le serveur choisit l'identifiant de chaque processus (un UUID). Tout est validé par zod, avec une borne par morceau de flux.
- **Côté serveur, `RelayedEnvironment`** (`environments/relayed.ts`) est un `EnvironmentProvider` dont `spawn` et `spawnPty` passent par `RunnerHosts.processRelay(clé)`. `exec`, `copyIn` et `copyOut` sont composés au-dessus de `spawn` : une sonde est un processus dont on attend la fin, une copie un `tar` de chaque côté. Un environnement (pod #652, Docker #653) n'a à fournir que ses chemins, l'adresse du serveur, ses CLI et, au besoin, la commande telle qu'elle y tourne (`launchSpec`).
- **Tuer** : chaque processus est en tête de son groupe (détaché, ou chef de session de son pseudo-terminal). `process.kill` signale le groupe ; SIGTERM et SIGHUP envoient les deux, puis SIGKILL au groupe s'il vit encore après 3 s, même si son chef est sorti. Le groupe d'un chef sorti qui garde des membres (les démons d'une commande) est tué quand l'hôte lâche tout : serveur perdu, ou arrêt. L'hôte fait ce que faisait `reap.ts`, parce qu'il est leur parent.
- **Version** : `RUNNER_PROTOCOL_VERSION` passe à 2 ; le serveur accepte encore la 1 pour l'hôte de la machine, et refuse un processus à un hôte v1 (`runner_host_outdated`). Le `hello` d'un hôte v2 annonce les processus qu'il porte.

## Le cycle de vie des processus

- Les processus ne passent **pas par le spool** : ils ne survivent pas au serveur qui les a lancés. Seuls les runners survivent à un redémarrage.
- **Coupure courte** : l'hôte garde la sortie et la fin de chaque processus dans une file bornée (1 Mio par processus, la fin toujours), et les rend après le `welcome`. Au premier débordement, il ne garde plus rien de sa sortie, et sa fin porte une erreur : une sortie à trous passerait pour complète. Le serveur garde ses processus tant que l'hôte revient dans `lostAfterMs` ; la frappe envoyée pendant la coupure est perdue.
- **Au `hello`**, le serveur relâche (`process.release`) ce que l'hôte annonce et qu'il ne connaît pas (un serveur redémarré, un `kill` reçu pendant la coupure, que le serveur a tenu pour fini aussitôt), et ce dont le `kill` (TERM, HUP ou KILL) était parti sans réponse, peut-être perdu sur une connexion à moitié morte. Un autre signal n'y compte pas : le processus peut lui survivre. Ce que le serveur attend et que l'hôte n'annonce plus est fini, en erreur.
- **Sans serveur** au-delà du délai de grâce (`processGraceMs`, passé au boot, égal au `lostAfterMs` du serveur, 30 s par défaut), l'hôte tue tous ses processus qui ne sont pas des runners. Le serveur, au même délai, tient l'hôte pour perdu et finit les siens en erreur.

## Le bundle dans un pod ou un conteneur (#637)

- **Node** : la version du serveur (`RUNNER_NODE_VERSION`), le build officiel Linux de nodejs.org pour glibc, celui d'unofficial-builds.nodejs.org pour musl (Alpine), en x64 et arm64. Téléchargé au premier besoin, vérifié contre le `SHASUMS256.txt` de sa distribution avant toute extraction, extrait à côté puis renommé, sans npm ni en-têtes.
- **Le bundle** `dist/runner-host/` est copié à côté, une copie par version de Solera et par empreinte du point d'entrée : un serveur mis à jour n'écrase pas le bundle qu'un hôte encore vivant exécute.
- **Où** : sous `<données>/container-agents/` (`node/<version>-linux-<arch>[-musl]/`, `runner-host/<version>-<empreinte>/`), que pods et conteneurs montent déjà en lecture seule à `/opt/solera/agents`. `RunnerBundle.ensure(cible)` rend les deux chemins vus de l'intérieur.
- **Les pseudo-terminaux** : esbuild n'embarque pas un module natif. Dans le bundle, chaque `import 'node-pty'` passe par `runner-host/pty.ts`, et le build copie sous `pty/<cible>/` le paquet `@homebridge/node-pty-prebuilt-multiarch` avec le module N-API de chaque cible Linux (indépendant de la version de Node), rangé là où son chargeur le cherche d'abord : il ne distingue pas musl de glibc seul. Un hôte lancé avec `bundledPty` au boot prend ce module ; celui de la machine garde le `node-pty` de ses `node_modules`.

## L'hôte d'un pod (#652)

- **La commande du conteneur.** Le conteneur `dev` d'un pod de projet ou de session confinée ne fait plus attendre une boucle `sleep` : un shell en PID 1 (`RUNNER_LAUNCHER`) y fait tourner l'hôte, le relance s'il sort, et lui passe SIGTERM à l'arrêt du pod (l'hôte arrête ses runners et ses processus, puis le conteneur sort ; 10 s de grâce). Un hôte lancé par un `exec` au démarrage du pod aurait été tué sans SIGTERM à l'arrêt, et à relancer par le serveur, au risque d'en avoir deux pour un jeton.
- **Sa cible, sans `exec`.** Le shell dit d'abord sa cible (`solera-target <uname -m>[ musl]`) dans la sortie du conteneur, puis attend que le Node de cette cible soit là, sous `/opt/solera/agents`. Le serveur la lit dans le journal du pod (`pods/log`), apporte ce Node, et le conteneur lance l'hôte. Le journal tourne, et la ligne s'y perd : Solera note la cible sur le Secret du pod (annotation `solera.dev/target`), où un serveur redémarré la relit. Un hôte qui sort est relancé avec un délai qui double jusqu'à une minute : un jeton refusé ou un protocole trop ancien ne remplit pas le journal. Le bundle, lui, ne dépend pas de la cible : il est copié avant la création du pod, dont la commande nomme le point d'entrée.
- **Le jeton par un Secret** (décision de Tim). Un Secret par pod dans `solera-envs`, à son nom, créé juste avant lui, monté en lecture seule à `/run/solera/runner`, rattaché au pod (`ownerReferences`) pour partir avec lui, et supprimé par Solera avec lui. Il porte le boot entier, que le shell donne à l'hôte sur son entrée : ni l'argv ni l'environnement du pod. Lisible de tout le conteneur, où tout tourne sous l'uid 1000 : l'hôte n'est pas de confiance, son jeton ne vaut que pour lui. **Risque accepté** : dans le pod d'un projet, toutes ses sessions non confinées lisent ce jeton, et l'une pourrait se faire passer pour l'hôte et voir les événements des runners des autres. Elles partagent déjà le pod, ses fichiers et ses processus, et donc rien de ce qu'elles ne pourraient lire autrement. Un pod confiné n'a qu'une session.
- **Un hôte externe.** Le registre ne lance jamais l'hôte d'un pod (`external`, clés `pod:<nom>`) : `provision` crée son jeton avant le pod, ou reprend celui du Secret d'un pod qui tourne déjà, sans toucher à ce qui est au journal. Un serveur redémarré attend l'hôte, qui revient seul. `retire` finit ses processus et ses runners à la suppression du pod, sans attendre `lostAfterMs`. Un pod démarré par un Solera d'avant, sans Secret, est recréé.
- **Tout par l'hôte.** `PodEnvironment` est un `RelayedEnvironment` : terminaux, services, actions, copies, et les sondes de démarrage (utilisateur, environnement de connexion, vérification des montages d'un pod confiné, mémoire, sockets de l'aperçu). Il ne reste aucun `exec` dans le chemin des pods : `PodExecEnvironment`, l'`exec` du client Kubernetes et `reap.ts` sont supprimés (#654), et le compte de service de Solera n'a plus le droit `pods/exec`. La vérification des montages d'un pod confiné passe après le démarrage de l'hôte, mais avant toute commande de l'agent : seul l'hôte, lancé du cache des CLI en lecture seule, a tourné jusque-là.
- **Les runners** d'une session en pod passent par `RunnerHosts.createRunner('pod:<nom>')` (`EnvironmentProvider.runnerHost`). Ceux d'un pod de projet survivent à un redémarrage du serveur. Ceux d'une session confinée non : son pod est supprimé au démarrage, avec ceux que le serveur précédent a laissés.
- **Le spool** de l'hôte d'un pod est dans son `/tmp` : il meurt avec le pod, comme ses runners.
- **Un hôte mort sans s'arrêter** (une exception, la mémoire) laisse ses processus sous le shell du conteneur : chacun est en tête de son groupe, et le suivant part d'une table vide. Avant chaque relance, le shell tue donc tout ce qui reste dans le conteneur (`RUNNER_SWEEP`, `kill -1`, puis KILL après trois secondes). Le conteneur `dev` n'a que l'hôte et ce qu'il a lancé ; les services du pod ont leurs conteneurs.
- **Le port des hôtes** (#416, décision de Tim). Un pod `sealed` (#412) ne sort que vers le proxy de sa session, et le port des agents lui est fermé : c'est même par lui que Solera vérifie le scellement. Le proxy de srt ne laisse pas passer de WebSocket (ni `upgrade` en HTTP clair, ni tunnel CONNECT opaque). L'hôte d'un pod se connecte donc sur un troisième port du pod de Solera (`server.runner_port`, 7519 dans le chart, `listenForRunners`), qui ne sert que `RUNNER_CONNECT_PATH`. La NetworkPolicy commune et celle de chaque pod scellé l'ouvrent ; le MCP et les passerelles de jetons restent sur le port des agents, fermé aux pods scellés, et la vérification du scellement ne change pas. Un agent scellé peut joindre ce port en direct : il n'y trouve que la connexion des hôtes, qui exige le jeton de l'hôte. Ce jeton est lisible dans le pod, et un pod scellé n'a qu'une session : il n'y gagne que de parler au serveur comme son propre hôte, sans sortir du réseau. Sans ce port (un chart d'avant), `sealed` est refusé dans le cluster.
- **Le bundle d'un pod** est celui de son démarrage. Le serveur accepte encore un hôte N-1 ; un pod qui fait tourner le bundle d'un Solera plus ancien le dit dans le journal du démarrage, et se met à jour en redémarrant depuis Services.

## Dans un dev container Docker (#653)

- **Un hôte par conteneur**, sous la clé `container:<id>` : le conteneur d'un projet, partagé par ses sessions non confinées et ses terminaux, et celui d'une session confinée. Il tourne dès qu'un conteneur sert, quel que soit `runners.host`, et porte les runners des sessions du conteneur comme tous ses processus (`HostedDevcontainer`, un `RelayedEnvironment`).
- **Le lancement** : `docker exec -i`, sous l'utilisateur du `devcontainer.json` et avec son environnement de connexion, du Node et du bundle montés en lecture seule. Le boot, jeton compris, passe par stdin. L'hôte garde son pid, son spool et son log dans `/tmp/solera-runner-host` du conteneur. Le client `docker exec` reste attaché, détaché du serveur. Docker ne tue pas ce qu'un `exec` sans terminal a lancé : la fin du client ou celle du serveur laisse l'hôte vivre.
- **La connexion** passe par l'adresse où les agents du conteneur joignent le MCP (`host.docker.internal`, la passerelle du réseau Docker ou `server.agentUrl`) : ce que la sonde du MCP a déjà vérifié au démarrage du conteneur.
- **Au redémarrage du serveur** : un hôte lancé hors de la machine n'a pas de pid que le serveur puisse sonder. Le registre demande alors à son lanceur s'il vit encore (`alive`) : un `docker exec` relit le pid laissé dans le conteneur. Avant d'écouter, le serveur prépare de nouveau les conteneurs des sessions à reprendre, pour que leur reprise au `hello` trouve son fournisseur. Le conteneur d'une session confinée est supprimé avec le serveur qui l'a créé : son hôte meurt avec lui, et sa clé est retirée du registre.
- **Les chemins** : le conteneur monte les dossiers des sessions au chemin de l'hôte, l'adresse du MCP est calculée par le serveur pour l'environnement de la session, et le serveur envoie les transcripts vus du conteneur (`RunnerSpec.transcripts`). Dans l'hôte, ses runners lisent l'environnement du conteneur (`boot.environment`, où Codex lit le confinement), et leurs CLI reçoivent l'environnement de l'hôte, lancé avec l'environnement de connexion du conteneur, plus le `processEnv` du serveur, qui ne porte rien de sa machine.
- **Ce qui reste en `docker exec`**, faute d'hôte pour le faire : ce qui précède son lancement (la cible qui choisit le Node, le shell et l'environnement de connexion qu'il reçoit, la sonde du MCP, les liens du home d'une session confinée), le lancement et la sonde de vie de l'hôte, et les relais de ports (`PortForwarder`, `urlFromHost`). La copie passe par `docker cp`, qui ne lance rien dans le conteneur.
- **Un hôte mort sans s'arrêter** laisse ses processus dans le conteneur, partagé avec ce que VS Code y lance : pas de `kill -1` ici. L'hôte note le groupe de chaque processus qu'il lance, avec l'heure de démarrage de son chef, dans `/tmp/solera-runner-host/procs` (`ledger.ts`) ; à son démarrage, le suivant tue les groupes notés, sauf un chef dont le numéro a été repris.
- **Un conteneur démarré hors de Solera** (par VS Code) ne monte pas le cache des CLI : Node et le bundle y sont copiés par `docker cp` sous `/tmp/solera-runner-bundle`, une fois, et rendus lisibles à son utilisateur. Il a son hôte comme les autres. `DevcontainerEnvironment` (un `docker exec` par processus) et `reap.ts` sont supprimés (#654).
- **Sans bundle** (un serveur sous tsx, sans `pnpm build`), un conteneur refuse de démarrer en disant pourquoi : il n'y a plus de repli par `docker exec`.

Écartés :

- **Couper sous l'adaptateur** (le serveur garde l'adaptateur, l'hôte ne porte que le process du CLI) : le SDK de Claude ne se rattache pas à un CLI vivant.
- **L'hôte d'un pod scellé par le proxy de sa session** : srt ne relaie pas de WebSocket ; il aurait fallu changer le transport de l'hôte.
- **Ouvrir tout le port des agents aux pods scellés** : leur MCP aurait contourné le proxy, et la vérification du scellement aurait dû viser un autre port.
- **Le serveur qui joint l'hôte** : il faudrait retrouver chaque hôte après un redémarrage, et ouvrir un port dans chaque conteneur et chaque pod.
- **Un hôte par conversation partout** : 80 Mo par session au lieu de 80 Mo par environnement. Gardé pour les seules sessions confinées, où l'hôte porte le bac à sable.
- **Acquitter avant d'écrire au journal** : un plantage entre les deux perdrait l'événement.
- **Un `exec` par processus dans le pod, gardé à côté de l'hôte** : un flux coupé ne tue rien, et le nettoyage par fichier pid ne voit pas les enfants d'un processus.
- **`exec` et la copie comme messages du protocole** : composés au-dessus de `spawn`, ils n'ajoutent rien que l'hôte saurait mieux faire, et le protocole reste plus petit.
- **Compiler node-pty pour chaque cible** : il faudrait un compilateur dans chaque image, ou un module par version de Node ; les prébuilds N-API servent toutes les versions.
