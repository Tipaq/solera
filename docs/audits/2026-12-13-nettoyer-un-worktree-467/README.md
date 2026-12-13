# Nettoyer un worktree (#467) : prototype contre branche

Chaque état est capturé deux fois, dans le même navigateur (1440 × 900, français) et sur
les mêmes données : `demo-seed` sur un serveur d'essai commun, plus deux arbres posés
dans le dépôt de Nimbus, `feat/80-export-csv` (fusionné dans la base) et `feat/81-neuf`
(sans premier commit, créé hors de Solera). Le vrai prototype, lancé depuis l'étiquette
`proto-352-reference`, est dans [`prototype/`](prototype/), et cette branche dans
[`branche/`](branche/), sous le même nom de fichier. Seule la zone de la page (`main`) est
capturée, sauf pour les dialogues.

Comparaison pixel à pixel :

1. `01-worktrees` — l'onglet Worktrees, groupes à l'ouverture : **identique**.
2. `02-livres-deplies` — « Fusionnés ou vides, à nettoyer » déplié, l'arbre neuf compris : **identique**. Les groupes et le filtre « À nettoyer » n'ont pas changé.
3. `03-menu-arbre-neuf` — **écart voulu** : au prototype, le ⋯ de l'arbre neuf n'offre que « Nettoyer l'arbre et sa branche ». Un arbre sans premier commit n'est plus proposé au nettoyage (doc de `WorktreeState`). Comme ce ⋯ n'aurait plus aucune entrée, il n'est pas affiché ; sa place est gardée.
4. `04-menu-arbre-fusionne` — le ⋯ d'un arbre fusionné : identique, à 4 pixels près (anticrénelage d'un coin de bordure, écart d'une unité).

Branche seule, le prototype passant par `window.confirm` :

5. `05-confirmation` — la confirmation, en `ConfirmDialog`.
6. `06-refus` — un fichier est écrit dans l'arbre après l'ouverture du dialogue. Le serveur refuse (`requireStates`), la liste se rafraîchit et range l'arbre en « Non commité », et le dialogue reste ouvert avec la raison. L'arbre et sa branche restent en place.
