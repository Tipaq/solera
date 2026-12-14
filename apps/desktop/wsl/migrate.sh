# Recopie dans la distribution WSL les données d'une app de bureau Windows d'avant WSL2,
# dont le serveur tournait sous Windows. Lu sur l'entrée standard :
#
#   wsl.exe -d <distribution> --exec /bin/sh -s -- <dossier de l'app sous Windows> <version>
#
# Une seule fois : rien n'est fait quand la distribution a déjà une base. L'original reste
# intact sous Windows. Sont recopiés la base, la clé qui chiffre ses secrets et ce qui en
# dépend (conversations, pièces jointes, mémoire, comptes des agents), et `config.toml` ;
# pas les worktrees ni les CLI installés pour Windows, inutilisables ici.
#
# La copie est ensuite repointée par le serveur de <version>, qu'install.sh vient de poser :
# ses chemins Windows passent sous la distribution, le dossier de l'app vers la copie et
# chaque lecteur vers son montage (`C:\dev\p` → `/mnt/c/dev/p`). Elle n'entre en place
# qu'une fois repointée : un échec laisse la distribution sans base, et l'app réessaie au
# lancement suivant.
#
# Annonce sur sa sortie `migrated` ou `skipped` ; ses messages vont sur la sortie d'erreur.
set -eu

SOURCE="$1"
VERSION="$2"
WINDOWS_SOURCE="$1"
BASE="${SOLERA_DESKTOP_HOME:-$HOME/.local/share/solera-desktop}"

case "$SOURCE" in
  /*) ;;
  *) SOURCE="$(wslpath -u "$SOURCE")" ;;
esac

if [ -e "$BASE/data/solera.db" ] || [ ! -f "$SOURCE/data/solera.db" ]; then
  echo skipped
  exit 0
fi

echo "Copying the data of the Windows app from $SOURCE…" >&2
mkdir -p "$BASE"
rm -rf "$BASE/data.staging"
mkdir -p "$BASE/data.staging"
# La base et son journal WAL ensemble : l'un sans l'autre perdrait les dernières écritures.
for entry in solera.db solera.db-wal solera.db-shm secret.key vapid.json \
  attachments artifacts threads memory skill-library claude-accounts codex-accounts \
  grok-accounts design-systems prototypes schedule-state; do
  if [ -e "$SOURCE/data/$entry" ]; then
    cp -R "$SOURCE/data/$entry" "$BASE/data.staging/$entry"
  fi
done
# La clé des secrets reste lisible du seul utilisateur, comme le serveur la crée.
[ ! -f "$BASE/data.staging/secret.key" ] || chmod 600 "$BASE/data.staging/secret.key"
if [ -f "$SOURCE/config.toml" ] && [ ! -e "$BASE/config.toml" ]; then
  cp "$SOURCE/config.toml" "$BASE/config.toml"
fi

# Le montage des lecteurs : /mnt/ par défaut, ou la racine choisie dans /etc/wsl.conf.
c_drive="$(wslpath -u 'C:\' 2>/dev/null || echo /mnt/c)"
c_drive="${c_drive%/}"
mounts="${c_drive%c}"
set -- --map "$WINDOWS_SOURCE=$BASE"
# La lettre en capitale, comme Windows la donne au cwd dont Claude nomme ses transcripts.
for letter in a b c d e f g h i j k l m n o p q r s t u v w x y z; do
  set -- "$@" --map "$(echo "$letter" | tr a-z A-Z):=$mounts$letter"
done
echo "Repointing its Windows paths…" >&2
# Le serveur n'est pas lancé : la distribution n'avait pas de base. `--force` évite de
# prendre pour lui une édition serveur qui tournerait sur le port par défaut. Il écrit son
# compte rendu sur la sortie d'erreur, la sortie de ce script ne portant que son verdict.
# Le code 1 dit que sa vérification a trouvé à redire (un projet introuvable sous /mnt, un
# dépôt que git ne lit pas, un reste de chemin Windows) : la copie reste utilisable, le
# détail va au journal. Au-delà, le repointage lui-même a échoué.
code=0
SOLERA_PROFILE=desktop SOLERA_DATA_DIR="$BASE/data.staging" SOLERA_CONFIG="$BASE/config.toml" \
  "$BASE/node/22/bin/node" "$BASE/server/$VERSION/server/cli/repoint.js" --solera-only --force "$@" >&2 || code=$?
if [ "$code" -gt 1 ]; then
  rm -rf "$BASE/data.staging"
  echo "Could not repoint the copied data (exit code $code)." >&2
  exit 2
fi
# Un dossier `data` laissé par un lancement sans base reçoit la copie ; sinon, elle y entre
# d'un coup.
if [ -d "$BASE/data" ]; then
  cp -R "$BASE/data.staging/." "$BASE/data/"
  rm -rf "$BASE/data.staging"
else
  mv "$BASE/data.staging" "$BASE/data"
fi
echo migrated
