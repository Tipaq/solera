import { basename, posix } from 'node:path'
import { DEVCONTAINER_WORKSPACE_ENVIRONMENT, type AgentKind, type ExecutionEnvironment } from '@solera/protocol'
import { releasePlaceholders } from '../confined/placeholders.js'
import type { ConfinementPlan } from '../confined/plan.js'
import { AGENTS_MOUNT } from '../devcontainer/agents.js'
import { ContainerRefusal } from '../devcontainer/refusal.js'
import type { ContainerProject } from '../project-containers.js'
import type { Process, PtyProcess } from '../process.js'
import type { MaskedCredential } from '../confined/egress/masking.js'
import { RoutedCredentials, type CredentialRoutes } from '../confined/egress/routes.js'
import { EnvironmentUnavailableError, type EnvironmentProvider, type ExecRequest, type ExecResult, type PtyRequest, type SpawnRequest } from '../provider.js'
import type { PodEnvironment } from './environment.js'
import { subPathOf, type VolumeMount } from './spec.js'

/**
 * Les premiers dossiers de `solera-data` qu'un pod peut monter : la liste blanche de
 * l'admission de `solera-envs` (server-infra, `kubernetes/apps/solera/envs/admission.yaml`,
 * #307). Un dossier hors liste serait refusé par l'API ; on le dit avant.
 */
export const DATA_SUBPATH_ROOTS = new Set([
  'worktrees',
  'agents',
  'bin',
  'gitconfig',
  'attachments',
  'skill-library',
  'memory',
  'container-agents',
  'container-homes',
  // server-infra#80 : le dossier d'un fil hors projet, et les prototypes d'un projet sur un DS.
  'threads',
  'prototypes',
  // Les volumes nommés des services compose partagés du pod d'un projet (#386).
  'service-data',
])

/** Ce que le pod confiné monte des deux volumes, et ce qu'il ne peut pas voir. */
export interface ConfinedMounts {
  workspace: VolumeMount[]
  data: VolumeMount[]
  /** Des dossiers lisibles de la portée hors des volumes montables : la session s'en passe. */
  skipped: string[]
}

/**
 * Les montages du pod d'une session confinée (#312), depuis sa portée : chaque dossier
 * au même chemin que dans Solera, comme pour le pod du projet, et git en liste blanche
 * comme sous bwrap (`gitMounts`) : le dossier commun en lecture, ce qu'un commit écrit
 * en écriture, les fichiers qui redirigent git en lecture seule par-dessus.
 *
 * Un dossier inscriptible hors des volumes refuse la session : elle ne tournerait pas
 * sans lui. Un dossier seulement lisible est laissé de côté, et dit.
 */
export function confinedMounts(
  plan: ConfinementPlan,
  volumes: { workspaceDir: string; dataDir: string },
  agentsRoot: string,
): ConfinedMounts {
  const mounts: ConfinedMounts = { workspace: [], data: [], skipped: [] }
  const seen = new Set<string>()
  const add = (path: string, readOnly: boolean, mountPath = path): boolean => {
    if (seen.has(mountPath)) return true
    const inWorkspace = subPathOf(volumes.workspaceDir, path)
    const inData = inWorkspace ? null : subPathOf(volumes.dataDir, path)
    if (inWorkspace) mounts.workspace.push({ subPath: inWorkspace, mountPath, readOnly })
    else if (inData && DATA_SUBPATH_ROOTS.has(inData.split('/')[0]!)) mounts.data.push({ subPath: inData, mountPath, readOnly })
    else return false
    seen.add(mountPath)
    return true
  }
  for (const path of plan.writable) {
    if (!add(path, false)) {
      throw new ContainerRefusal(
        'devcontainer_paths',
        `${path} is outside the folders a confined pod can mount (the projects volume, and ${[...DATA_SUBPATH_ROOTS].join(', ')} in Solera's data): this session cannot run confined in the cluster.`,
      )
    }
  }
  for (const path of plan.readable) if (!add(path, true)) mounts.skipped.push(path)
  // Plus profonds que leur dossier inscriptible : le runtime les monte après lui.
  for (const path of plan.protected) {
    if (!add(path, true)) throw new ContainerRefusal('devcontainer_paths', `${path} cannot be mounted read-only in a confined pod.`)
  }
  if (!add(agentsRoot, true, AGENTS_MOUNT)) throw new ContainerRefusal('devcontainer_paths', `${agentsRoot} is not in Solera's data folder.`)
  return mounts
}

/** Ce que les pods d'environnement lisent d'un projet : le projet commun aux deux moteurs. */
export type PodProject = ContainerProject

/** Ce qu'il faut pour créer le pod d'une session confinée. */
export interface EphemeralPodSpec {
  project: PodProject
  /** Ce que la session voit de Solera : ses seuls dossiers. */
  plan: ConfinementPlan
  /** Le dossier de travail, au même chemin que dans Solera. */
  cwd: string
  /** Le CLI de la session, apporté à l'ouverture ; null quand le moteur ne l'a pas noté. */
  agent: { kind: AgentKind; binary: string; version: string } | null
  /** Les jetons de compte que le pod ne voit pas (D12, #737) : la portée les nomme. */
  masked?: MaskedCredential[]
}

/** Qui sait démarrer et supprimer un pod confiné : les pods d'environnement du serveur. */
export interface EphemeralPodLauncher {
  start(spec: EphemeralPodSpec, onLog: (line: string) => void): Promise<PodEnvironment>
  remove(podName: string): Promise<void>
}

/**
 * Le pod d'une session confinée dans le cluster (ADR 0002, #312) : à elle seule, sur
 * l'image du dev container du projet, dans le namespace verrouillé `solera-envs`.
 *
 * Seul son worktree y est monté, git en liste blanche ; son home et son tmp sont ceux
 * du conteneur, donc privés et perdus à sa fin ; il ne reçoit que les identifiants de
 * la session, ni jeton de compte de service, ni rien de la racine de `solera-data`.
 * `close` le supprime ; un serveur redémarré supprime ceux qu'il a laissés.
 *
 * Une instance par session, comme le conteneur éphémère de Docker : son runner, et les
 * commandes que son agent lance (D11). `open` le démarre ; rien ne s'y lance avant.
 *
 * Jeton masqué (D12, #737) : le pod ne reçoit que la sentinelle de la session, et l'URL
 * d'une passerelle servie par le serveur sur le port des agents (`CredentialRoutes`).
 * Une passerelle qu'on ne peut pas ouvrir refuse le lancement.
 */
export class EphemeralPod implements EnvironmentProvider {
  private inner: PodEnvironment | null = null
  private opening: Promise<void> | null = null
  private closed = false
  private readonly masked: RoutedCredentials

  constructor(
    private readonly launcher: EphemeralPodLauncher,
    private readonly spec: EphemeralPodSpec,
    routes: CredentialRoutes | null = null,
  ) {
    this.masked = new RoutedCredentials(spec.masked ?? [], routes)
  }

  get environment(): ExecutionEnvironment {
    return DEVCONTAINER_WORKSPACE_ENVIRONMENT
  }

  open(onLog: (line: string) => void = () => undefined): Promise<void> {
    this.opening ??= this.launcher.start(this.spec, onLog).then(async (inner) => {
      // Fermé pendant son démarrage : il ne doit pas survivre à son propriétaire.
      if (this.closed) {
        await this.launcher.remove(inner.podName).catch(() => undefined)
        throw new Error('This confined pod was closed while it started.')
      }
      this.inner = inner
    })
    return this.opening
  }

  spawn(request: SpawnRequest): Process {
    return this.ready().spawn(this.masking(request))
  }

  spawnPty(request: PtyRequest): PtyProcess {
    return this.ready().spawnPty(this.masking(request))
  }

  exec(request: ExecRequest): Promise<ExecResult> {
    try {
      return this.ready().exec(this.masking(request))
    } catch (err) {
      return Promise.reject(err as Error)
    }
  }

  resolveBinary(binary: string): string | null {
    return this.inner?.resolveBinary(binary) ?? null
  }

  /** Les dossiers sont montés à leur chemin dans Solera. */
  pathInside(hostPath: string): string {
    return hostPath
  }

  pathOutside(insidePath: string): string {
    return insidePath
  }

  urlOfHost(url: string): string {
    return this.ready().urlOfHost(url)
  }

  copyIn(hostPath: string, insidePath: string): Promise<void> {
    return this.ready().copyIn(hostPath, insidePath)
  }

  copyOut(insidePath: string, hostPath: string): Promise<void> {
    return this.ready().copyOut(insidePath, hostPath)
  }

  /**
   * Les pièces jointes d'un message, copiées dans le tmp du pod : leur dossier mêle tous
   * les projets, il n'est pas monté (comme sous bwrap, #144).
   */
  async shareAttachments<T extends { id: string; filename: string; path: string; inlineImage: boolean }>(
    attachments: T[],
  ): Promise<T[]> {
    const inner = this.ready()
    return Promise.all(
      attachments.map(async (attachment) => {
        if (attachment.inlineImage) return attachment
        const inside = posix.join('/tmp/solera-attachments', attachment.id, basename(attachment.filename) || 'file')
        await inner.copyIn(attachment.path, inside)
        return { ...attachment, path: inside }
      }),
    )
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    const inner = this.inner
    this.inner = null
    this.masked.close()
    if (inner) await this.launcher.remove(inner.podName)
    await releasePlaceholders(this.spec.plan.placeholders)
  }

  /** Le nom du pod, une fois démarré : Services y lit sa mémoire. */
  get podName(): string | null {
    return this.inner?.podName ?? null
  }

  get projectId(): string {
    return this.spec.project.id
  }

  /** La requête, ses jetons masqués remplacés par leur sentinelle. */
  private masking<T extends { env?: NodeJS.ProcessEnv }>(request: T): T {
    if (!request.env) return request
    const env = { ...request.env }
    try {
      this.masked.apply(env)
    } catch (err) {
      const detail = (err as Error).message
      throw new EnvironmentUnavailableError(this.environment, detail, { code: 'credential_masking_failed', params: { detail } })
    }
    return { ...request, env }
  }

  private ready(): PodEnvironment {
    if (this.closed) throw new Error('This confined pod is closed.')
    if (!this.inner) throw new Error('This confined pod has not been started.')
    return this.inner
  }
}
