# Backups

Solera backs itself up every night: the database, the agents' memory, the skills written
in Solera, and the two keys nothing can regenerate. The server does it itself, on every
platform, while it runs. Why this way and not Litestream: [ADR 0005](adr/0005-sauvegardes-vacuum-into.md).

The built-in update takes one more, in the same folder and counted in the same `keep`,
just before switching to a version that brings database migrations: if that version
does not come up, its watchdog restores it before going back to the previous one.

## What a backup holds

One dated folder per backup, `2026-12-14T03-30-00Z`:

| entry | what |
| --- | --- |
| `solera.db.gz` | the database, a consistent copy taken by `VACUUM INTO`, checked by `quick_check`, then gzipped |
| `memory/` | the agents' memory, one folder per project |
| `skill-library/` | the skills written in Solera |
| `secrets/secret.key` | the key of the secrets encrypted in the database: without it, they are lost |
| `secrets/vapid.json` | the push keys: without them, every device has to subscribe again |
| `manifest.json` | when, by which Solera version, the database's uncompressed size, the contents |

A folder only gets its final name once complete: it is written as `<name>.partial`, and
the next run removes a leftover `.partial`. A run holds the `.lock` file of the backups
folder from start to end: a second run started meanwhile (`backup.js` during the nightly
one) stops with `Une sauvegarde est déjà en cours` instead of removing the first one's
`.partial`. A lock left by a killed run is taken over once its process is gone on the
same machine, or once it is more than six hours old. In Kubernetes the pod's name, hence
its hostname, changes when it is recreated: a lock left by a killed pod waits the six
hours, or remove `.lock` by hand once sure no backup runs.

Not in it, on purpose:

- **The agent CLIs' logins** (`claude-accounts/`, `codex-accounts/`, `grok-accounts/`,
  the HOME): log in again. A restored refresh token has often been rotated already.
- **The repositories.** They live in git and on their forge; uncommitted work is not
  backed up.
- Attachments, artifacts, worktrees, terminals: they are large, and either rebuilt or
  tied to the repositories.

**A backup carries `secret.key`**, the key that makes a leaked `solera.db` unreadable.
Whoever holds a backup can read the secrets stored in Solera. The folder is `0700`, the
keys `0600`; if you copy backups elsewhere, keep them as private as the server's disk.

## Settings

In `config.toml`:

```toml
[backup]
enabled = true            # false: no scheduled backup
dir = ""                  # empty: backups/ in the data folder
schedule = "30 3 * * *"   # cron, server time zone; before the 4 a.m. cleanups
keep = 7                  # older ones are removed after each successful backup
```

`SOLERA_BACKUP_DIR` overrides `dir`; the Helm chart sets it when `storage.backups` is on.

**The default folder is on the same disk as the database.** It undoes a mistake, a bad
migration or a damaged database, not the loss of the disk. Point `dir` at another disk,
or copy the folder off the machine (`rsync -a` of the whole folder, from a cron job or a
Solera scheduled task).

Space: count `keep` × the gzipped database (about a quarter of `solera.db`), plus the
memory. While a backup runs, the uncompressed copy also needs the database's size once.

A failed run is logged as an error, `tache planifiee en echec` with `job:
backup-instance`; a successful one as `sauvegarde de l instance prise`, with its folder
and size.

## Take one now

Before an upgrade, or to check that the setting works. The server can keep running:
the database is only read.

```bash
NODE=~/.local/share/solera/node/current/bin/node
CLI=~/.local/share/solera/app/current/server/cli

$NODE $CLI/backup.js              # into the configured folder, same pruning
$NODE $CLI/backup.js --list       # the complete backups, oldest first
$NODE $CLI/backup.js --dir /mnt/usb/solera --keep 30
```

In the cluster: `kubectl -n solera exec deploy/solera -- node /app/server/cli/backup.js`.
From the sources: `pnpm --filter @solera/server backup`.

## Restore

`restore-backup.js` puts a backup in place of the instance's data. It refuses to run
while Solera answers on its port: the server holds the database open and would write
over the restore. It removes nothing: what it replaces is renamed
`<name>.avant-restauration-<date>` next to it, database with its WAL included. The
database is unzipped and checked before anything is touched, so a damaged backup leaves
the instance as it was. If a later step fails, what was already put in place is removed
and what was set aside is put back: the instance is as before, and the error says so. If
even that fails, the error lists each `.avant-restauration-<date>` path and where it goes
back.

Run it with the same environment as the server (`SOLERA_DATA_DIR`, `SOLERA_CONFIG`), so
that it finds the same folders.

### On Linux, WSL or macOS (`install.sh`)

```bash
NODE=~/.local/share/solera/node/current/bin/node
CLI=~/.local/share/solera/app/current/server/cli

systemctl --user stop solera            # macOS : launchctl bootout gui/$(id -u)/io.github.tipaq.solera
$NODE $CLI/backup.js --list
$NODE $CLI/restore-backup.js ~/.local/share/solera/backups/2026-12-14T03-30-00Z
# ou la plus récente : $NODE $CLI/restore-backup.js --latest
systemctl --user start solera
curl -s http://127.0.0.1:7517/api/health
```

Migrations run at startup: a backup taken by an older version is brought up to date.
A backup taken by a **newer** version than the one installed is not: install that
version first (`manifest.json` names it).

### With the desktop app

Quit the app (and its tray icon), then run the same commands with the app's Node and
data folder; `SOLERA_DATA_DIR` must point at the app's data folder.

### In a Kubernetes pod

The server is the pod: stop it, then restore from a utility pod on the same volumes, as
when [moving an instance in](moving.md#into-a-kubernetes-pod).

```bash
flux -n solera suspend helmrelease solera     # sans Flux : rien
kubectl -n solera scale deploy/solera --replicas=0
kubectl -n solera wait --for=delete pod -l app.kubernetes.io/name=solera --timeout=120s
```

Start the utility pod of [moving, step 3](moving.md#3-start-a-utility-pod-on-the-volumes),
adding the `backups` volume if `storage.backups` is on:

```yaml
      env:
        - { name: SOLERA_DATA_DIR, value: /home/node/.local/share/solera }
        - { name: SOLERA_BACKUP_DIR, value: /home/node/backups }
      volumeMounts:
        # … home, data, workspace as in moving.md
        - { name: backups, mountPath: /home/node/backups }
  volumes:
    # …
    - { name: backups, persistentVolumeClaim: { claimName: solera-backups } }
```

The claim is named `<fullname>-backups`, `solera-backups` for a release named `solera`,
or `storage.backups.existingClaim` when set: `kubectl -n solera get pvc` lists them.

Then restore, remove the utility pod, and bring the server back:

```bash
kubectl -n solera exec solera-move -- node /app/server/cli/backup.js --list
kubectl -n solera exec solera-move -- node /app/server/cli/restore-backup.js --latest
kubectl -n solera delete pod solera-move
kubectl -n solera scale deploy/solera --replicas=1
flux -n solera resume helmrelease solera
```

### Undo a restore

Everything replaced is still next to the data, under the same suffix. With the server
stopped, put those back over the restored files (database, `-wal` and `-shm` together)
and start it again. Once the restored instance is confirmed, remove them.

## Tested

`apps/server/test/backup.test.ts` takes a backup of a database open for writing, with a
write still in its WAL, damages the instance, restores, and checks the database, the
memory, the skills and the key; it also checks that a damaged backup or a truncated
`manifest.json` leaves the instance untouched, that a restore failing halfway puts
everything back, that two runs don't overlap, and the pruning.
