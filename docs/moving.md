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
schedules and agent accounts would commit, push and answer in each other's place. Keep
the old one stopped once the new one has started.

## To another machine

### 1. Prepare the new machine

Install Solera with `install.sh` under the account that will run it, then stop the
service so the copy does not race against it, and remove the database it created:

```bash
systemctl --user stop solera
# Un WAL laissé là serait rejoué sur la base copiée, et la corromprait.
rm -f ~/.local/share/solera/solera.db ~/.local/share/solera/solera.db-wal ~/.local/share/solera/solera.db-shm
```

### 2. Stop the old instance

```bash
# Sur l'ancienne machine : plus aucun agent ne doit écrire pendant la copie.
systemctl --user stop solera
```

### 3. Copy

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
`server/cli/repoint.js` (`kubectl -n solera exec deploy/solera -- ls /app/server/cli`).
Whatever the instance already holds is replaced by the copy.

### 1. Stop the old instance

```bash
systemctl --user stop solera
```

### 2. Stop the pod

Scale the Deployment to zero. If Flux manages the release, suspend it first, or it puts
the replica back at its next reconciliation:

```bash
flux -n solera suspend helmrelease solera
kubectl -n solera scale deploy/solera --replicas=0
kubectl -n solera wait --for=delete pod -l app.kubernetes.io/name=solera --timeout=120s
```

Wait until no Solera pod is left. A `ReadWriteOnce` volume can still be mounted by two
pods on the same node: nothing but this step keeps the server away from the copy.

### 3. Start a utility pod on the volumes

Same image, same user, same mounts as the Deployment, and a command that does nothing.
Repointing a large database takes a few hundred megabytes of memory.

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

Keep what the volumes held, in case you need it back, and remove the database files so
that no stale WAL is replayed on the copied database:

```bash
kubectl -n solera exec solera-move -- sh -ec '
  cd /home/node
  tar -czf workspace/avant-demenagement.tgz --exclude=./workspace .
  rm -f .local/share/solera/solera.db .local/share/solera/solera.db-wal .local/share/solera/solera.db-shm
'
```

### 5. Copy

Stream tar archives from the old machine into the pod. `kubectl exec -i` carries binary
data unchanged; if `kubectl` only works on another host, put `ssh that-host` in front of
it, the pipe goes through. The exclusions are the same as above.

```bash
POD="kubectl -n solera exec -i solera-move --"
EXCLUDES=(--exclude=node_modules --exclude=target)

# Les données de Solera, sans l'application, Node ni les sauvegardes de la base.
tar -C ~/.local/share/solera -cf - "${EXCLUDES[@]}" \
  --exclude=./app --exclude=./node --exclude=./build --exclude='./solera.db.avant-*' . \
  | $POD tar -C /home/node/.local/share/solera -xf -

# Les projets vont dans le volume workspace.
tar -C ~/projects -cf - "${EXCLUDES[@]}" . | $POD tar -C /home/node/workspace -xf -

# L'historique et la connexion des CLI, l'identité git.
tar -C ~ -cf - .claude .claude.json .codex .grok .local/share/opencode .gitconfig .config/gh \
  | $POD tar -C /home/node -xf -
```

`~/.config/solera` stays behind: in the cluster, the configuration comes from the chart's
`config` value.

### 6. Repoint

```bash
MAPS=(--map /home/olduser/projects=/home/node/workspace --map /home/olduser=/home/node)
kubectl -n solera exec solera-move -- node /app/server/cli/repoint.js "${MAPS[@]}" --dry-run
kubectl -n solera exec solera-move -- node /app/server/cli/repoint.js "${MAPS[@]}"
```

A credential helper named by its path in `~/.gitconfig` points nowhere in the pod. With
the `workstation` image, its `gh` sets it right:

```bash
kubectl -n solera exec solera-move -- gh auth setup-git
```

### 7. Start

```bash
kubectl -n solera delete pod solera-move
flux -n solera resume helmrelease solera   # sans Flux : kubectl -n solera scale deploy/solera --replicas=1
```

Sign in again, then check one resumed session, a card, the memory and a `git push` from
a project.

## What repointing does

- backs up the database next to it (`solera.db.avant-repointage-<date>`);
- rewrites the prefix in every text column of Solera's database, history included, and in
  the CLIs' own stores (Claude transcripts and folder names, `~/.claude.json`, Codex and
  Grok configs and databases, opencode's database);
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

Once work happened on the new instance, moving back is a move in the other direction:
the same steps with the roles swapped, and the maps reversed
(`--map /home/node/workspace=/home/olduser/projects --map /home/node=/home/olduser`).
Copying only part of it back (one repository, say) is safe for the repository and
nothing else: the database and the CLIs' stores travel together or not at all.
