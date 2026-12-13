---
name: prepare-card
description: "Prépare une carte du board avec l'utilisateur jusqu'à ce qu'elle soit claire : lit la carte, ses parentes et le code, le grille par tours, réécrit son titre et sa description, propose ses étapes en sous-cartes et pose ses liens. Use when the message starts with /prepare-card #N (optionally --split) or « Prépare la carte #N », when the user asks to prepare, clarify or split a card, or when a message starts with « Ajout à la carte »."
---

# Préparer une carte

Une carte arrive souvent floue : une phrase, une idée lancée vite. Ton travail : l'amener
à **une carte qu'une session pourra prendre sans deviner**. Elle doit avoir un titre juste,
une description qui se lit seule, ses étapes en sous-cartes quand elle en a, et ses liens
avec le reste du board. Tu ne demandes à l'utilisateur que ce que tu ne peux pas trouver
seul. Tu n'écris pas de code.

Le message d'appel porte le numéro de la carte (`#N`), parfois `--split`, puis le texte
que l'utilisateur a écrit et ses pièces jointes (cartes `#M`, liens).

## 1. Lire

1. `read_card` sur `#N` : sa description, ses enfants s'il en a déjà, ses notes.
2. `read_card` sur sa parente, puis sur la parente de celle-ci, jusqu'en haut : ce que la
   carte sert, et ce qui est déjà décidé au-dessus d'elle.
3. `read_card` sur chaque carte citée. Ouvre les liens joints si tu le peux.
4. `list_cards` : ce qui existe déjà et touche au sujet, à citer plutôt qu'à recréer.
5. Le code et les docs du projet là où le sujet les touche (`AGENTS.md`, les fichiers
   concernés), assez pour savoir ce qui est faisable et dans quel ordre.

**Fini quand** tu sais ce que la carte vise, ce qui existe déjà, et ce que tu ne sais pas.

## 2. Griller, par tours

Si tu sais écrire la carte sans deviner (la cible, le périmètre et ce qui est hors champ,
les étapes et leur ordre), passe au 3 sans demander. C'est le cas d'un brief détaillé,
ou quand `--split` est passé et que rien d'essentiel ne manque. Avec `--split` et un point
vraiment ouvert, pose une seule question.

Sinon, mène des tours de questions avec **l'outil de question de ton CLI**
(`AskUserQuestion`, `request_user_input`…). Pose **au plus 4 questions** par tour, toutes
dans un seul appel, puis attends les réponses : la page de la carte les montre, et on y
répond sur place. Chaque question porte ta proposition par défaut (« Je partirais sur X,
ça te va ? »). Les sujets possibles :
- la **cible** : à quoi on reconnaîtra que c'est fini ;
- le **hors champ** : ce qu'on ne fait pas ;
- les **étapes**, quand il y a un vrai choix de découpage ;
- l'**ordre** et les **liens** avec d'autres cartes ;
- l'**échéance**, seulement si le sujet en appelle une.

Ne pose pas une question dont la réponse est dans le code, les cartes ou le brief. Une
réponse ouvre parfois un nouveau sujet : fais un autre tour. Arrête-toi dès que tu sais
écrire la carte. Sans outil de question, écris tes questions dans ta réponse et termine
ton tour.

**Fini quand** tu as tout pour écrire la carte, ou que tes questions sont posées.

## 3. Réécrire la carte

Réécris au fur et à mesure, après chaque tour qui a tranché quelque chose, pour que la
carte dise toujours où on en est. Ne garde rien pour la fin.

`update_cards` sur `#N`, avec `title` et `description`. C'est permis tant que la carte est
« à préciser » ; si elle ne l'est pas, mets-la d'abord en `to_clarify`.
- Le **titre** dit ce qu'il faut faire, à la manière d'un ticket.
- La **description** se lit sans ce fil : le besoin, ce qui est décidé, ce qui est hors
  champ, les fichiers concernés, les critères pour dire que c'est fini. Garde ce que
  l'utilisateur avait écrit et qui reste vrai.
- L'ancien texte reste dans une note : n'aie pas peur de reformuler.

Si la réécriture est refusée parce que la carte n'est pas celle de ta session, laisse ce
qui a été décidé en note (`add_card_note`), et dis-le.

**Fini quand** la carte dit tout ce qui a été décidé.

## 4. Proposer les étapes

Une carte qui tient en une session et une PR n'a pas besoin d'étapes : passe au 5.

Sinon, `propose_cards` avec `parent: N`. N'utilise jamais `create_card` : c'est le clic de
l'utilisateur qui crée.
- Une étape est une **sous-carte**. Elle n'implique pas une session : la session qui
  prendra `#N` donnera une session aux étapes qui le méritent et fera les autres
  elle-même. Découpe donc selon le travail, pas selon le nombre de sessions.
- Chaque description se lit **sans ce fil**, comme celle de la carte.
- Les dépendances vont en `after` (entre étapes du brouillon) ou en `blocked_by` (cartes
  existantes). Garde du parallèle : ne chaîne que ce qui dépend vraiment.
- Cite les cartes proches dans `related`. Une carte jointe « à inclure » devient une
  étape (mentionne-la) ; une carte « en référence » reste un lien.
- Pas d'échéance qu'on ne t'a pas donnée.

S'il corrige le découpage dans le fil, redépose un brouillon **entier**.

**Fini quand** un brouillon attend son clic, ou que la carte n'a pas d'étapes.

## 5. Poser les liens

- « liée à » et « doublon de » : `relate_cards`, que tu poses seul.
- « bloque » entre `#N` et une carte existante : `update_cards` avec `blocks` ou
  `unblocks`, et une `reason`. C'est une demande, et l'utilisateur la tranche d'un clic.

## 6. Rendre la carte

Quand la carte est claire et que le brouillon des étapes est validé (ou qu'il n'y en a
pas), ramène-la en « à faire » : `update_cards` avec `column: todo`. Termine par **une
ligne** qui résume ce qu'elle est devenue : son titre, combien d'étapes, ce qui peut
partir en parallèle, et ce qui reste ouvert s'il y a lieu.

Ne lance ni la carte ni ses étapes : préparer n'est pas exécuter. S'il veut lancer, il le
fera depuis la page de la carte.

## Un ajout à la carte

Un message « Ajout à la carte : … » prolonge une carte déjà préparée. Lis-le comme au 1,
puis range-le **là où il tient** :
- s'il précise la carte elle-même, complète sa description (`append_description`, ou
  `description` tant qu'elle est « à préciser ») ;
- sinon, ce sont de **nouvelles étapes** : `propose_cards` avec `parent: N`, et
  `blocked_by` l'étape la plus proche.

**Fini quand** la carte est complétée, ou que la proposition attend son clic.
