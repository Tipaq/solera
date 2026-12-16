---
name: delivery
description: "Livre le travail d'une carte par une PR relue avant fusion : commit, push, PR, revue, corrections. Use when the work of a card is done and must be delivered, when the briefing says to deliver by a PR, or when a push or PR tool fails."
---

# Livrer le travail d'une carte

Le but, que la consigne de la session donne : une **PR relue avant fusion**, jamais
fusionnée par toi. Ce skill dit le « comment » par défaut. Si les consignes du projet
(`AGENTS.md`, `CLAUDE.md`) ou un skill du projet décrivent un autre flow (PR sans revue,
push direct, projet sans carte), **elles priment** : suis-les et ignore le reste.

La cible de la PR et la clôture de la carte sont dites dans la consigne de la session :
reprends-les telles quelles.

## 1. Commiter

Commite dans la branche de ton arbre, par petits commits lisibles. Rien n'est livré
tant que ce n'est pas commité.

## 2. Les outils du serveur d'abord

Le serveur garde les identifiants de la forge : une session confinée n'en a aucun et
passe forcément par lui.

1. `push_branch` : pousse ta branche (jamais en force, jamais une autre).
2. `open_pr` : ouvre la PR vers la cible de la consigne ; son numéro revient.
3. `request_review` avec ce numéro : une session de revue relit la PR dans ton arbre.
   Tant qu'elle relit, n'y écris rien.
4. Son verdict arrive en message. S'il demande des corrections : corrige, commite,
   `push_branch`, puis `request_review` à nouveau, jusqu'au vert.

Au vert, Solera fusionne lui-même. Ne fusionne jamais la PR toi-même.

## 3. Repli : `git` et `gh`

Quand un outil échoue ou n'existe pas pour ta session (profil non confiné), lis
l'erreur : si c'est un manque d'identifiants ou d'accès du serveur, n'insiste pas, et
passe par `git` et `gh` à ta place :

- `git push -u origin <ta-branche>` (jamais `--force`) ;
- `gh pr create --base <cible> --title … --body …` ;
- `request_review` reste l'appel qui lance la revue, avec le numéro de la PR.

Un refus de fond (CI modifiée en attente d'accord, rien à pousser, branche à intégrer)
n'est pas un manque d'outil : règle-le, ne le contourne pas.

## 4. Dernier recours

Si `git` et `gh` échouent aussi (pas de réseau, pas de compte), dis exactement ce qui a
échoué et **demande le geste à l'utilisateur** en lui donnant la commande prête à
copier. Ne laisse pas la carte bloquée en silence.

## 5. Après la fusion

Vérifie le résultat, puis, si la consigne de la session le permet, propose de clore la
carte avec `write_cards` (`type: "update"`) et `close: true`, en disant ce que tu as vérifié.
