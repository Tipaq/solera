# Code mort de la refonte tout-cartes (#464) : rien de visible ne change

Captures avant (`avant/`, branche `jalon/448-…` à `c60ca3f6`) et après (`apres/`, la branche de #464), sur un même serveur d'essai semé par `demo-seed`, en 1440 × 900, thème sombre, en français. Comparaison au pixel par un canvas de Chromium.

| Capture | Résultat |
|---|---|
| 01 colonne de gauche | identique |
| 02 accueil des projets | identique |
| 03 à 06 page projet : Cartes, Sessions, Worktrees, Actions | identiques (06 : 1 px d'anticrénelage) |
| 07 page carte | identique |
| 08 à 10 Bibliothèque : Sessions, Actions, Artefacts | identiques |
| 11 conversation | identique |
| 12 paramètres du projet | identique, sauf l'âge relatif « 2 min » de l'Activité |
| 13 Réglages › Apparence › La colonne | **écart voulu** : l'interrupteur « Puce du projet » est retiré |

« Puce du projet » n'avait plus d'effet depuis la nouvelle colonne (#455) : plus aucune ligne ne reçoit le projet à afficher. La note de #455 renvoyait ce choix à #463 ou #464.
