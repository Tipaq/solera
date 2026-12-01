# Move an instance to another machine

Solera and the agent CLIs remember absolute paths: a project's folder, a worktree, an
attachment, and the working directory from which Claude names the folder of its
transcripts. Copy everything to the new machine as-is, then **repoint** the old prefixes
to the new ones. Sessions, cards, memory and accounts come along, and a session from the
old machine resumes on the new one.

If the user account on the new machine has the same name and home, the paths are already
right and repointing finds nothing to change.

## 1. Prepare the new machine

Install Solera with `install.sh` under the account that will run it, then stop the
service so the copy does not race against it:

```bash
systemctl --user stop solera
```

## 2. Stop the old instance

```bash
# Sur l'ancienne machine : plus aucun agent ne doit écrire pendant la copie.
systemctl --user stop solera
```

## 3. Copy

From the old machine, over SSH. `NEW` is `user@host` on the new machine. Build output
(`target/`, `node_modules/`) is excluded: it is rebuilt on demand and can weigh far more
than the sources.

```bash
NEW=user@server
EXCLUDES=(--exclude node_modules/ --exclude target/)

# Les données de Solera, sans l'application ni Node, que install.sh a déjà posés.
rsync -aH --info=progress2 "${EXCLUDES[@]}" \
  --exclude /app/ --exclude /node/ --exclude /build/ --exclude '/solera.db.avant-*' \
  ~/.local/share/solera/ "$NEW":.local/share/solera/
rsync -aH ~/.config/solera/ "$NEW":.config/solera/

# Les projets, travail non commité compris.
rsync -aH --info=progress2 "${EXCLUDES[@]}" ~/projects/ "$NEW":projects/

# L'historique et la connexion des CLI.
rsync -aH ~/.claude ~/.claude.json ~/.codex ~/.grok "$NEW":
rsync -aH ~/.local/share/opencode/ "$NEW":.local/share/opencode/

# Git : identité et accès aux forges.
rsync -aH ~/.gitconfig ~/.config/gh "$NEW":
```

Copy any other folder a project or a setting points to (a vault, a project kept outside
`~/projects`). Repointing checks every project path at the end and names the missing ones.

## 4. Repoint

On the new machine, with the service still stopped. Give one `--map OLD=NEW` per prefix
that changed, then run the same command without `--dry-run`:

```bash
NODE=~/.local/share/solera/node/current/bin/node
REPOINT=~/.local/share/solera/app/current/server/cli/repoint.js

$NODE $REPOINT --map /home/olduser=/home/newuser --dry-run
$NODE $REPOINT --map /home/olduser=/home/newuser
```

The command:

- backs up the database next to it (`solera.db.avant-repointage-<date>`);
- rewrites the prefix in every text column of Solera's database, history included, and in
  the CLIs' own stores (Claude transcripts and folder names, `~/.claude.json`, Codex and
  Grok configs and databases, opencode's database);
- rewrites each repository's `.git/config` and worktree links, then runs
  `git worktree repair`;
- checks the result: no old prefix left, every project present, git working in each
  repository and worktree, no Claude transcript folder under its old name.

It exits with status 1 when something blocks. `--check` reruns only the check. A worktree
or an attachment reported missing often disappeared before the move; read the list
before acting on it.

## 5. Start

```bash
systemctl --user start solera
```

Sign in again: the session cookie is tied to the data folder. Each CLI keeps the login
copied with its folder; Settings shows whether each one is connected.
