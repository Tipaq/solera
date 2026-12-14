# Page projet, onglets Sessions, Worktrees et Actions (#457) : prototype contre branche

Chaque état est capturé deux fois, dans le même navigateur (1440 × 900, français) et sur
les mêmes données (`demo-seed`, un serveur d'essai commun, une session archivée et une
épinglée posées par l'API) : le vrai prototype, lancé depuis l'étiquette
`proto-352-reference`, dans [`prototype/`](prototype/), et cette branche dans
[`branche/`](branche/), sous le même nom de fichier. Seule la zone de la page (`main`) est
capturée.

Comparaison pixel à pixel : identique, sauf ce qui est dit en face. Les seuls écarts
relevés sont le point animé du filtre « Travaille » (6 × 6 px, capturé à un autre
instant) et l'anticrénelage de l'anneau de focus du champ de recherche.

1. `01-sessions` — l'onglet Sessions : barre, filtres, groupes à l'ouverture *(point animé)*
2. `02-sessions-tout-deplie` — « Au repos, plus anciennes » et « Archivées » dépliés *(point animé)*
3. `03-sessions-filtre` — le filtre « T'attend » actif *(point animé)*
4. `04-sessions-recherche` — une recherche *(point animé, focus)*
5. `05-sessions-aucune` — aucune session ne correspond *(point animé, focus)*
6. `06-sessions-menu` — le ⋯ d'une session rattachée : renommer, épingler, changer de carte, détacher, déplacer, archiver, supprimer *(point animé)*
7. `07-sessions-changer-de-carte` — le sélecteur de carte *(point animé)*
8. `08-sessions-menu-sans-carte` — le ⋯ d'une session sans carte : « Rattacher à une carte… » *(point animé)*
9. `10-worktrees` — l'onglet Worktrees : filtres, groupes, état git, session active, carte
10. `11-worktrees-filtre` — le filtre « Non commité » actif
11. `12-worktrees-menu` — le ⋯ d'un arbre : reprendre, nouvelle session, carte
12. `13-worktrees-recherche` — une recherche par `#carte` *(focus)*
13. `20-actions` — l'onglet Actions, « + Nouvelle action » au style commun (secondaire). Seul écart : l'ancienneté d'une exécution de la carte d'action (« il y a 2 j » contre « 1 j »), calculée par du code que cette carte ne touche pas.
14. `21-actions-nouvelle` — le menu « Nouvelle action » ouvert *(idem)*

Non capturé faute de données dans `demo-seed` : la PR d'un arbre (badge et flèche) et
« Nettoyer l'arbre et sa branche » d'un arbre livré. La story *Liste des worktrees* les
montre.
