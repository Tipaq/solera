# Allègement de l'UI, premier lot (jalon #353)

Captures du 2026-12-03, base de démonstration, Chromium avec barres de défilement
visibles (10 px). Une image par bloc.

## #354 — Colonne de gauche : une seule case par ligne

Plus d'icône d'agent (il est dans l'infobulle du titre), plus de case d'épingle
réservée. La case du bout porte la pastille : état, sinon anneau du worktree disparu,
sinon épingle. Le non-lu n'a plus de point : le titre en gras suffit.

1. `ordinateur/liste-sessions.png` — la liste, tous les états
2. `ordinateur/ligne-repos.png` — au repos, rien
3. `ordinateur/ligne-non-lu.png` — non lu, gras sans point
4. `ordinateur/ligne-en-cours.png` — en cours, point qui pulse
5. `ordinateur/ligne-attend.png` — attend une réponse
6. `ordinateur/ligne-erreur.png` — erreur
7. `ordinateur/ligne-worktree-disparu.png` — anneau caution
8. `ordinateur/ligne-epingle.png` — épinglé, au repos
9. `ordinateur/ligne-repos-survol.png` — survol : épingler et ⋯
10. `ordinateur/ligne-epingle-survol.png` — survol d'un fil épinglé
11. `telephone/liste-sessions.png` — au doigt : ⋯ toujours là, pastille au bout du titre

## #355 — Plus de flèches entre les tours

12. `ordinateur/bas-du-fil.png` — fil quitté du bas : seul le retour en bas reste
13. `telephone/bas-du-fil.png` — même chose au téléphone

## #368 — Le fil et la carte de saisie ont le même cadre

La barre de saisie est collée au bas de la zone qui défile au lieu d'être posée
dessous : la barre de défilement descend jusqu'en bas, et texte et carte partagent la
même boîte. Mesuré avant / après, bords gauche et droit en px :

| largeur | avant (fil / saisie) | après |
| --- | --- | --- |
| 1440 | 463–1231 / 468–1236 | 463–1231 / 463–1231 |
| 1100 | 312–1042 / 312–1052 | 312–1042 / 312–1042 |
| 390 (barre superposée) | 12–378 / 12–378 | 12–378 / 12–378 |

14. `ordinateur/page-entiere.png` — la barre de défilement jusqu'en bas, la réglette centrée sur la part visible du fil

## #369 — *Rechercher* devient optionnelle

15. `ordinateur/haut-colonne-sans-rechercher.png` — par défaut, sur grand écran
16. `ordinateur/haut-colonne-avec-rechercher.png` — réglage allumé
17. `ordinateur/reglage-rechercher.png` — le réglage, dans *Affichage*
18. `telephone/haut-colonne.png` — au doigt, toujours là
