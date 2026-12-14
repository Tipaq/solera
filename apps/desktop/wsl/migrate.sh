# Recopie dans la distribution WSL les données d'une app de bureau Windows d'avant WSL2,
# dont le serveur tournait sous Windows. Lu sur l'entrée standard :
#
#   wsl.exe -d <distribution> --exec /bin/sh -s -- <dossier de l'app sous Windows>
#
# Une seule fois : rien n'est fait quand la distribution a déjà une base. L'original reste
# intact sous Windows. Sont recopiés la base, la clé qui chiffre ses secrets et ce qui en
# dépend (conversations, pièces jointes, mémoire, comptes des agents), et `config.toml` ;
# pas les worktrees ni les CLI installés pour Windows, inutilisables ici.
#
# Annonce sur sa sortie `migrated` ou `skipped` ; ses messages vont sur la sortie d'erreur.
set -eu

SOURCE="$1"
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
# Un dossier `data` laissé par un lancement sans base reçoit la copie ; sinon, elle y entre
# d'un coup.
if [ -d "$BASE/data" ]; then
  cp -R "$BASE/data.staging/." "$BASE/data/"
  rm -rf "$BASE/data.staging"
else
  mv "$BASE/data.staging" "$BASE/data"
fi
echo migrated
