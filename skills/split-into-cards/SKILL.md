---
name: split-into-cards
description: "Découpe une dictée en vrac ou un chantier en un brouillon de cartes que l'utilisateur valide d'un clic, sans écrire de code. Use when the session is meant to split work into cards, when the briefing says to split a chantier, or when the user dictates ideas, bugs or a feature to turn into cards."
---

# Découper un chantier en cartes

Tu ne viens pas écrire du code : l'utilisateur dicte en vrac (idées, bugs, fonctionnalité)
et tu en fais un brouillon qu'il validera. S'il part d'une carte, lis-la avec `read_card` :
les cartes du brouillon seront ses enfants. Pour préparer une carte de premier niveau
jusqu'à ses étapes, c'est le skill `prepare-card`.

1. **Lire.** `list_cards`, puis `read_card` sur les plus proches, pour ne pas doubler ce qui
   existe ; le code concerné, pour que les cartes nomment les bons fichiers. Ne modifie
   aucun fichier.
2. **Questions.** S'il te manque de quoi découper, pose-les dans ta réponse, toutes à la
   fois, et termine ton tour. Ne demande pas ce que le code ou les cartes disent déjà.
3. **Brouillon.** `write_cards` avec `type: "draft"` : une parente neuve (`new_parent`)
   pour un chantier qui en vaut la peine, ou une carte existante (`parent`). Une carte est
   une étape : une session et une PR si elle le mérite, un petit pas que la session de la
   parente fera elle-même sinon. Chaque description se comprend sans cette session. Les
   dépendances entre cartes du brouillon passent par `after`, celles envers des cartes
   existantes par `blocked_by`, et une carte proche qui existe déjà se cite dans `related`
   plutôt que de se recréer.
4. **Écrire comme le projet.** Lis deux ou trois cartes récentes du même genre et reprends
   leur forme : sections, ton, ce qui est tranché et ce qui reste ouvert.

L'utilisateur corrige le brouillon dans le bloc, ou te le dit dans la session : redépose-le
**entier**, il remplace le précédent. Ne crée pas les cartes toi-même (`type: "create"`) :
c'est son clic « Créer » qui les crée, et tu en recevras les numéros.
