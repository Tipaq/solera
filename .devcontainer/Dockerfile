# syntax=docker/dockerfile:1

# Le dev container de Solera lui-même (#388) : de quoi installer, vérifier et lancer le
# dépôt, suites d'interface comprises. Préconstruit en CI (`.github/workflows/devcontainer.yml`)
# pour le pod de projet de Kubernetes, construit sur place par Docker ailleurs.
#
# Debian bookworm, comme l'image « workstation » du mode hôte : un worktree installé
# d'un côté garde un node-pty que l'autre peut charger. Compilé contre la glibc 2.41 de
# trixie, il réclamerait `__isoc23_strtol`, absent de bookworm.

# ---- git : celui de bookworm (2.39) fait sauter des tests (#390) ----
FROM node:22-bookworm AS git
ARG GIT_VERSION=2.56.1
ARG GIT_SHA256=f0b0bf89264b9bd2e1c640363e7529643989da76281600473c50745cd34a607f
RUN apt-get update \
 && apt-get install -y --no-install-recommends libcurl4-openssl-dev libexpat1-dev zlib1g-dev libssl-dev \
 && rm -rf /var/lib/apt/lists/*
RUN curl -fsSLo /tmp/git.tar.xz "https://mirrors.edge.kernel.org/pub/software/scm/git/git-${GIT_VERSION}.tar.xz" \
 && echo "${GIT_SHA256}  /tmp/git.tar.xz" | sha256sum -c - \
 && tar -xJf /tmp/git.tar.xz -C /tmp \
# Sans Rust : les parties de git écrites en Rust sont optionnelles, et exigeraient cargo.
 && options="prefix=/usr/local NO_RUST=1 NO_TCLTK=1 NO_PERL=1 NO_PYTHON=1 NO_GETTEXT=1" \
 && make -C "/tmp/git-${GIT_VERSION}" -j"$(nproc)" $options all \
 && make -C "/tmp/git-${GIT_VERSION}" $options DESTDIR=/out install

# ---- le dev container ----
# L'image complète, pas slim : node-pty et better-sqlite3 compilent par node-gyp
# (python3, make, g++ y sont déjà).
FROM node:22-bookworm
COPY --from=git /out/usr/local /usr/local

# gh, comme dans l'image « workstation » ; fontconfig et des polices, sans quoi les
# captures des suites n'ont aucun texte ; iproute2 pour le `ss` de scripts/dev.sh.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl gnupg \
 && install -d -m 0755 /etc/apt/keyrings \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli.gpg \
 && echo "deb [signed-by=/etc/apt/keyrings/githubcli.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends gh jq less procps iproute2 fontconfig fonts-dejavu-core fonts-liberation \
 && rm -rf /var/lib/apt/lists/*

# Sans locale, Chromium refuse les noms de téléchargement non ASCII (#389).
ENV LANG=C.UTF-8 \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

# pnpm à la version du `packageManager` du dépôt, posé par corepack dans le HOME de
# `node` : le pod n'a pas de HOME persistant, il n'aurait pas à le retélécharger.
COPY package.json /tmp/solera/package.json
RUN corepack enable \
 && su node -c "cd /tmp/solera && corepack install"

# Chromium et ses bibliothèques, à la version de Playwright du lockfile : un navigateur
# d'une autre révision ne se lance pas. Le dossier est à `node`, qui peut y installer
# lui-même une nouvelle révision avant que la CI ne reconstruise l'image.
COPY pnpm-lock.yaml /tmp/solera/pnpm-lock.yaml
RUN version="$(sed -n 's/^  playwright@\([0-9][0-9.]*\):$/\1/p' /tmp/solera/pnpm-lock.yaml | head -n 1)" \
 && test -n "$version" \
 && npx -y "playwright@${version}" install --with-deps chromium \
 && chown -R node:node /ms-playwright \
 && rm -rf /tmp/solera /root/.npm /var/lib/apt/lists/*

# Les volumes du pod se montent sous ~/.local/share/solera, et le runtime créerait
# leurs parents au nom de root : ~/.local/share resterait fermé à `node` (store pnpm,
# données de scripts/dev.sh).
RUN install -d -o node -g node /home/node/.local /home/node/.local/share /home/node/.config /home/node/.cache

USER node
