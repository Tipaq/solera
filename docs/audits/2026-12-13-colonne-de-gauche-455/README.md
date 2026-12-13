# La nouvelle colonne de gauche (#455) : prototype contre branche

Chaque état est capturé deux fois, dans le même navigateur (1440 × 900, français, thème
sombre) et sur les mêmes données (`demo-seed`, un serveur d'essai commun lancé depuis
cette branche, une session épinglée et une archivée posées par l'API) : le vrai
prototype, lancé depuis l'étiquette `proto-352-reference` (son propre front, servi par
Vite contre ce serveur), dans [`prototype/`](prototype/), et cette branche dans
[`branche/`](branche/), sous le même nom de fichier. Une image par bloc de la colonne.

Comparaison pixel à pixel : identique, sauf ce qui est dit en face.

Réglages par défaut (tous les projets, rangés par carte) :

1. `01-entrees` — Nouvelle session · Rechercher (Ctrl K) · Projets (+) · Bibliothèque
2. `02-activite` — ce qui t'attend, puis ce qui tourne ; plus les non lues *(point animé « travaille », 6 × 8 px)*
3. `03-epinglees` — une session épinglée
4. `04-liste-par-carte` — périmètre, menu de réglage, projets, cartes, « Sans carte »
5. `05-colonne-entiere` — toute la colonne *(point animé, et l'ancienneté « 3 min » / « 4 min », capturée à une autre minute)*
6. `06-survol-projet` — le + d'un projet au survol
7. `07-menu-carte` — le ⋯ d'une carte. **Écart voulu** : « Épingler » ajouté (voir plus bas), d'où 36 px de plus
8. `08-menu-reglage` — regrouper par projet, cartes, statut, dernière activité, planifiées, tri, sessions affichées
9. `09-menu-reglage-cartes` — non / par carte / en arbre / cartes seules
10. `10-menu-perimetre` — Tous les projets, puis chaque projet
11. `11-menu-session` — le ⋯ d'une session : « Déplacer… »
12. `12-deplacer` — sa fenêtre : un projet, garder en note, créer un projet. **Écart voulu** : « Sortir du projet » en dernière ligne, pour une session rangée (voir plus bas), d'où 44 px de plus

Autres réglages :

13. `13-liste-en-arbre` — l'arbre : niveau de 22 px, filet vertical, sessions avant sous-cartes
14. `14-liste-cartes-seules`
15. `15-liste-par-projet` — cartes : non
16. `16-liste-a-plat` — sans regroupement
17. `17-projet-seul-arbre` — un projet seul, en arbre : ⇕ seul, nom qui ouvre la page
18. `18-projet-seul-survol` — son + au survol
19. `19-projet-seul-perimetre` — « Ouvrir la page de Nimbus » en bas du menu
20. `20-projet-seul-a-plat`
21. `21-dix-sessions` — sessions affichées : 10, « Tout voir »
22. `22-archivees` — statut : archivées
23. `23-session-ouverte` — la session ouverte surlignée, sa carte dépliée
24. `24-entree-bibliotheque` — l'entrée active sur `/bibliotheque`

Propres à la branche (pas d'équivalent dans le prototype) :

25. `25-epinglees-avec-carte` — une carte épinglée sous les sessions épinglées, icône sur la colonne d'icônes, nombre de sessions à droite
26. `26-menu-carte-epinglee` — « Désépingler »
27. `27-supprimer-carte` — la confirmation de suppression
28. `28-projet-archive` — les sessions d'un projet archivé (Docs) : le groupe garde son nom, après les autres, sans rangement par carte

Écarts voulus avec le prototype :

- **Épinglées** : le prototype n'y montrait que des sessions ; la carte demande aussi les cartes (`CardDto.pinned`, #451). On épingle une carte par son ⋯, dans l'arbre comme dans les Épinglées.
- la suppression d'une carte passe par la fenêtre de confirmation de Solera, plus par `window.confirm` (comme la page carte, #458) ;
- **« Sortir du projet »** dans « Déplacer… » : le prototype avait retiré le seul geste qui rend une session rangée à « Sans projet » (l'ancien sous-menu « Ranger… »), on le garde ;
- **« Sessions affichées » par groupe** : un nombre ou « Toutes » s'applique à chaque projet (et au groupe « Sans carte ») ; « Remplir » garde la mesure du prototype, 8 lignes par projet et 6 sans carte. Le prototype figeait chaque projet à 8 quel que soit le réglage ;
- un projet choisi puis supprimé ou archivé fait retomber la liste sur « Tous les projets » ;
- les réglages de la liste se retiennent sous `solera.sidebar.sessions`, plus `solera.proto352.sessionsList` ;
- « Remplir la colonne » de la liste remplace le réglage « Sessions dans la sidebar » des Paramètres, retiré avec le budget « ajuster à la hauteur » qui n'avait plus de liste à mesurer.
