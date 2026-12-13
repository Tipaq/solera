# Page carte (#458) : prototype contre branche

Chaque état est capturé deux fois, dans le même navigateur (1440 × 900, français) et sur
les mêmes données (`demo-seed`, un serveur d'essai commun lancé depuis cette branche, plus
six notes sur #11 et le lien « #2 bloque #10 » posés par l'API) : le vrai prototype,
lancé depuis l'étiquette `proto-352-reference`, dans [`prototype/`](prototype/), et cette
branche dans [`branche/`](branche/), sous le même nom de fichier. Une image par bloc de la
page. La barre de variantes du prototype est masquée : la page carte n'en a pas.

Comparaison pixel à pixel : identique, sauf ce qui est dit en face.

Une carte seule (#2 « Offline caching for forecasts », une session, une note) :

1. `01-en-tete` — projet et parente au-dessus du titre, état, icône du panneau Infos, ⋯
2. `02-sessions` — une session en erreur, ses jetons et son ancienneté
3. `03-etapes-vide` — Étapes sans sous-carte : « + Étape » seul
4. `04-description` — la description rendue
5. `05-notes-une` — une note repliée
6. `06-infos` — le panneau Infos : état, dates, parente, échéance, branche, dernière activité, blocages, citée par, jetons, + Ajouter une propriété, pièces jointes
7. `07-lanceur` — « Nouvelle session » ouvre le lanceur sur place, départs Préparer et Réaliser *(un chiffre de l'ancienneté, capturé à une autre minute)*
8. `08-titre-edition` — le titre en édition
9. `09-description-edition` — la description en édition
10. `10-menu-etat` — le menu d'état du panneau
11. `11-menu-plus` — le ⋯ de l'en-tête : Supprimer
12. `12-ajouter-propriete` — le popover « Ajouter une propriété »
13. `13-infos-replie` — le panneau replié, l'icône à la même place *(un chiffre de l'ancienneté)*

La carte qui attend ta vérification (#4) :

14. `14-en-tete-valider` — « Valider » à côté de l'état

Une carte mère (#11 « v1.2 — offline et radar », trois étapes, six notes) :

15. `15-en-tete-mere`
16. `16-sessions-aucune` — aucune session
17. `17-etapes-graphe` — compte, barre, + Étape, Lancer, graphe ELK en deux vagues
18. `18-notes` — cinq notes sur six, « Afficher plus », « Tout afficher »
19. `19-infos-mere` *(un chiffre de « Dernière activité »)*
20. `20-page-entiere` — toute la zone de la page *(idem)*
21. `21-note-depliee` — une note dépliée
22. `22-notes-toutes` — les six
23. `23-menu-etape` — le ⋯ d'une étape : marquer terminée, attend…, n'attend plus #2
24. `24-etape-ajout` — « + Étape » ouvre le champ sur place
25. `25-lancer-apercu` — l'aperçu du lancement. **Écart attendu** : le prototype reste sur « Lecture du plan… », son front ne sachant plus lire le plan auprès du serveur du jalon depuis #449 ; la branche montre le plan (prêtes, en attente, en cours, branche de fusion).
26. `26-lanceur-mere` — le lanceur d'une carte mère : départs Orchestrer et Préparer

Non capturé : les gestes du pilotage en marche (`−`, `+`, pause, arrêt), faute d'un
pilotage vivant sans CLI ; la story *Page carte/Étapes* montre la section.

Écarts voulus avec le prototype, invisibles sur ces captures :

- la suppression passe par la fenêtre de confirmation de Solera, plus par `window.confirm` ;
- l'activité d'une session au travail est l'activité réelle (#452), plus `fakeActivity` ;
- plus de bandeau « cases d'avant le tout-cartes » ni de conversion : #450 a migré les cases en sous-cartes, et la description s'enregistre telle quelle ;
- le panneau Infos se retient sous `solera.cardPage.infos`.
