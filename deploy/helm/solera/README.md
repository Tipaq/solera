# Solera Helm chart

Deploys Solera on Kubernetes from the `ghcr.io/tipaq/solera` image. It is
the same deployment as `deploy/docker-compose.example.yml`: same volumes, same
constraints.

## Install

```bash
helm install solera ./deploy/helm/solera \
  --namespace solera --create-namespace \
  --set storage.data.storageClass=<a-block-storage-class> \
  --set storage.home.storageClass=<a-block-storage-class> \
  --set ingress.enabled=true \
  --set ingress.host=solera.example.com
```

Then create the first account, which is admin. The command reads stdin, hence
the `-it`:

```bash
kubectl -n solera exec -it deploy/solera -- node /app/server/cli/user-create.js
```

## What it deploys

| Object | Role |
|---|---|
| `Deployment` | one replica, `Recreate` strategy |
| `Service` | ClusterIP on 7517 |
| `PersistentVolumeClaim` ×1–3 | `data` (required), `home`, `workspace` |
| `ConfigMap` | `config.toml`, only when `config` is set |
| `Ingress` | optional |
| `ServiceAccount` | Solera's identity with the API (`serviceAccount.create`) |
| guardrails of `environments.namespace` | with `environments.enabled`, see [Dev containers as pods](#dev-containers-as-pods) |

## Things to know

**One replica, never two.** The state lives in a SQLite database in WAL mode on a
`ReadWriteOnce` volume. Two pods writing to it means corruption. That is why
`replicas` is not exposed in the values, and why the strategy is `Recreate`: a
rolling update would start the new pod before stopping the old one, and it would
wait forever on a volume the old pod still holds. A short downtime is the trade.

**A rollout keeps only the sessions that run in a project pod.** Their agents live
in the pod's runner host, which waits for the new Solera and reattaches its
conversations (ADR 0006). A confined session runs in a pod of its own, which the
new server deletes at startup; without `environments.enabled`, sessions run in
Solera's own container and die with it. These conversations come back as
*interrupted*, the turn in progress lost. Roll out when none of them is working.

**No NFS for the `data` volume.** SQLite relies on file locks that NFS does not
implement reliably. And leaving `storageClass` empty is not a neutral choice:
when several StorageClasses are marked as default, Kubernetes reports nothing and
silently picks the most recently created one. Name a block storage class
explicitly.

**The agent CLIs are not in the image.** They weigh several hundred MB each (OpenCode alone, 353 MB). Solera
installs the ones you use from the UI, into the `data` volume, so they survive
pod replacement. You then authenticate them from inside the pod
(`kubectl exec -it ... -- bash`).

**The whole HOME is a volume.** The `home` volume is mounted on `/home/node`. It
keeps the CLI logins (`~/.claude.json`, `~/.claude`, `~/.codex`,
`~/.local/share/opencode`, `~/.grok`), git's identity (`~/.gitconfig`), the `gh`
login, `~/.ssh/known_hosts`, and whatever the agents install without root. An init
container copies what the image prepares in the HOME into the volume, without
overwriting anything already there.

**No session runs in Solera's container**: its pod holds the database and
`secret.key`. With `environments.enabled`, every session runs in its project's pod or
in a pod of its own (see [Dev containers as pods](#dev-containers-as-pods)), so the
server runs the plain image, which only has Node, npm and git. Without it, sessions
run in Solera's container: keep that for a trial, not for production.

**The pod needs egress** to the npm registry (installing the CLIs), the GitHub
API (update check), the agent APIs and the browsers' Web Push endpoints. A strict
NetworkPolicy will break CLI installation.

**Solera does not do TLS.** Terminate it at the ingress. Solera trusts the
`X-Forwarded-*` headers only from known proxies, set by the `trustedProxies`
value (the `SOLERA_TRUSTED_PROXIES` variable). The chart's default,
`loopback,10.42.0.0/16`, trusts k3s's pod CIDR, where the ingress controller's
pods live, so the client's real address reaches the login rate limit. Set your
cluster's pod CIDR if it differs, or a hop count (`"1"`):

```yaml
trustedProxies: "loopback,10.244.0.0/16"
```

Every pod shares that CIDR: one reaching the Service directly could write its own
`X-Forwarded-For` and dodge the login limit. Solera therefore listens on a second
port for the agents (`service.agentPort`, 7518, the `SOLERA_AGENT_PORT` variable):
it serves the MCP server only and drops the proxy headers. The project and session
pods reach Solera there, never on the UI port. Their runner hosts connect on a third
port (`service.runnerPort`, 7519, `SOLERA_RUNNER_PORT`), which serves only that
WebSocket and requires the host's token: a `sealed` pod, closed off from the agents
port, still reaches it (#416). `networkPolicy.enabled` admits on
the UI port only the ingress (`networkPolicy.ingressFrom`, k3s's Traefik by
default) and, with `environments.enabled`, on the agents and runner ports only the pods of
`environments.namespace`. It leaves egress alone. Your CNI must enforce
NetworkPolicies (k3s's does):

```yaml
networkPolicy:
  enabled: true
  ingressFrom:
    - namespaceSelector:
        matchLabels:
          kubernetes.io/metadata.name: tailscale
```

Do not route the ingress to the agents port: it does not serve the UI.

If the ingress controller runs with `hostNetwork` behind an external load
balancer, check that the balancer's address is trusted too, or the login limit
counts every client as one.

**Back up `<data>/secret.key` along with the database.** That AES-256-GCM key
encrypts stored secrets and git credentials; losing it makes them unreadable even
with an intact database. The PVCs the chart creates carry
`helm.sh/resource-policy: keep`, so they survive `helm uninstall`.

## Main values

| Key | Default | Notes |
|---|---|---|
| `image.tag` | `""` (= `appVersion`) | prefer a pinned tag over `latest` |
| `storage.data.storageClass` | `""` | **set this**, block storage |
| `storage.data.size` | `20Gi` | the database grows with history |
| `storage.home.enabled` | `true` | the whole HOME |
| `storage.home.size` | `2Gi` | 10Gi or more if agents install runtimes with mise |
| `storage.workspace.enabled` | `true` | your git repositories |
| `storage.backups.enabled` | `false` | scheduled backups on their own volume; off: in the data volume |
| `automountServiceAccountToken` | `false` | forced on by `environments.enabled` |
| `serviceAccount.create` | `true` | the chart creates the account, named after the release unless `serviceAccount.name` |
| `serviceAccount.name` | `""` | the account Solera calls the Kubernetes API with |
| `environments.enabled` | `false` | dev containers as pods in `environments.namespace`, with its guardrails |
| `environments.createNamespace` | `true` | `false`: the namespace exists, labelled `restricted` |
| `environments.quota` | 8Gi requests, 24Gi limits, 30 pods | the namespace's `ResourceQuota` |
| `environments.memoryLimit` | `4Gi` | memory of a project's pod, all its containers; a project's settings change it |
| `environments.memoryMax` | `8Gi` | the most a project can set, the namespace's per-container LimitRange max |
| `environments.sealedProxyPorts` | `7600`–`7699` | the ports of Solera's pod where the proxies of `sealed` sessions listen, one per session (#412) |
| `environments.previewTag` | `""` | Tailscale tag of the dev server previews; empty: no preview |
| `environments.defaultImage` | `""` (= `<image.tag>-workstation`) | the pod image of a project without `devcontainer.json`, and of sessions outside a project |
| `config` | `""` | contents of `config.toml` |
| `resources.limits.memory` | `3Gi` | ~110 MB daemon + 400–500 MB per session |
| `ingress.className` | `""` | the cluster's default IngressClass |
| `networkPolicy.enabled` | `false` | Solera's port reserved to the ingress and the environment pods |

Behind an ingress, set `publicUrl` in `config`: without it, absolute links are
derived from the `Host` header.

Every other value is commented in `values.yaml`.

## Dev containers as pods

Docker is not in the cluster: with `environments.enabled`, a project's dev container
runs as a pod of its own in `environments.namespace`, on the image its
`devcontainer.json` names (ADR 0002). Agents, terminals and dev servers run there
through the `exec` API. A project without `devcontainer.json` runs on
`environments.defaultImage`, the `workstation` variant of Solera's image by default:
`build-essential`, `python3`, `pnpm` and `yarn` through corepack, `gh`, and
[mise](https://mise.jdx.dev) to install a language runtime into the HOME.

The chart puts guardrails around that namespace, which Kubernetes enforces even if
Solera is compromised:

| Object | Role |
|---|---|
| `Namespace` | Pod Security `restricted` (enforce, warn, audit): no privileged pod, host folder, root or capability. Kept on `helm uninstall`. `environments.createNamespace=false` if it exists |
| `ResourceQuota`, `LimitRange` | `environments.quota`; container defaults, `environments.memoryMax` per container |
| `NetworkPolicy` | in: Solera, and the preview proxies with `previewTag`. Out: DNS, Solera's agents port, the internet outside private ranges (`environments.networkPolicy.egressExcept`). A sealed pod (`solera.dev/network: sealed`, #412) has its own: out, only `environments.sealedProxyPorts` of Solera's pod |
| `Role`, `RoleBinding` | `pods` (get, list, watch, create, delete, patch), `networkpolicies` (get, list, create, delete: one per sealed pod), `pods/log` (get), `events` (list), `secrets` (get, create, patch, delete, deletecollection: one per pod, the boot of its runner host; deletecollection removes by label, at startup, those a stopped server left without their confined pod), `services` with `previewTag`; no `pods/exec` (everything in a pod runs through its runner host), no PVC |
| `ClusterRole`, `ClusterRoleBinding` | `get` on that one namespace: Solera reads its Pod Security label |
| `ValidatingAdmissionPolicy` ×1–2 | Solera's pods mount `solera-data` by `subPath` under the folders it uses only, without a service account token; its preview Services are a `ClusterIP` or a Tailscale `LoadBalancer`, without `externalIPs`. Needs Kubernetes 1.30 |

Solera reads the namespace before every pod it creates, and refuses to start one if
`pod-security.kubernetes.io/enforce` is not `restricted`: the session fails with that
reason. It still needs, outside the chart:

- two PVCs named `solera-workspace` and `solera-data` in the namespace, bound to the
  same storage as Solera's `workspace` and `data` volumes: a pod mounts the project and
  its worktrees at the same paths as in Solera, by `subPath` only. How depends on the
  storage; `Tipaq/server-infra` (`kubernetes/apps/solera/envs/volumes.yaml`) binds two
  static `hostPath` PVs to the folders of `local-path` volumes;
- a CNI that enforces NetworkPolicies, or the network rules are inert.

Pods run as uid 1000, the owner of Solera's files.
A `devcontainer.json` that builds an image (`build`, `features`) is refused until it is
prebuilt in CI and named in `customizations.solera.image`: see
[Prebuild a dev container in CI](../../../docs/devcontainer-prebuild.md).

A docker-compose dev container runs in one pod: the image of its `service`, and the
other services (`runServices`, else all without a profile) as containers next to it,
each reachable by its service name on the loopback. Solera reads the compose files
itself, with the `.env` beside the first one. A service that builds its image is
refused. Services run as uid 1000 like the rest of the pod. Their named volumes live
in the data volume, under `service-data/<project>/<volume>`, and survive the pod like
Docker volumes (the chart's admission allows that prefix). Services resets them (« Reset data »), and they go with the project. Anonymous
volumes are `emptyDir`, kept as long as the pod; a folder of the project can be
bind-mounted, one outside it starts empty. Each service reserves 128Mi and is capped by its `mem_limit`,
1Gi by default: count them in the namespace quota. They share the pod's network, so
two of them on the same port clash: the start log says so. Every container of the pod
restarts when it exits, so a one-shot service (`restart: "no"`) runs again and again;
Services does not count it as failing while it exits cleanly. A change to the compose
files, like one to the image, is picked up when the pod is restarted from Services.

A confined session gets a pod of its own, deleted when it ends (and on the next start
of Solera if Solera stopped first): on the project's dev container image, or on
Solera's own image when it is confined on the host, where bwrap has no unprivileged
user namespaces. Only its worktree is mounted, with git's control files read-only;
its home and tmp are the container's, private. Codex, Grok and OpenCode do not run in
pods yet.

With `environments.previewTag` (e.g. `tag:solera-dev`), Solera publishes the ports of
each pod on the tailnet: a `LoadBalancer` Service of class `tailscale` per pod, machine
`<project>-dev`, raw TCP so that HMR WebSockets pass. Ports from `forwardPorts` and
ports a dev server opens on all addresses are added as they appear and removed as they
close. It needs the Tailscale operator, `services` (get, create, patch, delete) for
the account, ingress to the pods from the operator's namespace, and the tag in the
`tagOwners` of the tailnet ACL, owned by the operator's tag (`"tag:solera-dev":
["tag:k8s-operator"]`), with an ACL rule that opens it to the devices that preview
(their ports, or `*`). A device outside that rule is refused.

## Backups

Solera backs up its database, the agents' memory and its keys every night at 3:30,
keeping the last 7 (`[backup]` in `config`). Without `storage.backups`, they land in the
data volume: enough to undo a mistake, not to survive the loss of the disk. Put
`storage.backups.storageClass` on another disk. Restoring is described in
[Backups](../../../docs/backup.md#restore-in-a-kubernetes-pod).

## Move an existing instance in

To bring sessions, cards, memory and repositories over from another machine, see
[Move an instance to another machine](../../../docs/moving.md#into-a-kubernetes-pod).

## Upgrade

```bash
helm upgrade solera ./deploy/helm/solera --reset-then-reuse-values --set image.tag=0.22.0
```

### From chart 0.11

The chart now creates Solera's service account and, with `environments.enabled`, the
guardrails of `environments.namespace` (#418). Helm refuses to take over objects it did
not create, so if you made them by hand (or from `Tipaq/server-infra`), either:

- hand them to the release before upgrading: for each one (the namespace, its
  `ResourceQuota`, `LimitRange`, `NetworkPolicy`, `Role` and `RoleBinding`, and the
  service account, all named like the chart's),

  ```bash
  kubectl -n solera-envs label resourcequota solera-envs app.kubernetes.io/managed-by=Helm
  kubectl -n solera-envs annotate resourcequota solera-envs \
    meta.helm.sh/release-name=solera meta.helm.sh/release-namespace=solera
  ```

  then remove them from wherever they came from, without deleting them (with Flux,
  `kustomize.toolkit.fluxcd.io/prune: disabled` first: pruning the namespace would
  take its PVCs);
- or keep them out of the chart: `environments.createNamespace=false`,
  `serviceAccount.create=false` with `serviceAccount.name`, and different names for
  the rest (the chart names them `<release>-envs`).

Objects named differently from the chart's (an older `ValidatingAdmissionPolicy`, say)
do not conflict, but they now duplicate it: remove them once the upgrade is in.

### From chart 0.10

With `environments.enabled`, sessions no longer run in Solera's container (#408). On
the first start, projects and sessions on the machine toolchain move to the dev
container one, with the same isolation profile: a project without `devcontainer.json`
gets a pod on `environments.defaultImage`. Its first session after the upgrade waits
for that pod to start. `image.variant` is gone: a pinned `image.tag` ending in
`-workstation` still works, but the plain tag is enough.

### From chart 0.3

Chart 0.3 mounted four subdirectories of the `home` volume (`claude`, `codex`,
`opencode`, `grok`). Chart 0.4 mounts the volume on the whole HOME, and its init
container moves them to `.claude`, `.codex`, `.local/share/opencode` and `.grok` on
the first start, then copies `~/.claude/.claude.json` to `~/.claude.json`. Nothing
else to do, but:

- if you worked around the HOME with `CLAUDE_CONFIG_DIR=/home/node/.claude`, you
  can drop it: the CLI finds `~/.claude.json` again;
- if you pointed `GIT_CONFIG_GLOBAL` at a file in the data volume, drop the
  variable and, right after the upgrade, set `user.name` and `user.email` again
  with `git config --global` in the pod: until then, agents' commits fail;
- the `workspace` volume is now enabled by default: set
  `storage.workspace.enabled=false` explicitly if you do not want it;
- rolling back to chart 0.3 needs the four directories moved back first;
- with `helm upgrade --reuse-values`, the new defaults of chart 0.4
  (`image.variant`, `automountServiceAccountToken`, `storage.workspace.enabled`)
  are not picked up: use `--reset-then-reuse-values`.

Schema migrations run at server startup, before the port opens, so no init Job is
needed. On a large database they take a while, which the `startupProbe` tolerates
(up to 5 minutes by default).

## Probes

All three probes target `/api/health`, not `/health`: any unknown route falls
back to the SPA, which answers `200` with HTML, so a probe on `/health` would
stay green with a broken server. `/api/health` returns JSON and needs no
authentication.
