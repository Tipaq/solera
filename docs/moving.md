# Move an instance to another machine

Solera and the agent CLIs remember absolute paths: a project's folder, a worktree, an
attachment, and the working directory from which Claude names the folder of its
transcripts. Copy everything to the new machine as-is, then **repoint** the old prefixes
to the new ones. Sessions, cards, memory and accounts come along, and a session from the
old machine resumes on the new one.

If the user account on the new machine has the same name and home, the paths are already
right and repointing finds nothing to change.

Two cases follow: [another machine](#to-another-machine) installed with `install.sh`
(Linux, WSL, macOS), and [a Kubernetes pod](#into-a-kubernetes-pod) deployed with the
Helm chart. Both end with the same repointing, and the old instance stays as it was: it
can [take over again](#moving-back) if the new one fails.

**Only one instance may run at a time.** Two instances sharing the same repositories,
schedules and agent accounts would commit, push and answer in each other's place. That is
why the old service is disabled, not just stopped: it would otherwise come back with the
next reboot.

Paths are POSIX paths on the new side. The old side may be a Windows path
(`--map 'C:\Users\me\AppData\Local\Solera=/home/me/.local/share/solera-desktop'`,
`--map C:=/mnt/c`): drive letter and names match regardless of case, and the rest of the
path gets forward slashes. The Windows desktop app does this itself when it moves its
data into WSL2, with `--solera-only`, which leaves the CLIs of your home and the git
repositories alone.

## To another machine

### 1. Prepare the new machine

Install Solera with `install.sh` under the account that will run it, then stop the
service so the copy does not race against it, and remove the database it created:

```bash
systemctl --user stop solera        # macOS : launchctl bootout gui/$(id -u)/io.github.tipaq.solera
# Un WAL laissé là serait rejoué sur la base copiée, et la corromprait.
rm -f ~/.local/share/solera/solera.db ~/.local/share/solera/solera.db-wal ~/.local/share/solera/solera.db-shm
```

### 2. Stop the old instance

```bash
# Sur l'ancienne machine : plus aucun agent ne doit écrire pendant la copie, ni après.
systemctl --user disable --now solera
# macOS : launchctl bootout gui/$(id -u)/io.github.tipaq.solera
#         launchctl disable gui/$(id -u)/io.github.tipaq.solera
```

With the desktop app, quit it and turn off its launch at login.

### 3. Copy

From the old machine, over SSH. `NEW` is `user@host` on the new machine. Build output
(`target/`, `node_modules/`) is excluded: it is rebuilt on demand and can weigh far more
than the sources.

```bash
NEW=user@server
EXCLUDES=(--exclude node_modules/ --exclude target/)

# Les données de Solera, sans l'application ni Node, que install.sh a déjà posés.
rsync -aH "${EXCLUDES[@]}" \
  --exclude /app/ --exclude /node/ --exclude /build/ --exclude /backups/ --exclude '/solera.db.avant-*' \
  ~/.local/share/solera/ "$NEW":.local/share/solera/
rsync -aH ~/.config/solera/ "$NEW":.config/solera/

# Les projets, travail non commité compris.
rsync -aH "${EXCLUDES[@]}" ~/projects/ "$NEW":projects/

# L'historique et la connexion des CLI.
rsync -aH ~/.claude ~/.claude.json ~/.codex ~/.grok "$NEW":
rsync -aH ~/.local/share/opencode/ "$NEW":.local/share/opencode/

# Git : identité et accès aux forges.
rsync -aH ~/.gitconfig ~/.config/gh "$NEW":
```

Copy any other folder a project or a setting points to (a vault, a project kept outside
`~/projects`). Repointing checks every project path at the end and names the missing ones.

### 4. Repoint

On the new machine, with the service still stopped. Give one `--map OLD=NEW` per prefix
that changed, then run the same command without `--dry-run`:

```bash
NODE=~/.local/share/solera/node/current/bin/node
REPOINT=~/.local/share/solera/app/current/server/cli/repoint.js

$NODE $REPOINT --map /home/olduser=/home/newuser --dry-run
$NODE $REPOINT --map /home/olduser=/home/newuser
```

See [what repointing does](#what-repointing-does).

### 5. Start

```bash
systemctl --user start solera
```

Sign in again: the session cookie is tied to the data folder. Each CLI keeps the login
copied with its folder; Settings shows whether each one is connected. If `~/.gitconfig`
names a credential helper by its path (`!/home/olduser/.local/bin/gh auth
git-credential`), run `gh auth setup-git` so that it points to this machine's `gh`.

## Into a Kubernetes pod

The chart mounts three volumes under the `node` user's home:

| volume | mount | holds |
| --- | --- | --- |
| `home` | `/home/node` | `.claude`, `.claude.json`, `.codex`, `.grok`, `.local/share/opencode`, `.gitconfig`, `.config/gh` |
| `data` | `/home/node/.local/share/solera` | Solera's data folder |
| `workspace` | `/home/node/workspace` | the repositories, `~/projects` on the old machine |

So the move takes two prefixes. Their order on the command line does not matter:
repointing always applies the longest match.

```
--map /home/olduser/projects=/home/node/workspace --map /home/olduser=/home/node
```

The examples use the release `solera` in the namespace `solera`, as in the
[chart's README](../deploy/helm/solera/README.md). The image must ship
`server/cli/repoint.js` and `server/cli/import-instance.js` (`kubectl -n solera exec deploy/solera -- ls /app/server/cli`).
The copy is laid over what the volumes already hold: Solera's database is replaced, and
[step 7](#7-keep-what-the-instance-already-held) imports back what the instance held.

### 1. Stop the old instance

As [above](#2-stop-the-old-instance):

```bash
systemctl --user disable --now solera
```

### 2. Stop the pod

Scale the Deployment to zero. If Flux manages the release, suspend it first, or it puts
the replica back at its next reconciliation:

```bash
flux -n solera suspend helmrelease solera
kubectl -n solera scale deploy/solera --replicas=0
kubectl -n solera wait --for=delete pod -l app.kubernetes.io/name=solera --timeout=120s
```

Without the `flux` CLI, `kubectl -n solera patch helmrelease solera --type=merge -p
'{"spec":{"suspend":true}}'` does the same (`false` to resume).

Wait until no Solera pod is left. A `ReadWriteOnce` volume can still be mounted by two
pods on the same node: nothing but this step keeps the server away from the copy.

### 3. Start a utility pod on the volumes

Same image, same user, same mounts as the Deployment, and a command that does nothing.
Repointing a large database takes a few hundred megabytes of memory. The volumes must be
those of an instance that has started at least once: the chart's init container is what
gives `node` the folders of the `home` volume (`.local/share`, `.config`).

```bash
IMAGE=$(kubectl -n solera get deploy/solera -o jsonpath='{.spec.template.spec.containers[0].image}')
kubectl -n solera apply -f - <<EOF
apiVersion: v1
kind: Pod
metadata:
  name: solera-move
spec:
  securityContext: { runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000 }
  containers:
    - name: move
      image: $IMAGE
      command: ["sleep", "infinity"]
      env:
        - { name: SOLERA_DATA_DIR, value: /home/node/.local/share/solera }
      resources: { limits: { memory: 2Gi } }
      volumeMounts:
        - { name: home, mountPath: /home/node }
        - { name: data, mountPath: /home/node/.local/share/solera }
        - { name: workspace, mountPath: /home/node/workspace }
  volumes:
    - { name: home, persistentVolumeClaim: { claimName: solera-home } }
    - { name: data, persistentVolumeClaim: { claimName: solera-data } }
    - { name: workspace, persistentVolumeClaim: { claimName: solera-workspace } }
EOF
kubectl -n solera wait --for=condition=Ready pod/solera-move --timeout=300s
```

### 4. Set the old contents aside

Copy the `home` and `data` volumes as they were to `~/avant-demenagement`, and remove the
database files so that no stale WAL is replayed on the copied database. The copy is both
the way back and what [step 7](#7-keep-what-the-instance-already-held) imports. It lands
in the `home` volume: check with `du` that the disk under the volumes has room for it.

```bash
kubectl -n solera exec solera-move -- sh -ec '
  cd /home/node
  du -sh . .local/share/solera
  mkdir avant-demenagement
  tar -cf - --exclude=./workspace --exclude=./avant-demenagement . | tar -C avant-demenagement -xf -
  rm -f .local/share/solera/solera.db .local/share/solera/solera.db-wal .local/share/solera/solera.db-shm
'
```

### 5. Copy

Stream tar archives from the old machine into the pod. `kubectl exec -i` carries binary
data unchanged; if `kubectl` only works on another host, put `ssh that-host` in front of
it, the pipe goes through. The exclusions are the same as above: build output is
rebuilt on demand.

```bash
POD="kubectl -n solera exec -i solera-move --"

# Ce que contient un dossier, sans le dossier lui-même : la racine d'un volume
# n'appartient pas à node, et tar sortirait en erreur faute de pouvoir lui rendre ses
# droits. Les arguments suivants filtrent le premier niveau (find). Les --exclude de
# tar sont positionnels : avant -T, sinon ils ne s'appliquent à rien.
pack() {
  local dir=$1; shift
  (cd "$dir" && find . -mindepth 1 -maxdepth 1 "$@" -print0 \
    | tar --exclude=node_modules --exclude=target --null -T - -cf -)
}

# Les données de Solera, sans l'application, Node ni les sauvegardes de la base.
pack ~/.local/share/solera ! -name app ! -name node ! -name build ! -name backups ! -name 'solera.db.avant-*' \
  | $POD tar -C /home/node/.local/share/solera -xf -

# Les projets vont dans le volume workspace.
pack ~/projects | $POD tar -C /home/node/workspace -xf -

# L'historique et la connexion des CLI, l'identité git.
# Les dossiers déjà là gardent leurs droits : certains appartiennent à root.
tar -C ~ -cf - .claude .claude.json .codex .grok .local/share/opencode .gitconfig .config/gh \
  | $POD tar -C /home/node --no-overwrite-dir -xf -
```

`~/.config/solera` stays behind: in the cluster, the configuration comes from the chart's
`config` value.

### 6. Repoint

```bash
MAPS=(--map /home/olduser/projects=/home/node/workspace --map /home/olduser=/home/node)
kubectl -n solera exec solera-move -- node /app/server/cli/repoint.js "${MAPS[@]}" --dry-run
kubectl -n solera exec solera-move -- node /app/server/cli/repoint.js "${MAPS[@]}"
```

A credential helper named by its path in `~/.gitconfig` points nowhere in the pod. The
`workstation` image has `gh`, which sets it right; the plain image does not, so for this
step give the move pod `$IMAGE-workstation`:

```bash
kubectl -n solera exec solera-move -- gh auth setup-git
```

### 7. Keep what the instance already held

The copy replaced the instance's database with the old machine's. To keep the
conversations, projects and cards it held as well, import them back from step 4's copy:

```bash
FROM=(--from-home /home/node/avant-demenagement)
kubectl -n solera exec solera-move -- node /app/server/cli/import-instance.js "${FROM[@]}" --dry-run
kubectl -n solera exec solera-move -- node /app/server/cli/import-instance.js "${FROM[@]}"
```

See [what importing does](#what-importing-does). Skip this step when the instance held
nothing worth keeping.

### 8. Start

Resuming the HelmRelease does not bring the replica back by itself: unless drift
detection is on, Flux upgrades only when the values change. Scale it, then resume.

```bash
kubectl -n solera delete pod solera-move
kubectl -n solera scale deploy/solera --replicas=1
flux -n solera resume helmrelease solera
```

Sign in again, then check one resumed session, a card, the memory and a `git push` from
a project.

## What importing does

`import-instance` pours another instance into this one, nothing lost on either side. It
backs up the database first, brings both schemas to the installed version, then copies
every row of the other instance, except what belongs to the instance itself: sign-in
sessions, settings, secrets and accounts (encrypted with each instance's own key), the
skill library. Three things are matched rather than copied:

- the user, by name: the import stops if the other instance's user does not exist here;
- a project, by folder: two instances that follow the same repository at the same place
  share the project, and this instance's settings for it win;
- a conversation's Claude account, by email; without a match, the conversation uses the
  CLI's own sign-in.

A row whose key already exists here stays as it is, so running the import twice adds
nothing. A card whose number is taken in a shared project takes the next free one (the
command lists them); any other clash stops the import before anything is written.
Configurations that name a Claude account (conversations, scheduled tasks, milestones)
follow the account match.

Conversation folders, attachments, artifacts, memory and Claude transcripts are copied
next to this instance's, never over them. When both sides have a memory index
(`MEMORY.md`), the other instance's lines are appended to this one's, so the agent sees
both. In the Kubernetes move, step 5 already laid the old machine's `.claude` over the
instance's: the instance's own transcripts are still there, and the import counts them
as present. Worktrees are not imported: recreate them from their branch.

The other instance must already use this instance's paths. One that comes from another
machine is repointed first.

## What repointing does

- backs up the database next to it (`solera.db.avant-repointage-<date>`), then brings
  its schema up to the installed version;
- rewrites the prefix in every text column of Solera's database, history included, and
  in the files where a session's resumption depends on it: Claude's transcripts, their
  folder names (for every Claude account), `~/.claude.json` and `settings.json`, the text
  files and databases under `~/.codex` and `~/.grok`, opencode's database. Other
  history files (`~/.claude/history.jsonl`, say) keep the old paths;
- rewrites each repository's `.git/config` and worktree links, then runs
  `git worktree repair`;
- checks the result: no old prefix left, every project present, git working in each
  repository and worktree, no Claude transcript folder under its old name.

It refuses to run while Solera answers on its port (`--force` overrides). It exits with
status 1 when something blocks. `--check` reruns only the check. A worktree or an
attachment reported missing often disappeared before the move; read the list before
acting on it.

The rewrite is literal: a card or a note that quotes the old path is rewritten too.

## Moving back

The old instance was only stopped, its data untouched. If the new one fails before
anyone worked on it, stop the new one and start the old one again.

```bash
# Sur le cluster : le serveur s'arrête.
flux -n solera suspend helmrelease solera
kubectl -n solera scale deploy/solera --replicas=0
# Sur l'ancienne machine : le service revient.
systemctl --user enable --now solera
```

Once work happened on the new instance, moving back is a move in the other direction.
From a pod, with the server stopped and the utility pod of step 3 running, the archives
come out the way they went in, and the maps are reversed:

```bash
POD="kubectl -n solera exec solera-move --"
EXCLUDES=(--exclude=node_modules --exclude=target)
systemctl --user stop solera
rm -f ~/.local/share/solera/solera.db ~/.local/share/solera/solera.db-wal ~/.local/share/solera/solera.db-shm

$POD tar -C /home/node/.local/share/solera -cf - "${EXCLUDES[@]}" --exclude='./solera.db.avant-*' . \
  | tar -C ~/.local/share/solera -xf -
$POD tar -C /home/node/workspace -cf - "${EXCLUDES[@]}" . | tar -C ~/projects -xf -
$POD tar -C /home/node -cf - .claude .claude.json .codex .grok .local/share/opencode .config/gh \
  | tar -C ~ -xf -

~/.local/share/solera/node/current/bin/node ~/.local/share/solera/app/current/server/cli/repoint.js \
  --map /home/node/workspace=/home/olduser/projects --map /home/node=/home/olduser
systemctl --user enable --now solera
```

`.gitconfig` stays behind: the old machine's own still names its own `gh`. Copying only
part of the work back (one repository, say) is safe for that repository and nothing
else: the database and the CLIs' stores travel together or not at all.
