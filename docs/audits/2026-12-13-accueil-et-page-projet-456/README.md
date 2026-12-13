# Accueil Projets et page projet, onglet Cartes (#456) : prototype contre branche

Chaque état est capturé deux fois, dans le même navigateur (1440 × 900, français) et sur
les mêmes données (`demo-seed`, un serveur d'essai commun) : le vrai prototype, lancé
depuis l'étiquette `proto-352-reference`, dans [`prototype/`](prototype/), et cette
branche dans [`branche/`](branche/), sous le même nom de fichier. Seule la zone de la page
est capturée : la colonne de gauche est celle de #455.

Comparaison pixel à pixel : identique, sauf ce qui est dit en face.

1. `01-accueil-en-tete` — en-tête et barre de l'accueil (`/cartes`)
2. `02-accueil-projets` — les cartes de projet *(seul le point animé « travaille » diffère, capturé à un autre instant)*
3. `03-accueil-sessions` — les sessions actives
4. `04-accueil-recherche` — la recherche de projet
5. `05-projet-en-tete` — titre, onglets Cartes · Sessions · Worktrees · Actions, ⚙ Paramètres
6. `06-projet-barre` — recherche, filtres rapides, Nouvelle carte *(point animé)*
7. `07-cartes-groupes` — les groupes par état, repliés comme à l'ouverture
8. `08-cartes-tout-deplie` — tous les groupes et une carte mère dépliés. **Écart attendu** : la ligne d'une session au travail (#2) n'affiche que l'icône du CLI, parce que le serveur d'essai ne pousse aucune activité (aucun CLI ne tourne) et que rien ne s'affiche sur `null`. Le prototype y mettait une activité factice (`fakeActivity`). Voir 19.
9. `09-filtre-actif` — le filtre « T'attend » actif *(point animé)*
10. `10-recherche` — une recherche *(point animé)*
11. `11-aucune-carte` — aucune carte ne correspond *(point animé)*
12. `12-menu-ligne` — le ⋯ d'une ligne : ouvrir, session, état, supprimer
13. `13-nouvelle-carte` — la fenêtre Nouvelle carte, vide
14. `14-nouvelle-carte-titre` — avec un titre : Créer sans préparer s'active
15. `15-nouvelle-carte-proprietes` — le popover des propriétés *(bord gauche : la colonne de gauche, différente, transparaît sous le voile)*
16. `16-nouvelle-carte-echeance` — une échéance posée *(idem)*
17. `17-onglet-actions` — l'onglet Actions. **Écart hors carte** : le prototype passe le bouton en « Nouvelle action », secondaire ; c'est le travail de #457 (onglets Sessions, Worktrees et Actions).
18. `18-parametres` — les Paramètres du projet, sans onglets (`/cartes/:id/reglages`) *(capturé avant la fusion de #449 : depuis, le front du prototype ne charge plus cette page contre le serveur du jalon)*
19. `19-ligne-au-travail` — une session au travail, avec l'activité réelle (#452) : côté branche, la trame `activity` que le serveur pousse (`Edit · inbox.ts`) est injectée dans la websocket de la page. Seul le texte diffère, le factice du prototype tournant d'une ligne à l'autre ; gabarit, typographie, hauteur et alignement sont identiques.
