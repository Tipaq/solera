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
2. `02-sessions` — une session, ses jetons et son ancienneté *(un chiffre de l'ancienneté, capturé à une autre minute)*
3. `03-etapes-vide` — Étapes sans sous-carte : « + Étape » seul
4. `04-description` — la description rendue
5. `05-notes-une` — une note repliée
6. `06-infos` *(un chiffre de « Dernière activité »)* — le panneau Infos : état, dates, parente, échéance, branche, dernière activité, blocages, citée par, jetons, + Ajouter une propriété, pièces jointes
7. `07-lanceur` — « Nouvelle session » ouvre le lanceur sur place, départs Préparer et Réaliser *(un chiffre de l'ancienneté)*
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
25. `25-lancer-apercu` — l'aperçu du lancement : prêtes, en attente, en cours, branche de fusion. Côté prototype, front **et** serveur à l'étiquette, sur un second `demo-seed` enrichi de la même façon (son front ne lit plus le plan auprès du serveur du jalon). Seul écart : le préfixe de la branche de fusion, `jalon/` contre `parent/`, renommé côté serveur par #449.
26. `26-lanceur-mere` — le lanceur d'une carte mère : départs Orchestrer et Préparer

Une session au travail : la trame `status` (« running ») et la trame `activity` que le serveur pousse (`Edit · cache.ts`) sont injectées dans la websocket de la page, comme pour #456 :

27. `27-session-au-travail` — la ligne de session. Seul le texte de l'activité diffère : le prototype y met une activité factice (`fakeActivity`), la branche l'activité réelle (#452).
28. `28-etape-au-travail` — le nœud de l'étape au travail, avec la même différence.

Écarts voulus, arbitrés par la session de pilotage de #448 :

29. `29-telephone` — la carte #2 sur un téléphone (390 × 844). Le prototype ouvre le panneau Infos sur toute la largeur et la page disparaît ; la branche le garde fermé par défaut sous `md`, et l'ouvre par-dessus la page. Une valeur retenue (`solera.cardPage.infos`) prime.
30. `30-carte-abandonnee` — une carte abandonnée (#9) s'affiche avec sa pastille « Abandonnée » (branche seule : le prototype disait qu'elle n'existait pas).

Non capturé : les gestes du pilotage en marche (`−`, `+`, pause, arrêt), faute d'un
pilotage vivant sans CLI ; la story *Page carte/Étapes* montre la section.

Écarts voulus avec le prototype, invisibles sur ces captures :

- la suppression passe par la fenêtre de confirmation de Solera, plus par `window.confirm` ;
- l'échec de « attend… » ou « n'attend plus » s'affiche sous l'en-tête des Étapes ;
- l'arrêt d'un lancement se confirme par la même fenêtre que la suppression ;
- tant que les cartes se chargent, la page reste vide, plutôt que de dire un instant que la carte n'existe pas ;
- plus de bandeau « cases d'avant le tout-cartes » ni de conversion : #450 a migré les cases en sous-cartes, et la description s'enregistre telle quelle ;
- le panneau Infos se retient sous `solera.cardPage.infos`, et seulement quand on y a touché.
