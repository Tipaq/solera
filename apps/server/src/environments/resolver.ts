import { confinementRefusal, ENGINES, satisfies, type Engine, type PlatformFacts, type Refusal, type ResolveRequest } from './engines.js'

/** Le refus d'un dev container `sealed` sous Docker Desktop, au résolveur (macOS) comme au démarrage (WSL). */
export const SEALED_DOCKER_DESKTOP =
  "A sealed dev container needs Docker Engine: under Docker Desktop, Solera's server runs outside Docker's virtual machine and cannot serve the session's proxy on its internal network."

export type Resolution = { engine: Engine } | { refusal: Refusal }

/**
 * Le moteur d'une session (D2) : le premier, dans l'ordre de préférence, qui tient son
 * profil sur sa chaîne d'outils et qui peut la lancer ici. Sinon un refus qui dit
 * pourquoi : jamais un moteur plus faible à la place.
 */
export function resolve(request: ResolveRequest, platform: PlatformFacts, engines: readonly Engine[] = ENGINES): Resolution {
  const keeping = engines.filter((engine) => engine.toolchain === request.toolchain && satisfies(engine.guarantees, request.profile))
  if (keeping.length === 0) {
    return {
      refusal: {
        code: 'profile_unavailable',
        message: `No engine of this server guarantees the ${request.profile} profile on the ${request.toolchain} toolchain yet.`,
        params: { profile: request.profile },
      },
    }
  }
  const here = keeping.filter((engine) => request.modules.has(engine.module) && engine.runsOn(platform))
  if (here.length === 0) return { refusal: platformRefusal(request, platform) }
  let first: Refusal | null = null
  for (const engine of here) {
    const refusal = engine.refuse(request, platform)
    if (refusal === null) return { engine }
    first ??= refusal
  }
  return { refusal: first! }
}

function platformRefusal(request: ResolveRequest, platform: PlatformFacts): Refusal {
  if (request.toolchain === 'machine' && platform.cluster) {
    return {
      code: 'machine_in_cluster',
      message: "In a Kubernetes cluster, a session runs in its project's pod or in its own: Solera's pod holds its database and its keys.",
    }
  }
  if (request.toolchain === 'machine' && request.profile === 'sealed' && platform.os === 'macos') {
    return {
      code: 'sealed_platform',
      message: 'A sealed session runs on Linux and WSL for now: macOS has no relay yet from its sandbox to the proxy of the session.',
    }
  }
  if (request.toolchain === 'devcontainer' && request.profile === 'sealed' && platform.os === 'macos') {
    return { code: 'sealed_docker_desktop', message: SEALED_DOCKER_DESKTOP }
  }
  if (request.toolchain === 'machine' && request.profile !== 'open') {
    return confinementRefusal({ code: 'confinement_platform' })
  }
  if (request.toolchain === 'devcontainer' && platform.os === 'windows') {
    return {
      code: 'devcontainer_windows',
      message: 'Solera does not start dev containers on native Windows: run its server in WSL2, where Docker already runs.',
    }
  }
  return {
    code: 'environment_unavailable',
    message: `The ${request.toolchain}.${request.profile} environment is not available on this server.`,
  }
}
