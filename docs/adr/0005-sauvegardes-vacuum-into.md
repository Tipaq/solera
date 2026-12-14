---
status: accepted
date: 2026-12-14
---

# Les sauvegardes : VACUUM INTO, par le serveur, chaque nuit

Jusqu'ici, Solera n'avait aucune sauvegarde planifiée : la base n'était copiée qu'au déménagement d'une instance (`repoint`, `import-instance`) ou à la main avant un déploiement. La base fait 2,5 Go sur le serveur k3s, écrite en continu par une dizaine de sessions (carte #401).

On décide que **le serveur se sauvegarde lui-même**, par une tâche de son ordonnanceur (`backup-instance`, 3 h 30) : la base par `VACUUM INTO` dans un worker, vérifiée par `quick_check` et compressée, avec la mémoire, la bibliothèque de skills, `secret.key` et `vapid.json`, dans un dossier daté. On en garde sept. La restauration est une commande (`restore-backup.js`) qui refuse de tourner à côté d'un serveur et met de côté ce qu'elle remplace. Voir `docs/backup.md`.

- **`VACUUM INTO`** prend une copie cohérente dans une seule transaction de lecture, que le WAL laisse cohabiter avec les écritures, et rend une base compactée. Mesuré le 2026-12-14 sur la base du serveur : 2,5 Go en 70 s, `quick_check` ok.
- **Dans un worker**, avec sa propre connexion : l'appel est synchrone et tiendrait la boucle d'événements une minute. Le code du worker est évalué depuis le module, le pilote lui étant passé par son chemin : ce module est embarqué dans `main.js` comme dans `cli/backup.js`, et un fichier à côté n'aurait pas le même chemin relatif dans les deux.
- **Le fichier écrit est vidé sur disque toutes les deux secondes** : le cache disque compte dans la limite mémoire du conteneur, et une copie complète a mené le pod à 7,49 Go sur 7,52.
- **Par le serveur, pas par un CronJob ni par systemd** : la même chose sur Linux, WSL, macOS, l'application de bureau et Kubernetes, sans rien installer à côté. Le chart n'ajoute qu'un volume facultatif, pour les écrire sur un autre disque.
- **Les clés voyagent avec la base**, ce que `secrets/cipher.ts` cherche justement à éviter pour une base qui fuiterait. Sans `secret.key`, une sauvegarde restaurée perd tous les secrets : on l'accepte, et on le dit dans `docs/backup.md`. Le dossier est en `0700`.

Écartés :

- **Litestream.** Réplication continue du WAL vers un stockage objet, à la seconde près. Mais c'est un process à côté (un sidecar dans le cluster, rien de prévu pour l'application de bureau), il faut un stockage objet que le home server n'a pas, et il ne couvre que la base : la mémoire et les clés demanderaient une seconde mécanique. Perdre au pire une journée est acceptable aujourd'hui ; si ça cesse de l'être, Litestream se pose à côté sans rien défaire.
- **L'API de sauvegarde de SQLite** (`backup()` de better-sqlite3, celle de `repoint`). Elle copie par pages et repart du début quand une autre connexion écrit dans la base : sur le serveur, la copie n'avançait pas (2026-12-13).
- **Une copie de fichiers** (`cp`, instantané de volume) : un `solera.db` copié sans son WAL, ou pendant un report du WAL, n'est pas une base cohérente.
