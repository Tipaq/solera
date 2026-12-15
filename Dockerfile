# syntax=docker/dockerfile:1

# ---- build : monorepo pnpm -> arbre d'exécution autonome dans /out ----
# Image complète (pas slim) : node-pty et better-sqlite3 compilent via node-gyp
# et ont besoin de python3/make/g++, déjà présents ici.
FROM node:22-bookworm AS build
RUN corepack enable
# Le binaire d'Electron ne sert qu'à lancer l'app de bureau depuis le dépôt.
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
WORKDIR /src

# Le store pnpm ne dépend que du lockfile : cette étape reste en cache tant que
# les dépendances ne bougent pas, quel que soit le code copié ensuite.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch

COPY . .
RUN pnpm install --frozen-lockfile --offline

ARG SOLERA_VERSION=dev
RUN SOLERA_VERSION=$SOLERA_VERSION pnpm build \
 && SOLERA_VERSION=$SOLERA_VERSION node scripts/stage-runtime.mjs /out \
# --legacy-peer-deps : le SDK Claude déclare un peer zod@^4 alors que le projet
# est en zod 3 ; pnpm tolère cet écart, la résolution stricte de npm non.
 && cd /out && npm install --omit=dev --legacy-peer-deps \
# Ces paquets optionnels ne contiennent que le binaire `claude`, 263 Mo par
# architecture. Le runner passe toujours `pathToClaudeCodeExecutable`, résolu sur
# le CLI du système ou sur celui que Solera a installé, donc la résolution interne
# du SDK n'est jamais consultée et ce binaire ne servirait à rien.
 && rm -rf /out/node_modules/@anthropic-ai/claude-agent-sdk-*

# ---- runtime ----
FROM node:22-bookworm-slim AS runtime

# git est indispensable (worktrees, diffs) ; tini récolte les enfants des PTY.
#
# Les CLI agents ne sont pas dans l'image. Ils pèsent 263 et 347 Mo, ce qui en
# faisait 73 % du poids, et chaque CLI ajouté aurait creusé l'écart. Solera les
# installe à la demande depuis l'interface, dans le répertoire de données : c'est
# déjà un volume, donc ils survivent au remplacement du conteneur, et l'utilisateur
# n'installe que ceux dont il se sert. npm, fourni par l'image de base, est ce qui
# les pose.
#
# gh aussi : c'est le serveur qui pousse les branches et ouvre les PR des sessions
# (`push_branch`, `open_pr`), avec ses propres identifiants (GH_TOKEN). Sans lui,
# aucune session ne livre (#762). curl et gpg ne servent qu'à poser le dépôt apt.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates openssh-client tini curl gpg \
 && install -d -m 0755 /etc/apt/keyrings \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
      -o /etc/apt/keyrings/githubcli.gpg \
 && echo "deb [signed-by=/etc/apt/keyrings/githubcli.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends gh \
 && apt-get purge -y --auto-remove curl gpg \
 && rm -rf /var/lib/apt/lists/*

# L'utilisateur `node` (uid 1000) de l'image de base fait l'affaire : les agents
# ont besoin d'un vrai compte avec un HOME inscriptible pour leurs credentials.
USER node
RUN mkdir -p /home/node/.local/share/solera /home/node/.config/solera \
             /home/node/.claude /home/node/.codex /home/node/.local/share/opencode /home/node/.grok \
             /home/node/workspace

ENV NODE_ENV=production \
    SOLERA_HOST=0.0.0.0 \
    SOLERA_WEB_ROOT=/app/web \
    SOLERA_UPDATE_CHANNEL=docker

WORKDIR /app
COPY --from=build --chown=node:node /out /app

EXPOSE 7517
ENTRYPOINT ["tini", "--"]
CMD ["node", "--max-old-space-size=512", "/app/server/main.js"]

# ---- workstation : le mode hôte comme poste de dev ----
# `--target workstation`, publiée sous le tag `<version>-workstation`. Dans un
# cluster, les agents du mode hôte tournent dans ce conteneur, sans root : ils y
# trouvent de quoi compiler (node-gyp, extensions natives), pnpm, gh (de l'étape
# runtime), et mise pour
# installer eux-mêmes la pile d'un projet dans leur HOME. Une pile par projet reste
# l'affaire des dev containers (ADR 0002) : rien de propre à un langage ici.
FROM runtime AS workstation
USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      build-essential python3 curl gnupg unzip xz-utils procps less jq \
 && curl -fsSL https://mise.jdx.dev/gpg-key.pub | gpg --dearmor -o /etc/apt/keyrings/mise.gpg \
 && echo "deb [signed-by=/etc/apt/keyrings/mise.gpg] https://mise.jdx.dev/deb stable main" \
      > /etc/apt/sources.list.d/mise.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends mise \
 && rm -rf /var/lib/apt/lists/* \
# pnpm et yarn par corepack, à la version que fixe le `packageManager` du dépôt.
 && corepack enable \
# Les shells de connexion (`sh -lc` de Solera, `bash -lc` de Codex) passent par
# /etc/profile, qui réécrit le PATH sans les shims de mise : on les y remet.
 && echo 'export PATH="$HOME/.local/share/mise/shims:$HOME/.local/bin:$PATH"' \
      > /etc/profile.d/workstation.sh
USER node

# Tout ce que les agents installent va sous le HOME, que le chart rend persistant :
# les outils de mise (shims, Python compris) et `npm install -g` (préfixe ~/.local).
# La version de pnpm téléchargée par corepack reste dans ~/.cache.
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    NPM_CONFIG_PREFIX=/home/node/.local \
    PATH=/home/node/.local/share/mise/shims:/home/node/.local/bin:$PATH

# ---- image par défaut ----
# `docker build .` sans `--target` construit la dernière étape : l'image sobre.
FROM runtime
