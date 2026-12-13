# Palette Ctrl K et page projet : prototype contre implémentation (#462)

Captures du 2026-12-13, données de démo (`demo-seed`), 1440 × 900, en français.

- `prototype/` : le prototype à l'étiquette `proto-352-reference` (`1e66a14f`).
- `branche/` : la branche du jalon #448 après la fusion de la PR #346 (`3ee86e75`).
- `paires/` : les deux côte à côte, une image par état.

La palette est ouverte sur la conversation « Add offline caching for forecasts » de
Nimbus. Seule la palette est capturée, une image par bloc.

| État | Fichier | Écart |
| --- | --- | --- |
| Palette vide | `1-vide.png` | « Ouvrir la page du projet » au lieu de « Ouvrir le tableau » ; préfixe `?` au pied |
| Recherche générale « forecast » | `2-recherche-forecast.png` | Famille « Contenu des fichiers » en plus, pastille « Cette session » |
| Préfixe `>` | `3-prefixe-commandes.png` | « Ouvrir la page du projet » |
| Préfixe `#` | `4-prefixe-cartes.png` | Aucun (préfixe `?` au pied) |
| Préfixe `@` | `5-prefixe-projets.png` | Aucun (préfixe `?` au pied) |
| Carte et session « offline » | `6-carte-et-session-offline.png` | Famille « Contenu des fichiers » en plus |
| Projet « nimbus » | `7-projet-nimbus.png` | Famille « Contenu des fichiers » en plus |
| Page projet, aucun fichier ouvert | `8-page-projet.png` | Aucun : le panneau monté n'ajoute rien de visible |

Ces écarts sont voulus :

- **« Ouvrir la page du projet »** : le tableau n'existe plus. La commande mène à
  `/cartes/:id`, et se cache quand on y est déjà.
- **Contenu des fichiers, préfixe `?` et pastille** : la recherche dans le contenu a été
  décidée après le prototype (note de #352). Le prototype n'a donc rien en face.

Sans équivalent dans le prototype, branche seule :

- `branche/9-contenu-page-projet.png` : `?rememberForecast` sur la page de Nimbus. La
  pastille vaut « Nimbus », et la racine du projet n'a pas ce fichier, qui ne vit que
  dans le worktree de la session.
- `branche/10-panneau-ouvert-a-la-ligne.png` : un résultat ouvert dans le panneau de la
  page projet, curseur sur la ligne trouvée (L 3).
