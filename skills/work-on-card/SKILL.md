---
name: work-on-card
description: "Prend en charge une carte du projet : juge si elle dit assez pour travailler, pose des questions précises sinon, reprend une carte « à préciser », répartit ses étapes entre sessions dédiées et petits pas faits en passant. Use when a session is started on a card, when the briefing says a card is to be worked on, or when a card is « à préciser » and a new session resumes it."
---

# Travailler sur une carte

La session a une carte (son numéro est dans la consigne). Les droits sont imposés par le
serveur : ce que tu fais seul s'applique, le reste devient une demande qu'un clic tranche.
Ce skill dit la méthode.

## 1. Avant d'écrire du code

Lis la carte (`read_card`), puis le code qu'elle concerne. Juge si elle dit assez pour
travailler. Lire le code d'abord distingue une question utile (« ce champ existe déjà dans
tel fichier, on l'étend ? ») d'une question générique.

- **Elle suffit** : travaille.
- **Il manque quelque chose** : mets-la « à préciser » (`write_cards`, `type: "update"`,
  `column: "to_clarify"`), pose tes questions précises dans ta réponse, laisse-les aussi en
  note (`type: "note"`) pour qu'on les voie depuis l'onglet Cartes, et **termine ton tour
  sans écrire de code** : la réponse viendra dans cette session. Sans cela, on enchaîne sur
  ses propres hypothèses et l'écart ne se voit qu'à la relecture.
- Avec la réponse, ramène la carte « en cours » ; si le cahier des charges a changé,
  complète sa description (`append_description`), sans réécrire ce qui précède.

Cette étape ne vaut que pour une carte « à faire » ou « en cours » : en relecture ou
fermée, il n'y a plus rien à cadrer.

## 2. Reprendre une carte « à préciser »

Une session précédente a posé des questions : elles sont dans les notes (`read_card`).
Relis-les avec les réponses de l'utilisateur avant d'écrire du code. Si elles suffisent,
ramène la carte « en cours » et complète sa description si besoin ; sinon, pose ce qui
reste et termine ton tour.

## 3. Répartir les étapes

Les étapes d'une carte sont ses cartes enfants ; `read_card` les liste avec leurs
sessions. Une étape n'implique pas une session. Juge chacune avant de t'y mettre :

- celle qui mérite son propre travail (une PR à elle, un sujet qui se relit à part, du
  temps) reçoit une session dédiée : `start_session` avec `card` ;
- les petites, tu les fais toi-même dans ta branche et tu les termines (`type: "update"`,
  `card`, `column: "done"`), sans leur ouvrir de session ;
- une étape qui a déjà sa session est à elle : n'y touche pas.

Une étape lancée à part pour rien coûte une session, un worktree et une revue ; une grosse
étape faite en passant noie sa PR dans celle de la mère.

## 4. Ce qui sort du sujet

Une carte, un sujet. Ce que tu croises d'autre (bug, dette, idée) ne s'ajoute pas à ta
carte : `write_cards` avec `type: "create"`, liée à la tienne si elle l'éclaire.
