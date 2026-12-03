---
status: accepted
date: 2026-12-01
---

# Artefacts : l'outil envoie les octets, pas un chemin

L'agent doit pouvoir livrer un fichier (un PDF, une image, un export) que l'utilisateur voit et télécharge dans le fil, quel que soit le déploiement : install locale, Docker, pod.

On décide que **`share_artifact({ path, caption? })` lit le fichier côté processus MCP et en envoie les octets** au serveur par HTTP, avec le jeton de la session. Le serveur ne reçoit jamais un chemin.

- Le serveur ne lit jamais un chemin choisi par l'agent : aucun moyen de lui faire servir un fichier hors de ce que l'agent peut lire lui-même.
- Quand l'agent tourne ailleurs que sur la machine du serveur (jalon #305), il n'y a pas de système de fichiers commun à partager : les octets traversent HTTP, rien d'autre.
- Le contenu est rangé une fois par sha256 sous `<data>/artifacts/`, la ligne de base porte le nom, le type (relevé sur les octets) et la légende. La limite est `MAX_ATTACHMENT_BYTES`, refusée avec un message clair.
- Le droit de lecture est celui des pièces jointes : le propriétaire du fil, et quiconque voit le projet s'il est partagé. L'artefact survit à son fil, donc le droit ne passe pas par la conversation.

Depuis l'ADR 0004 (#365), le processus MCP n'existe plus : le handler de `share_artifact` lit le fichier sur l'hôte, à la portée de la session, et le range sans passer par une route. La route `POST /api/v1/mcp/artifacts` est supprimée. Le principe tient : aucune route ne sert un chemin choisi par l'agent.

Écartés : un dossier « outbox » servi par `tailscale serve` ou Samba (un canal à refaire pour chaque déploiement), et un chemin transmis au serveur (il lirait ce que l'agent désigne, et ne marcherait pas depuis un pod).
