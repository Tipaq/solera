import { basename, posix } from 'node:path'
import { DEVCONTAINER_WORKSPACE_ENVIRONMENT, type AgentKind, type ExecutionEnvironment } from '@solera/protocol'
import { LOOPBACK_HOSTS } from '../devcontainer/environment.js'
import { releasePlaceholders } from '../confined/placeholders.js'
import type { ConfinementPlan } from '../confined/plan.js'
import type { Endpoint, SealedPolicy } from '../confined/sealed/policy.js'
import { clientEnv, startSealedProxyInRange, type SealedCa, type SealedProxy, type TrustFiles } from '../confined/sealed/proxy.js'
import { AGENTS_MOUNT } from '../devcontainer/agents.js'
import { ContainerRefusal } from '../devcontainer/refusal.js'
import type { ContainerProject } from '../project-containers.js'
import type { Process, PtyProcess } from '../process.js'
import type { MaskedCredential } from '../confined/egress/masking.js'
import { RoutedCredentials, type CredentialRoutes } from '../confined/egress/routes.js'
import type { EnvironmentProvider, ExecRequest, ExecResult, PtyRequest, SpawnRequest } from '../provider.js'
import { silentLog, type StartupLog } from '../startup-log.js'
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
  /** Le réseau d'un pod `sealed` (#412) ; absent pour `workspace`. */
  sealed?: SealedPodNetwork
}

/**
 * Ce qu'il faut à un pod `sealed` : sa politique, la CA de l'instance, où le pod de
 * Solera écoute (son IP et la plage de ports que la NetworkPolicy ouvre), et le MCP
 * de Solera tel que le proxy le joint, sur la boucle locale du pod de Solera.
 */
export interface SealedPodNetwork {
  policy: SealedPolicy
  ca: SealedCa
  /** La CA et le paquet d'autorités, écrits dans les données de Solera, à copier dans le pod. */
  trust: TrustFiles
  listen: { host: string; ports: { from: number; to: number } }
  mcp: Endpoint
  /**
   * Une adresse du pod de Solera que la NetworkPolicy commune ouvre et que celle des
   * pods scellés ferme (le port des agents) : tant que le pod la joint en direct, il
   * n'est pas encore scellé.
   */
  probe: Endpoint
}

/** Combien de temps on attend que la NetworkPolicy des pods scellés s'applique. */
const SEAL_TIMEOUT_MS = 30_000

/**
 * Le pod joint-il `$0:$1` en direct ? 0 : oui ; 1 : non (refusé, ou rien ne répond) ;
 * 2 : aucun outil pour le dire. Avec ce que l'image a : curl, wget, bash, python3, node.
 */
const DIRECT_PROBE = [
  'h=$0; p=$1',
  'if command -v curl >/dev/null 2>&1; then curl -s -o /dev/null --max-time 2 "http://$h:$p/"; c=$?; [ $c -eq 7 ] || [ $c -eq 28 ] && exit 1; exit 0; fi',
  'if command -v wget >/dev/null 2>&1; then wget -q -T 2 -t 1 -O /dev/null "http://$h:$p/"; [ $? -eq 4 ] && exit 1; exit 0; fi',
  'if command -v bash >/dev/null 2>&1 && command -v timeout >/dev/null 2>&1; then timeout 2 bash -c "exec 3<>/dev/tcp/$h/$p" 2>/dev/null && exit 0; exit 1; fi',
  'if command -v python3 >/dev/null 2>&1; then python3 -c "import socket,sys; socket.create_connection((sys.argv[1], int(sys.argv[2])), 2)" "$h" "$p" 2>/dev/null && exit 0; exit 1; fi',
  'if command -v node >/dev/null 2>&1; then node -e "const s=require(\'net\').connect(+process.argv[2],process.argv[1],()=>process.exit(0));s.on(\'error\',()=>process.exit(1));setTimeout(()=>process.exit(1),2000)" "$h" "$p" && exit 0; exit 1; fi',
  'exit 2',
].join('\n')

/** Où un pod `sealed` lit la CA de sa session : son tmp, à lui seul. */
const SEALED_TRUST_DIR = '/tmp/solera-sealed'

/** Qui sait démarrer et supprimer un pod confiné : les pods d'environnement du serveur. */
export interface EphemeralPodLauncher {
  start(spec: EphemeralPodSpec, onLog: StartupLog): Promise<PodEnvironment>
  remove(podName: string): Promise<void>
  /**
   * Passe un pod `sealed` sous la NetworkPolicy des pods scellés (#412), et ne rend la
   * main qu'une fois sa sortie directe coupée.
   */
  seal(podName: string, proxyPort: number): Promise<void>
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
  private proxy: SealedProxy | null = null
  private sealedNow = false
  readonly seal?: () => Promise<void>

  constructor(
    private readonly launcher: EphemeralPodLauncher,
    private readonly spec: EphemeralPodSpec,
    routes: CredentialRoutes | null = null,
  ) {
    this.masked = new RoutedCredentials(spec.masked ?? [], routes)
    if (spec.sealed) this.seal = () => this.sealPod()
  }

  get environment(): ExecutionEnvironment {
    return this.spec.sealed ? { toolchain: 'devcontainer', profile: 'sealed' } : DEVCONTAINER_WORKSPACE_ENVIRONMENT
  }

  open(onLog: StartupLog = silentLog): Promise<void> {
    this.opening ??= this.startProxy().then(() => this.launcher.start(this.spec, onLog)).then(async (inner) => {
      // Fermé pendant son démarrage : il ne doit pas survivre à son propriétaire.
      if (this.closed) {
        await this.launcher.remove(inner.podName).catch(() => undefined)
        throw new Error('This confined pod was closed while it started.')
      }
      this.inner = inner
    })
    return this.opening
  }

  /** Le proxy d'un pod `sealed`, dans le pod de Solera, avant le pod lui-même. */
  private async startProxy(): Promise<void> {
    const sealed = this.spec.sealed
    if (!sealed) return
    this.proxy = await startSealedProxyInRange({ policy: sealed.policy, ca: sealed.ca, host: sealed.listen.host, ports: sealed.listen.ports })
    // Un proxy qui s'arrête seul laisserait la session sans réseau, en silence : le pod part avec lui.
    void this.proxy.closed.then(() => {
      if (!this.closed) void this.close()
    })
  }

  /**
   * Ferme le réseau du pod : la CA de la session dans son tmp, puis le label qui le fait
   * passer sous la NetworkPolicy des pods scellés, puis le proxy dans l'environnement de
   * tout ce qui s'y lance ensuite.
   */
  private async sealPod(): Promise<void> {
    const inner = this.ready()
    const sealed = this.spec.sealed!
    const proxy = this.proxy!
    await inner.exec({ command: '/bin/sh', args: ['-c', `mkdir -p ${SEALED_TRUST_DIR}`], timeoutMs: 30_000 })
    const trust = { ca: `${SEALED_TRUST_DIR}/ca.crt`, bundle: `${SEALED_TRUST_DIR}/ca-bundle.crt` }
    await inner.copyIn(sealed.trust.ca, trust.ca)
    await inner.copyIn(sealed.trust.bundle, trust.bundle)
    await this.launcher.seal(inner.podName, proxy.port)
    await this.untilSealed(inner, sealed.probe)
    inner.force(clientEnv(`http://${proxy.host}:${String(proxy.port)}`, trust))
    this.sealedNow = true
  }

  /**
   * Attend que la NetworkPolicy des pods scellés s'applique : le CNI la pose après le
   * changement de label, en quelques secondes. Un pod qui joint encore le pod de Solera
   * en direct au bout du délai, ou une image sans aucun outil pour le vérifier, refuse
   * la session : jamais un `sealed` qui ne l'est pas.
   */
  private async untilSealed(inner: PodEnvironment, probe: Endpoint): Promise<void> {
    const deadline = Date.now() + SEAL_TIMEOUT_MS
    for (;;) {
      const result = await inner.exec({ command: '/bin/sh', args: ['-c', DIRECT_PROBE, probe.host, String(probe.port)], timeoutMs: 10_000 })
      if (result.code === 1) return
      if (result.code === 2) {
        throw new ContainerRefusal('sealed_unverifiable', 'The image of this project has none of curl, wget, bash with timeout, python3 or node: Solera cannot check that its sealed pod lost its direct network.')
      }
      if (Date.now() > deadline) {
        throw new ContainerRefusal('sealed_not_enforced', 'The sealed pod still reaches the network directly: this cluster does not apply the NetworkPolicy of sealed pods (a CNI without NetworkPolicy, or a chart older than this server).')
      }
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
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

  /**
   * Scellé, la boucle locale de Solera reste la boucle locale : le CLI l'envoie au proxy
   * (`NO_PROXY` vide), qui tourne dans le pod de Solera et joint le MCP sur la sienne.
   */
  urlOfHost(url: string): string {
    const sealed = this.spec.sealed
    if (!sealed) return this.ready().urlOfHost(url)
    const parsed = new URL(url)
    if (!LOOPBACK_HOSTS.includes(parsed.hostname)) return url
    parsed.hostname = sealed.mcp.host
    parsed.port = String(sealed.mcp.port)
    return parsed.toString().replace(/\/$/, '')
  }

  /** Le pod a-t-il fermé son réseau ? */
  get isSealed(): boolean {
    return this.sealedNow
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
    try {
      if (inner) await this.launcher.remove(inner.podName)
    } finally {
      await this.proxy?.close()
    }
    await releasePlaceholders(this.spec.plan.placeholders)
  }

  /** L'hôte de runner du pod, une fois démarré : le runner de la session y tourne (#652). */
  get runnerHost(): string | undefined {
    return this.inner?.runnerHost
  }

  runnerEnv(): Record<string, string> {
    return this.inner?.runnerEnv() ?? {}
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
    const masked = this.masked.request(request, this.environment)
    // Scellé, la passerelle se joint comme le MCP : par le proxy, sur la boucle locale du
    // pod de Solera, au port des agents, et non par le nom de son Service.
    const sealed = this.spec.sealed
    if (!sealed || !masked.env) return masked
    const env = { ...masked.env }
    for (const entry of this.spec.masked ?? []) {
      const url = env[entry.baseUrlVariable]
      if (!url) continue
      const parsed = new URL(url)
      parsed.hostname = sealed.mcp.host
      parsed.port = String(sealed.mcp.port)
      env[entry.baseUrlVariable] = parsed.toString()
    }
    return { ...masked, env }
  }

  private ready(): PodEnvironment {
    if (this.closed) throw new Error('This confined pod is closed.')
    if (!this.inner) throw new Error('This confined pod has not been started.')
    return this.inner
  }
}
