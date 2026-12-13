# La Bibliothèque (#459) : prototype contre branche

Chaque état est capturé deux fois, dans le même navigateur (1440 × 900, français) et sur
les mêmes données (`demo-seed`, un serveur d'essai commun, une session archivée et une
épinglée posées par l'API) : le vrai prototype, lancé depuis l'étiquette
`proto-352-reference`, dans [`prototype/`](prototype/), et cette branche dans
[`branche/`](branche/), sous le même nom de fichier. Seule la zone de la page (`main`) est
capturée.

Comparaison pixel à pixel : identique, sauf le point animé du filtre « Travaille »
(6 × 6 px, capturé à un autre instant) et l'anticrénelage de l'anneau de focus du champ
de recherche.

1. `01-sessions` — `/bibliotheque/sessions` : les sessions de tous les projets, projet sur chaque ligne *(point animé)*
2. `02-sessions-racine` — `/bibliotheque` ouvre l'onglet Sessions
3. `03-sessions-tout-deplie` — « Au repos, plus anciennes » et « Archivées » dépliés *(point animé)*
4. `04-sessions-filtre` — le filtre « T'attend » actif *(point animé)*
5. `05-sessions-recherche` — une recherche *(point animé, focus)*
6. `06-sessions-menu` — le ⋯ d'une session *(point animé)*
7. `10-savoir` — l'onglet Savoir (page du vault)
8. `20-actions` — l'onglet Actions : actions de tous les projets, puis tâches planifiées (en attendant #460)
9. `30-artefacts` — l'onglet Artefacts

Redirections vérifiées sur la branche : `/sessions` → `/bibliotheque/sessions`,
`/sessions?projet=<id>` → `/cartes/<id>?onglet=sessions`, `/sessions?q=radar` →
`/bibliotheque/sessions?q=radar` (recherche remplie), `/schedules` →
`/bibliotheque/actions`, `/artifacts` → `/bibliotheque/artefacts`.

Non capturé : le menu du compte sans « Artefacts ». Il vit dans la colonne, que le
prototype a refaite (#455) : la comparaison n'aurait pas de sens avant elle.
