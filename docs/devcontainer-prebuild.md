# Prebuild a dev container in CI

When Solera runs in Kubernetes, a project's dev container is a pod, and the cluster
only **pulls** images: it does not build them (ADR 0002). A `devcontainer.json` with
`build`, `dockerFile` or `features` is refused there until its image is prebuilt in CI
and named in the file. Outside the cluster nothing changes: the `devcontainer` CLI keeps
building the same file locally with Docker.

Two steps, in the project's repository.

## 1. Add the workflow

Save this as `.github/workflows/devcontainer.yml`. It builds the image of the
repository's dev container (`.devcontainer/devcontainer.json` or `.devcontainer.json`)
with [`devcontainers/ci`](https://github.com/devcontainers/ci) and pushes it to the
GitHub Container Registry as `ghcr.io/<owner>/<repo>-devcontainer:latest`, on every
push to the default branch that touches the dev container, and on demand. If its
Dockerfile lives elsewhere (`build.context: ".."`), add that path to `paths`.

```yaml
name: Dev container

on:
  push:
    paths: ['.devcontainer/**', '.devcontainer.json', '.github/workflows/devcontainer.yml']
  workflow_dispatch:

permissions:
  contents: read
  packages: write

jobs:
  prebuild:
    if: github.ref_name == github.event.repository.default_branch
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      # ghcr wants lowercase names; github.repository keeps the owner's case.
      - run: echo "IMAGE=ghcr.io/${GITHUB_REPOSITORY,,}-devcontainer" >> "$GITHUB_ENV"
      - uses: docker/login-action@v3
        with:
          registry: ghcr.io
          username: ${{ github.actor }}
          password: ${{ secrets.GITHUB_TOKEN }}
      - uses: devcontainers/ci@v0.3
        with:
          imageName: ${{ env.IMAGE }}
          cacheFrom: ${{ env.IMAGE }}
          push: always
```

To also build the image on pull requests, without pushing it, Solera's own
`.github/workflows/devcontainer.yml` drops the `if:` and uses `push: filter` with
`refFilterForPush` and `eventFilterForPush`.

Run it once from the **Actions** tab (*Run workflow*) so the image exists before the
first pod.

## 2. Name the image in the devcontainer.json

Keep `build` and `features` as they are, and add:

```jsonc
"customizations": {
  "solera": { "image": "ghcr.io/<owner>/<repo>-devcontainer" }
}
```

In lowercase, as the workflow pushes it. Solera's refusal message gives the exact name
for a repository on GitHub. The pod pulls this image; Docker ignores the field and
keeps building. Without a tag, the pod pulls `latest` again each time it starts, so a
rebuilt image arrives with the next restart from **Services**. Other images stay in the
node's cache.

A `devcontainer.json` with only an `image`, and no `build` or `features`, needs none
of this.

## Visibility

The cluster pulls without credentials. A ghcr package is **private** by default, even
in a public repository: make it public in the package settings
(*Package settings → Change visibility*). A pod whose image cannot be pulled stops with
`ImagePullBackOff`, and Solera says so.

## Why a field rather than replacing `image`

Replacing `build`/`features` with `"image": "ghcr.io/…"` also works, and the pod reads
it. But Docker would then pull the prebuilt image too, and a change to the Dockerfile
would only reach it after CI. The field keeps one file for both: Docker builds what is
written, the cluster pulls what CI made of it.
