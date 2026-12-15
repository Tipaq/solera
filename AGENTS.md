# Solera — consignes de travail

## D'où vient ce dépôt

Solera descend de [Sillage](https://github.com/MarlBurroW/sillage) (MIT, MarlBurroW),
cloné le 2026-10-09 à la hauteur de `upstream/main` = `54bf5e8`. Tout le code de départ
est le sien ; la licence et son copyright sont conservés dans `LICENSE`.

**Le cordon est coupé.** Le remote `upstream` reste là, en lecture seule, comme **source
d'idées** — jamais comme parent. On ne fusionne pas, on ne *cherry-pick* pas.

Pour voir ce qu'il a fait et décider si on le veut :

```sh
git log -p upstream/main -- apps/server/src/agents/claude
```

Puis on le réimplémente dans les termes de Solera, avec nos besoins. `git diff upstream/main`
est inutilisable : tous les fichiers diffèrent à cause du renommage.

Ce qu'on perd en coupant, et qu'il faut assumer : il entretenait la plomberie des CLI
(~8 commits par mois sur `agents/claude`, `agents/codex`, `cli/`). Quand Claude Code ou
Codex changent leur protocole, c'est à nous de réparer.

Ce que chaque adaptateur suppose de son CLI, tel qu'il a été sondé, est écrit à côté du
code : `docs/CODEX.md`, `docs/OPENCODE.md` et `docs/GROK.md` (Grok Build, le quatrième,
piloté par l'Agent Client Protocol et ses extensions `_x.ai/…`). C'est la première
chose à relire quand un CLI change de version, et à tenir à jour après la réparation.

Chaque nuit, `.github/workflows/cli-nightly.yml` joue les quatre vrais CLI, à la version
de `PREFERRED_CLI_RELEASES`, par leurs runners (`pnpm --filter @solera/server cli:live
<cli>`). Monter une version, c'est la changer là, seul endroit où elle s'écrit (la CI des
PR la lit aussi, par `cli:live --pin`), régénérer les types (`pnpm codex:types`,
`pnpm opencode:types`), puis lancer ce workflow à la main avant de fusionner.

## Le nom

Le produit s'appelle **Solera** — le système de barriques du xérès, où l'on recomplète la
vieille avec la jeune : la recette ne bouge pas, le résultat ne dérive pas, et ce qui est
validé est réinjecté au lieu d'être redemandé.

Le renommage depuis « sillage » est **exhaustif et définitif**. Ne jamais revenir en
arrière, ne jamais accepter les deux noms : un agent qui lit deux noms pour le même outil
hésite sur le fichier de consignes et sur le serveur MCP.

Deux endroits où « sillage » subsiste légitimement, et qu'on ne touche pas :

- `packages/db/migrations/**` — un registre historique ne se réécrit pas. Renommer un
  fichier de migration ou son contenu change les empreintes et casse toute base existante.
- `LICENSE` — le copyright de l'auteur original.

## Toutes les plateformes à la fois

Solera tourne sur Linux et WSL (`install.sh`, systemd utilisateur), sur Windows et macOS
(application de bureau), dans Docker (dev containers) et dans Kubernetes (chart Helm,
home server de Tim). Une fonction ajoutée pour une cible ne retire rien aux autres :
elle passe derrière un contrat commun (`EnvironmentProvider`, par exemple) ou se détecte
à l'exécution, et le comportement existant reste celui par défaut ailleurs. Un réglage
qui n'a de sens que sur une cible se cache sur les autres, il ne casse pas.

**Le dev container de Solera** (`.devcontainer/`, #388) porte Node, pnpm, de quoi
compiler node-pty, un git récent, `gh` et le Chromium des suites. Dans le cluster, une
session choisie en « Dev container » tourne dans le pod du projet, avec sa propre limite
de mémoire : un débordement n'y coupe que les sessions de Solera. L'image se reconstruit
en CI (`.github/workflows/devcontainer.yml`) quand le dev container, le lockfile ou
`package.json` changent sur main. Dans le cluster, il n'y a plus de mode hôte (#408) :
toute session tourne dans un pod, et un projet sans `devcontainer.json` prend l'image
par défaut du chart.

## L'interface a une référence, et une seule

**Le design system vit dans son propre dépôt, [`Tipaq/solera-ds`](https://github.com/Tipaq/solera-ds),
cloné en `~/projects/solera-ds`.** Ses pages de règles sont du markdown — `docs/Principes.mdx`,
les *Fondations*, les *Gabarits* — donc lisibles comme n'importe quel fichier, sans
ouvrir un navigateur. **À lire avant de toucher à un composant.** Si le code et ces pages
divergent, c'est le code qui est en dette — sauf si le code a raison, auquel cas on change
la page d'abord, dans le dépôt du design system.

**Une valeur se change dans `src/tokens.ts` du design system, et nulle part ailleurs.**
Les primitives, les jetons et leurs règles ne se modifient pas depuis ce dépôt : voir
`AGENTS.md` du design system.

L'interface est **bilingue de structure** : aucune chaîne en dur dans un composant, tout
passe par `t('clé')` (`apps/web/src/lib/i18n`). Une chaîne écrite en français dans du
JSX est un bug, pas un raccourci — et le français est plus long que l'anglais, donc
c'est lui qui fait déborder un libellé de bouton.

### Comment Solera le consomme

`@solera/ui` est une dépendance comme une autre, **épinglée à un commit** du dépôt du
design system, dans `apps/web/package.json` et `apps/catalog/package.json` :

```jsonc
"@solera/ui": "github:Tipaq/solera-ds#<commit>"
```

Le dépôt est public : pnpm le télécharge en archive, sans jeton, en local comme en CI et
dans le `Dockerfile`. Il doit le rester, ou passer à une autre forme de dépendance : un
dépôt privé serait cloné, et le `#` du commit dans le chemin installé empêche Vite de
résoudre les imports du paquet.

Le paquet est livré en sources TypeScript, compilées par Vite avec l'application. Rien
n'en part dans la release qui ne soit pas dans le bundle.

**Changer le design system pour Solera** : on le modifie et on le pousse dans son dépôt,
puis on épingle le nouveau commit ici, dans les deux `package.json`, et `pnpm install`.
Un essai se fait de la même façon, sur une branche du design system : n'importe quel
commit poussé s'épingle. Ne pas lier le clone par `link:` : il apporterait son propre
React, chargé à côté de celui de l'application.

La règle « les primitives ne savent rien du produit » est tenue par la séparation des
dépôts : le design system n'a pas Solera parmi ses dépendances, il ne *peut pas* en
importer du code. Les libellés que ses primitives portent sont fournis par
l'application (`UiLabelsProvider`, posé dans `main.tsx`).

### Le catalogue de Solera

`apps/catalog` est un Storybook qui ne montre que **les composants d'application** — ceux
qui savent ce qu'est un CLI, un projet ou une conversation — et les règles propres à
Solera (`app.css` : le markdown, le confort de lecture). Il compose le Storybook du
design system par ses `refs` : les deux se parcourent dans une seule fenêtre.

```sh
cd ~/projects/solera-ds && pnpm dev # http://localhost:6418, la section « Design system »
pnpm --filter @solera/catalog dev   # http://localhost:6417
```

**Le design system d'abord.** Au démarrage, le serveur du catalogue vérifie lui-même que
la ref répond. S'il ne la trouve pas, le navigateur la charge ensuite avec ses cookies,
la politique CORS du serveur de dev du design system le refuse, et la section affiche
« Something went wrong » jusqu'au prochain redémarrage du catalogue.

Les stories restent **à côté de ce qu'elles montrent**, dans `apps/web` : un composant
renommé casse sa story au `typecheck`. **Un composant d'application ajouté reçoit sa
story dans le même commit.**

`pnpm build` ne construit pas le catalogue : il reste hors du chemin de release, pour
qu'un Storybook cassé ne fasse pas échouer une publication qui ne l'embarque pas. La CI
le construit à part, par `pnpm build:catalog`.

### Où vit quoi

| Fichier | Contenu |
| --- | --- |
| `apps/web/src/styles/index.css` | L'entrée : Tailwind, le paquet, les sources à scanner (dont `node_modules/@solera/ui/src`) |
| `apps/web/src/styles/app.css` | Les règles propres à Solera : géométrie, fil, markdown |
| `apps/web/src/lib/theme.ts` | L'application du thème, et la recopie du canevas dans `theme-color`. La liste des thèmes vient du design system |
| `apps/web/src/lib/syntax-theme.ts` | L'application de la palette de syntaxe. La liste des palettes vient du design system |
| `apps/web/src/lib/appearance.ts` | Les réglages d'apparence |
| `apps/catalog/.storybook/` | La configuration du catalogue : sources, `refs` vers le design system, thème, langue, providers |
| `apps/catalog/src/` | La page des règles propres à Solera, et ses spécimens |
| `scripts/chromium-deps.sh` | Pose Chromium sans sudo, pour capturer le catalogue |
| `docs/brand/README.md` | Le symbole, ses exemplaires, et la règle de mise à jour |

`docs/SPEC.md` §12.6 décrit l'ancien jeu de jetons (`--bg-base`, `--fg-primary`,
`--accent-subtle`, `--gradient-canvas`…), un thème personnalisé et un fond à deux halos :
rien de tout cela n'existe plus dans le code. Le design system le remplace sur le sujet
du design, et §12.6 doit y renvoyer.

## Les instances de la machine

Le Solera de Tim tourne sur le cluster k3s de `tipaq-server` depuis début décembre 2026,
déployé par le chart Helm (`deploy/helm/solera`) que Flux applique depuis le dépôt
`Tipaq/server-infra`. Il se joint par https://solera.taildd6425.ts.net (Tailscale) ou
https://solera.tipaq.dev (Teleport). Le PC (WSL) n'est plus qu'un client et un poste
d'admin (kubectl, flux, sops) : aucune instance de référence n'y tourne, et
`scripts/dev.sh` s'y lance à la demande.

| port | quoi | données |
| --- | --- | --- |
| 7317 | **Sillage installé — le produit de Marl, gardé pour suivre son travail en utilisateur** | `~/.local/share/sillage` |

**Ne jamais toucher à `~/.local/share/sillage`.** Ce n'est pas notre produit, et les
données qui s'y trouvent sont celles du travail quotidien. L'unité `sillage.service` est
arrêtée et `disable` depuis le 2026-10-10, à la demande de Tim, pour rendre ses 2 Go au
reste de la machine ; `systemctl --user enable --now sillage.service` la ramène, et c'est
la seule chose à faire sur elle sans qu'il le demande.

**Publier une version.** Une version part d'un tag `vX.Y.Z` poussé sur `main` :
`release.yml` construit les images, les archives et l'app de bureau. Elle n'arrive
ensuite que par un chemin que les utilisateurs ont aussi :

- **le cluster** : une PR sur `server-infra` monte `image.tag` (et `ref.tag`), Flux fait
  le rollout. Un rollout ne garde que les sessions en pod de projet (voir le README du
  chart) : prévenir Tim avant, et ne pas le lancer pendant qu'une autre session travaille
  hors d'un pod de projet ;
- **une installation par `install.sh`** : la mise à jour intégrée (« La mise à jour
  intégrée » plus bas).

Pas de release à chaque fusion : seulement quand un déploiement attend l'image. Il n'y a
plus de procédure à la main — bascule de lien symbolique, recopie de `node_modules` en
liens durs. C'est elle qui a causé la panne du 2026-10-11 : une bascule sur une release
sans `node_modules`, un service que systemd a abandonné après cinq essais, et l'agent qui
publiait déjà tué par son propre `restart`.

Le dev se lance par `scripts/dev.sh`, et seulement par lui : les variables
`SOLERA_DATA_DIR`, `SOLERA_CONFIG`, `SOLERA_PORT` sont posées là et nulle part ailleurs.
Ne jamais lancer `pnpm dev` à la main avec un environnement improvisé — c'est comme ça
qu'on finit avec une instance dont la configuration ne survit pas au redémarrage.

**Un paquet du workspace qui change demande `pnpm install` puis un redémarrage de
`scripts/dev.sh`.** Le `vite` d'une instance ouverte depuis des jours garde en cache
la version pré-optimisée d'un paquet lié et sert alors un mélange d'ancien et de neuf.
Le symptôme ne ressemble pas à sa cause : `does not provide an export named 'Tabs'` sur
un `@solera/ui` qui exporte bien `Tabs`, par exemple.

## Le garde-porte WSL

WSL éteint une distribution une quinzaine de secondes après la sortie du dernier process
lancé *depuis Windows* — les services systemd ne comptent pas dans ce calcul. Il faut
donc un process d'origine Windows qui ne fait rien d'autre qu'exister :
`~/.local/share/solera/wsl/keepalive`, qui finit sur `flock -n keepalive.lock sleep
infinity`. Le `flock` évite qu'un second raccourci empile un second gardien.

Deux raccourcis Windows le lancent, posés le 2026-10-10 : `Solera.lnk` dans le menu
Démarrer (avec `--open`, qui attend `/api/health` puis ouvre le navigateur) et le même
dans *Démarrage*, sans `--open`, à la connexion Windows. Tous deux passent par
`wslg.exe -d Ubuntu --`, qui n'ouvre pas de console.

Le script et les raccourcis ont été écrits à la main, en recopiant le bloc `KEEPER=` et
`ps_shortcuts()` d'`install.sh` (`install.sh:546`) : garder les deux alignés. Avant cette
date, c'était le gardien de **Sillage** qui tenait la porte ouverte pour toute la machine
— tuer son `flock` aurait emporté Solera avec lui. Ce n'est plus le cas, et son entrée
`Sillage.lnk` dans *Démarrage* est désormais redondante.

## La mise à jour intégrée

`apps/server/src/update/release-checker.ts` lit les releases de `Tipaq/solera`
(`SOLERA_UPDATE_REPO` pour en viser un autre, vide pour l'éteindre). Jamais celles
d'upstream : elles feraient installer Sillage par-dessus Solera. Le serveur de l'app de
bureau ne lit aucune release, l'app se met à jour seule.

Après la bascule, un chien de garde détaché (`update/watchdog.ts`, son propre scope
systemd) attend la nouvelle version sur `/api/health` ; au bout de `WATCHDOG_TIMEOUT_MS`
sans elle, il remet `current` sur la version d'avant, redémarre le service, vérifie
qu'elle répond, et le serveur revenu dit l'échec dans À propos. Une nouvelle version qui
apporte des migrations fait d'abord sauvegarder la base (`backupBeforeMigrations`) : si
elle l'a migrée, le retour arrière la restaure, et sans sauvegarde il est refusé.
`update/layout.ts` tient les noms que `install.sh` et `deploy/` posent aussi (unité,
label launchd, `releases/vX`) ; un test vérifie qu'ils concordent.

Les versions de Solera suivent leur propre suite (v0.18.0, v0.19.0…), sans égard pour
les numéros de Sillage. Une version construite hors tag (`0.18.0-113-g29f39cc4`) vaut
sa version de base : la release suivante lui est proposée.

## Le dépôt

`origin` est [Tipaq/solera](https://github.com/Tipaq/solera), créé le 2026-10-10,
**public** depuis le 2026-10-28. `main` et `stable` y sont, la CI y passe, gratuitement :
c'est le passage en public qui a débloqué Actions, refusé jusque-là faute de
facturation. Les one-liners d'installation et les liens de téléchargement marchent sans
compte. `pages.yml` a toujours son déclenchement sur `push` commenté.

## Chromium tourne, sans sudo

`playwright install` pose les binaires, mais ils ne démarrent pas : il leur manque une
vingtaine de bibliothèques système que seul `playwright install-deps` poserait — par
apt, donc avec un `sudo` qu'on n'a pas.

**Ce n'est pas bloquant, contrairement à ce qui était écrit ici.** `apt-get download`
n'a jamais demandé de privilèges, et `dpkg -x` extrait un `.deb` où l'on veut :

```sh
./scripts/chromium-deps.sh
export LD_LIBRARY_PATH="$HOME/.local/lib/chromium-deps/usr/lib/x86_64-linux-gnu"
```

26 Mo dans `~/.local`, rien d'installé pour le système. La liste des paquets vient de
`deb.deps`, que Playwright livre à côté du binaire — c'est sa propre déclaration, pas
une liste devinée.

Les scripts `*-ui-check.mjs` et `screenshots.mjs` fonctionnent donc, de même que toute
capture d'écran du catalogue. `brand-assets.mjs` reste sur `@resvg/resvg-js`, un binaire
autonome sans dépendance système.

Une suite lance son navigateur par `launchBrowser()` (`scripts/checks/browser.mjs`), jamais
par `chromium.launch` : Playwright logerait la mémoire partagée de Chromium dans `/tmp`, et
un `/tmp` presque plein donne une page Vite blanche, en `ERR_INSUFFICIENT_RESOURCES`, à
une étape au hasard. Une suite qui monte un composant seul prend ses fournisseurs (React
Query, routeur, `@solera/ui`) par `viteDependency()` (`scripts/checks/vite-deps.mjs`).
Toute suite lance serveur et Vite par `freePort()`, `run()` et `ready()`
(`scripts/checks/servers.mjs`), plutôt que d'en recopier une version de plus.
Elle importe `scripts/checks/cleanup.mjs`, et y passe son dossier temporaire par
`removeOnExit()` : son `finally` ne s'exécute pas sur SIGTERM ou Ctrl-C, et serveur, Vite
et esbuild restaient orphelins des heures durant (#266). `ui-suites.mjs` refuse une suite
qui ne l'importe pas.

Une suite nouvelle se range dans `scripts/ui-suites.mjs`, dans un des lots que la CI
lance en parallèle (job `ui-batch`), ou hors CI avec sa raison : sinon la CI échoue.
Hors CI, une douzaine de suites ont cassé sans que personne ne le voie (#258).

## Vérifier avant de pousser

Les sessions tournent à plusieurs sur la même machine, souvent dans le pod de Solera,
plafonné à 7 Gio : il a redémarré le 2026-12-03 sous les typechecks et les suites
d'interface de sept sessions. Le lourd va donc à la CI, qui est gratuite (#387).

**En local, seulement ce que la branche touche :**

```sh
pnpm check:affected                  # typecheck et tests des paquets touchés, eslint des fichiers touchés
pnpm check:affected --base origin/x  # si la base devinée n'est pas la bonne
```

La base devinée est `origin/main` ou la branche de carte mère (`parent/…`, ou `jalon/…`
pour les plus anciennes) dont la branche s'écarte le moins. Le non commité compte. Puis, au plus, **la** suite d'interface de ce qu'on a
touché (`pnpm test:<nom>-ui`), jamais la batterie : la CI lance toutes les suites
(`ui-batch`), plus le typecheck, les tests, le lint et le build.

**Turborepo met en cache** typecheck et tests (`turbo.json`), par empreinte des entrées
de chaque paquet et de ses dépendances du workspace. Le cache est **commun à tous les
worktrees** : il vit dans le `.turbo/cache` du dépôt principal, sans réglage (Turborepo
≥ 2.8 détecte les worktrees). Ne pas poser de `cacheDir` dans `turbo.json` : ça
couperait ce partage. Un paquet déjà vérifié avec les mêmes entrées, ici ou dans un
autre worktree, sort du cache en une fraction de seconde. Le typecheck est en plus
incrémental (`--incremental`, `node_modules/.cache/typecheck.tsbuildinfo`). `pnpm build`
n'y passe pas : il inscrit `git describe` dans le bundle.

**La file d'attente est dans les scripts.** `pnpm typecheck`, `pnpm test`,
`pnpm check:affected` et toute suite d'interface (par `scripts/checks/cleanup.mjs`)
attendent leur tour : sous Linux sur `flock /tmp/solera-heavy.lock`, le verrou que les
sessions prenaient à la main, ailleurs sur un dossier verrou du dossier temporaire
(`scripts/checks/heavy-lock.mjs`). Une autre commande lourde (`pnpm install`, `pnpm
build`, Vite) se préfixe toujours à la main : `flock /tmp/solera-heavy.lock pnpm build`.
`SOLERA_HEAVY_LOCK=off` saute la file ; la CI ne la prend pas.

## Ce qui reste à faire avant de montrer Solera à quiconque

- **Le site.** Le gros a été repris, mais trois `À CHANGER` restent dans
  `site/index.html` : le film annoncé n'a jamais été tourné (seul `film/poster.jpg`
  existe), `avatar-tipaq.jpg` est absent, et les rubans de fond prolongent encore le
  dessin de Marl alors que la marque est devenue la bague. La note « Where Solera comes
  from » dit des faits vérifiables et attend d'être signée de tes propres mots.
- **Ouvrir le dépôt**, puis activer Pages — dans cet ordre, sinon le site part avec des
  commandes d'installation mortes.
