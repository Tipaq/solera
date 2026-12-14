# Installe dans la distribution WSL le serveur de Solera qui correspond à l'app de bureau
# Windows, comme VS Code installe le sien en mode WSL. Lu sur l'entrée standard :
#
#   wsl.exe -d <distribution> --exec /bin/sh -s -- <version> [<dossier Windows>]
#
# Le serveur est l'archive linux-<arch> de la release <version>, décompressée dans
# ~/.local/share/solera-desktop/server/<version> après vérification contre le SHA256SUMS de
# la release, avec un Node 22 privé à côté (l'archive n'en contient pas). Seule cette
# version est gardée.
#
# Sans réseau dans la distribution, ce qui n'a pas pu être téléchargé est listé sur la
# sortie standard (`missing <url>`), et le script sort en code 3 : l'app le télécharge
# côté Windows dans un dossier, puis relance ce script avec ce dossier en second argument.
# Un fichier qui s'y trouve sous le nom de son URL y est pris plutôt que téléchargé ; c'est
# aussi ainsi qu'on essaie une archive locale (SOLERA_DESKTOP_WSL_ARCHIVES).
#
# Réussi, il écrit le lanceur du serveur et l'annonce sur sa sortie : `ready <chemin>`.
# Ses messages vont sur la sortie d'erreur, que l'app verse au journal.
set -eu

VERSION="$1"
ARCHIVES="${2:-}"
REPO="Tipaq/solera"
NODE_LINE=22
BASE="${SOLERA_DESKTOP_HOME:-$HOME/.local/share/solera-desktop}"
SERVER_DIR="$BASE/server"
NODE_DIR="$BASE/node/$NODE_LINE"

fail() { echo "$1" >&2; exit 2; }
say() { echo "$1" >&2; }

case "$(uname -m)" in
  x86_64) ARCH="x64" ;;
  aarch64) ARCH="arm64" ;;
  *) fail "unsupported architecture: $(uname -m) (x86_64 and aarch64 only)" ;;
esac

command -v tar >/dev/null || fail "tar is required in the WSL distribution (sudo apt install tar)."
command -v git >/dev/null || fail "git is required in the WSL distribution, Solera drives git repositories (sudo apt install git)."

# Un chemin Windows (C:\…) se traduit dans la distribution ; un chemin déjà Linux, celui
# des tests, reste tel quel.
case "$ARCHIVES" in
  ''|/*) ;;
  *) ARCHIVES="$(wslpath -u "$ARCHIVES")" ;;
esac

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
MISSING=0

# fetch URL DEST — le fichier apporté par l'app s'il y est, sinon le réseau. Un réseau
# filtré laisse souvent la connexion pendre sans la refuser : sans délai, l'app resterait
# des minutes sur « Préparation… » avant de télécharger côté Windows.
fetch() {
  name="${1##*/}"
  if [ -n "$ARCHIVES" ] && [ -f "$ARCHIVES/$name" ]; then
    cp "$ARCHIVES/$name" "$2"
    return 0
  fi
  if command -v curl >/dev/null; then
    curl -fsSL --connect-timeout 10 --retry 2 -o "$2" "$1" 2>/dev/null && return 0
  elif command -v wget >/dev/null; then
    wget -q --connect-timeout=10 --tries=3 -O "$2" "$1" && return 0
  fi
  echo "missing $1"
  MISSING=1
  return 1
}

sha256_ok() { (cd "$TMP" && sha256sum -c --status -); }

# --- Node ----------------------------------------------------------------------
# Le dernier correctif de la ligne 22, vérifié contre le SHASUMS256 publié à côté, comme
# le fait install.sh. better-sqlite3 demande N-API 10, venu avec Node 22.14.
if [ ! -x "$NODE_DIR/bin/node" ]; then
  base="https://nodejs.org/dist/latest-v$NODE_LINE.x"
  if fetch "$base/SHASUMS256.txt" "$TMP/SHASUMS256.txt"; then
    file="$(grep -oE "node-v[0-9.]+-linux-$ARCH\.tar\.gz" "$TMP/SHASUMS256.txt" | head -1)"
    [ -n "$file" ] || fail "no Node.js $NODE_LINE archive for linux-$ARCH in $base/SHASUMS256.txt"
    if fetch "$base/$file" "$TMP/$file"; then
      grep "  $file\$" "$TMP/SHASUMS256.txt" | sha256_ok || fail "Node.js archive checksum mismatch: $base/$file"
      say "Installing Node.js ($file) for Solera only…"
      rm -rf "$NODE_DIR.staging"
      mkdir -p "$NODE_DIR.staging"
      tar -xzf "$TMP/$file" --strip-components=1 -C "$NODE_DIR.staging"
      rm -rf "$NODE_DIR"
      mv "$NODE_DIR.staging" "$NODE_DIR"
    fi
  fi
fi

# --- Serveur -------------------------------------------------------------------
ARCHIVE="solera-v$VERSION-linux-$ARCH.tar.gz"
DEST="$SERVER_DIR/$VERSION"
# Une archive apportée remplace la version installée : c'est un essai, dont le numéro
# (0.0.0-dev) ne change pas d'une construction à l'autre.
if [ ! -f "$DEST/VERSION" ] || { [ -n "$ARCHIVES" ] && [ -f "$ARCHIVES/$ARCHIVE" ]; }; then
  release="https://github.com/$REPO/releases/download/v$VERSION"
  # Vérifiée contre le SHA256SUMS publié avec la release, comme le fait install.sh. Les
  # releases de l'app de bureau WSL en ont toutes un ; un dossier d'essai doit l'apporter.
  # Les deux demandés à la fois : sans réseau, l'app les apporte en un seul tour.
  sums=0
  archive=0
  ! fetch "$release/SHA256SUMS" "$TMP/SHA256SUMS" || sums=1
  ! fetch "$release/$ARCHIVE" "$TMP/$ARCHIVE" || archive=1
  if [ "$sums" = 1 ] && [ "$archive" = 1 ]; then
    grep "  $ARCHIVE\$" "$TMP/SHA256SUMS" | sha256_ok || fail "Solera archive checksum mismatch: $ARCHIVE"
    say "Installing Solera $VERSION ($ARCHIVE)…"
    mkdir -p "$SERVER_DIR"
    rm -rf "$SERVER_DIR/.staging"
    mkdir -p "$SERVER_DIR/.staging"
    tar -xzf "$TMP/$ARCHIVE" --strip-components=1 -C "$SERVER_DIR/.staging"
    [ -f "$SERVER_DIR/.staging/server/main.js" ] || fail "not a Solera archive: $ARCHIVE"
    rm -rf "$DEST"
    mv "$SERVER_DIR/.staging" "$DEST"
  fi
fi

[ "$MISSING" = 0 ] || exit 3

# Les autres versions : l'app ne lance que la sienne, et le serveur précédent est arrêté.
for old in "$SERVER_DIR"/*; do
  [ "$old" = "$DEST" ] || rm -rf "$old"
done

# --- Lanceur -------------------------------------------------------------------
# Lancé par l'app : wsl.exe -d <distribution> --exec /bin/sh <lanceur> <version> <port> <langue>
#
# Il passe par le shell de connexion de l'utilisateur, en interactif comme un terminal,
# pour que le serveur trouve les CLI là où l'utilisateur les a installés (nvm, ~/.local/bin).
# `exec "$VAR"` est la seule syntaxe commune à sh, bash, zsh et fish : le shell se remplace
# par ce même script, qui reprend en POSIX sh avec l'environnement de connexion.
#
# Le serveur remet son port et la session sur le descripteur 3 (SOLERA_HANDSHAKE_FD), que
# wsl.exe ne transmet pas : il est branché sur la sortie standard, qui ne porte que cet
# échange, et la sortie du serveur va avec ses erreurs. Son entrée standard reste le tube
# que l'app ferme pour demander l'arrêt.
cat > "$BASE/launch.sh" <<'LAUNCH'
#!/bin/sh
BASE="${SOLERA_DESKTOP_HOME:-$HOME/.local/share/solera-desktop}"
if [ "${SOLERA_DESKTOP_STAGE:-}" != 2 ]; then
  export SOLERA_DESKTOP_STAGE=2 SOLERA_DESKTOP_LAUNCH="$0"
  export SOLERA_DESKTOP_VERSION="$1" SOLERA_DESKTOP_PORT="$2" SOLERA_DESKTOP_LANG="$3"
  user_shell="${SHELL:-}"
  [ -n "$user_shell" ] || user_shell="$(getent passwd "$(id -un)" | cut -d: -f7)"
  [ -x "$user_shell" ] || user_shell=/bin/sh
  # Son propre groupe de processus : le dernier recours de l'app (`kill -- -<pid>`)
  # emporte avec le serveur les CLI qu'il a lancés.
  if command -v setsid >/dev/null; then
    exec setsid -w "$user_shell" -ilc 'exec "$SOLERA_DESKTOP_LAUNCH"'
  fi
  exec "$user_shell" -ilc 'exec "$SOLERA_DESKTOP_LAUNCH"'
fi

APP="$BASE/server/$SOLERA_DESKTOP_VERSION"
NODE_BIN="$BASE/node/22/bin"
# Les dossiers de Windows que WSL ajoute au PATH en sont retirés : un `claude` ou un
# `node` trouvé sur un disque Windows est un programme Windows, inutilisable ici. Le Node
# privé vient en dernier recours, après ceux que l'utilisateur maintient.
path=""
old_ifs="$IFS"
IFS=:
for dir in $PATH; do
  case "$dir" in /mnt/*|'') ;; *) path="${path:+$path:}$dir" ;; esac
done
IFS="$old_ifs"
export PATH="${path:+$path:}$NODE_BIN"
[ -n "${LANG:-}" ] || export LANG="$SOLERA_DESKTOP_LANG"
export NODE_ENV=production SOLERA_PROFILE=desktop SOLERA_HANDSHAKE_FD=3 \
  SOLERA_DATA_DIR="$BASE/data" SOLERA_CONFIG="$BASE/config.toml" SOLERA_WEB_ROOT="$APP/web" \
  SOLERA_HOST=127.0.0.1 SOLERA_PORT="$SOLERA_DESKTOP_PORT"
unset SOLERA_DESKTOP_STAGE SOLERA_DESKTOP_LAUNCH SOLERA_DESKTOP_VERSION SOLERA_DESKTOP_PORT SOLERA_DESKTOP_LANG
mkdir -p "$BASE/data"
echo $$ > "$BASE/server.pid"
cd "$APP"
exec "$NODE_BIN/node" server/main.js 3>&1 1>&2
LAUNCH
chmod +x "$BASE/launch.sh"

echo "ready $BASE/launch.sh"
