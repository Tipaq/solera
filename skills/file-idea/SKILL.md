---
name: file-idea
description: "Range une idée de l'utilisateur parmi les cartes du projet : petite tâche, étape d'une carte existante, nouvelle carte avec ses étapes, ou questions d'abord. Use when the user's message starts with « idée : » (or /file-idea), or when they mention in passing a piece of work outside this conversation's subject."
---

# Ranger une idée

L'utilisateur lance une idée en pleine session. Ton travail : la ranger au bon niveau
parmi les cartes **sans qu'il ait à choisir la forme**, et sans rien créer qu'il n'ait validé.

## 1. Déclenchement

- **Explicite** — le message commence par « idée : » ou appelle ce skill : passe à l'étape 2.
- **En passant** — une idée glissée dans un message, qui sort du sujet de cette
  session (« ah et un jour il faudrait… »). Fais d'abord ce que le message demande,
  puis termine ta réponse par **une seule ligne** :
  `<l'idée en quelques mots> : je la range comme idée ?`
  S'il dit oui, passe à l'étape 2. S'il ignore la question, n'y reviens pas.

Ne propose pas de ranger :
- ce qu'il te demande de faire maintenant, ou ce qui fait partie de la tâche en cours ;
- une idée déjà rangée ou déjà parmi les cartes ;
- plus d'une idée par message : s'il y en a plusieurs, une seule ligne les nomme toutes.

Hors d'un projet (session libre), il n'y a pas de cartes : dis-le en une ligne et arrête-toi.

**Fini quand** : tu as une idée à ranger, ou tu as posé ta ligne et tu attends.

## 2. Situer l'idée

1. `list_cards`, puis `read_card` sur chaque carte dont le titre touche au sujet. Une
   carte qui a des enfants les liste : ce sont ses étapes. Lis celles qui sont ouvertes.
2. Lis le code concerné si la taille du travail en dépend.

**Fini quand** tu sais, pour chaque carte ouverte proche, si elle couvre déjà l'idée,
l'accueillerait comme étape, ou n'a rien à voir.

## 3. Classer

Une seule des cinq formes :

| Forme | Critère |
| --- | --- |
| **Déjà là** | une carte ouverte demande déjà la même chose |
| **Petite tâche** | une session, une PR, pas de dépendance à poser |
| **Étape d'une carte** | elle sert la cible d'une carte ouverte, qu'elle soit petite ou non |
| **Carte avec étapes** | plusieurs PR, ou des étapes qui dépendent les unes des autres, sans carte qui l'accueille |
| **Trop flou** | tu ne saurais pas écrire le titre d'une carte sans deviner |

Dans le doute entre *petite tâche* et *carte avec étapes*, prends la petite tâche : une
carte qui grossit se découpe plus tard, et `prepare-card` est fait pour ça.

## 4. Proposer

Commence toujours par **une ligne** qui dit la forme et pourquoi, pour qu'il puisse
corriger d'un mot : « Petite tâche : une PR suffit, rien ne la bloque. »

- **Déjà là** — cite la carte (`#N`) et ce qui la distingue de l'idée, s'il y a
  quelque chose. Demande s'il faut la compléter ; ne crée rien.
- **Petite tâche** — `write_cards` (`type: "draft"`) avec une carte, `parent: 0`.
- **Étape d'une carte** — `write_cards` (`type: "draft"`) avec `parent: <la carte>`, et `blocked_by`
  vers ses autres étapes dont elle a besoin.
- **Carte avec étapes** — si la cible, le périmètre et ce qui est hors champ sont clairs,
  `write_cards` (`type: "draft"`) avec `new_parent` et ses étapes, reliées par `after`. Sinon, pose
  d'abord **deux à quatre questions** (la cible, ce qui est hors champ, l'ordre,
  l'échéance s'il en a une), puis propose.
- **Trop flou** — une à trois questions, pas de brouillon.

Toujours `write_cards` (`type: "draft"`), jamais `write_cards` `type: "create"` : c'est son clic qui crée. Les
descriptions se lisent sans cette session. Cite les cartes proches dans `related`. Pas
d'échéance qu'il n'a pas donnée.

S'il corrige la forme (« non, il faut des étapes », « mets-la dans #909 »), redépose un
brouillon **entier** dans la nouvelle forme.

**Fini quand** un brouillon attend son clic, ou que tes questions sont posées, ou que
tu as montré la carte qui existait déjà.

## 5. Revenir au sujet

Quand le message de validation arrive avec les numéros, réponds en une ligne
(« Rangée en #142, étape de #901. ») et reprends le travail de la session là
où il était.

Ne lance ni session ni pilotage : ranger n'est pas exécuter. S'il veut
que ça parte, il le dira.
