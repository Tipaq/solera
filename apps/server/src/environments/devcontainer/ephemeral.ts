import { basename, posix } from 'node:path'
import { DEVCONTAINER_WORKSPACE_ENVIRONMENT, type ExecutionEnvironment, type ForwardedPortDto } from '@solera/protocol'
import { untilCutOff } from '../confined/sealed/cutoff.js'
import type { Endpoint, SealedPolicy } from '../confined/sealed/policy.js'
import { clientEnv, startSealedProxy, type SealedCa, type SealedProxy, type TrustFiles } from '../confined/sealed/proxy.js'
import type { MaskedCredential } from '../confined/egress/masking.js'
import { RoutedCredentials, type CredentialRoutes } from '../confined/egress/routes.js'
import { releasePlaceholders } from '../confined/placeholders.js'
import { isWithin } from '../confined/paths.js'
import { confinementPlan, type ConfinementPlan, type ConfinementScope } from '../confined/plan.js'
import type { Process, PtyProcess } from '../process.js'
import type { EnvironmentProvider, ExecRequest, ExecResult, PtyRequest, SharedAttachment, SpawnRequest } from '../provider.js'
import { silentLog, type StartupLog } from '../startup-log.js'
import type { ContainerProvider } from './containers.js'
import { LOOPBACK_HOSTS, type RunningContainer } from './environment.js'

/** Ce qu'il faut pour créer le conteneur d'une session confinée. */
export interface EphemeralSpec {
  projectId: string
  /** Ce que la session voit de l'hôte : ses seuls dossiers. */
  plan: ConfinementPlan
  /** Le dossier de travail, à son chemin de l'hôte : le `workspaceFolder` du conteneur. */
  cwd: string
  /** Les jetons de compte que le conteneur ne voit pas (D12, #739) : la portée les nomme. */
  masked?: MaskedCredential[]
  /** Le réseau d'un conteneur `sealed` (#740) ; absent pour `workspace`. */
  sealed?: SealedContainerNetwork
}

/**
 * Ce qu'il faut à un conteneur `sealed` : sa politique, la CA de l'instance et ses
 * fichiers de confiance, à copier dans le conteneur, et le MCP de Solera tel que le
 * proxy le joint, depuis le serveur.
 */
export interface SealedContainerNetwork {
  policy: SealedPolicy
  ca: SealedCa
  trust: TrustFiles
  mcp: Endpoint
}

/** Le réseau interne d'un conteneur `sealed` démarré. */
export interface StartedSealed {
  /** Le réseau `--internal` de la session, où il est branché dès son démarrage. */
  network: string
  /** L'adresse de l'hôte sur ce réseau : le proxy et l'écoute des hôtes de runner y sont servis. */
  gateway: string
  /** Une adresse que le conteneur joint pendant sa préparation, et plus une fois scellé : le serveur par son autre réseau. */
  probe: Endpoint
}

/** Un conteneur éphémère démarré, et ce qui en dépend. */
export interface StartedEphemeral {
  /** Le label qui le désigne, lui et ses volumes anonymes. */
  label: string
  container: RunningContainer
  /** Le projet docker-compose de la copie de ses services ; null s'il n'y a rien à copier. */
  composeCopy: string | null
  ports: { list(): ForwardedPortDto[]; close(): Promise<void> } | null
  /** Son réseau interne, s'il est `sealed`. */
  sealed?: StartedSealed
}

/** Qui sait démarrer et supprimer un conteneur éphémère : les dev containers du serveur. */
export interface EphemeralLauncher {
  /** Le fournisseur du conteneur démarré, par son hôte de runner (#653). */
  provider(container: RunningContainer): EnvironmentProvider & ContainerProvider
  start(spec: EphemeralSpec, onLog: StartupLog): Promise<StartedEphemeral>
  remove(started: StartedEphemeral): Promise<void>
  /**
   * Débranche le conteneur `sealed`, et la copie de ses services, de tout autre réseau
   * que le sien, puis vérifie qu'il joint son proxy, au port `proxyPort` de la passerelle.
   */
  seal(started: StartedEphemeral, proxyPort: number): Promise<void>
}

/**
 * Le conteneur d'une session confinée dans un dev container (ADR 0001, #145) : à elle
 * seule, éphémère, sur l'image du dev container du projet, sans reconstruction.
 *
 * Son seul worktree y est monté, avec git en liste blanche comme sous bwrap (#144) ;
 * son home et son tmp sont ceux du conteneur, donc privés ; il ne reçoit que les
 * identifiants de la session. `close` le supprime, avec la copie de ses services
 * docker-compose s'il en a une.
 *
 * Une instance par session, comme le bac à sable natif : son runner, et les commandes
 * que son agent lance (D11). `open` le démarre ; rien ne s'y lance avant.
 *
 * Jeton masqué (D12, #739) : le conteneur ne reçoit que la sentinelle de la session, et
 * l'URL d'une passerelle servie par le serveur principal, celui qu'il joint déjà pour le
 * MCP (`CredentialRoutes`). Une passerelle qu'on ne peut pas ouvrir refuse le lancement.
 *
 * `sealed` (#740) : le conteneur démarre branché sur deux réseaux, celui de sa copie des
 * services (ou le pont par défaut) pour sa préparation, et un réseau `--internal` à lui,
 * où son hôte de runner se connecte. `seal` le débranche du premier : il ne lui reste
 * que la passerelle du réseau interne, où le serveur sert son proxy et l'écoute des
 * hôtes de runner. Le MCP et la passerelle de jetons passent par le proxy.
 */
export class EphemeralContainer implements EnvironmentProvider {
  private started: StartedEphemeral | null = null
  private inner: (EnvironmentProvider & ContainerProvider) | null = null
  private opening: Promise<void> | null = null
  private closed = false
  private readonly masked: RoutedCredentials
  private proxy: SealedProxy | null = null
  private forced: Record<string, string> | null = null
  readonly seal?: () => Promise<void>
  readonly runnerEnv?: () => Record<string, string>

  constructor(
    private readonly launcher: EphemeralLauncher,
    private readonly spec: EphemeralSpec,
    routes: CredentialRoutes | null = null,
  ) {
    // La passerelle est servie sur l'hôte : le conteneur la joint comme le MCP. Scellé, par
    // le proxy, au MCP tel que le serveur le joint, quelle que soit l'adresse des agents.
    const sealed = spec.sealed
    this.masked = new RoutedCredentials(spec.masked ?? [], routes, (url) => (sealed ? atMcp(url, sealed.mcp) : this.urlOfHost(url)))
    if (sealed) {
      this.seal = () => this.sealContainer()
      // Les CLI que son runner lance : le runner tourne dans l'hôte, démarré avant la coupure.
      this.runnerEnv = () => this.forced ?? {}
    }
  }

  get environment(): ExecutionEnvironment {
    return this.spec.sealed ? { toolchain: 'devcontainer', profile: 'sealed' } : DEVCONTAINER_WORKSPACE_ENVIRONMENT
  }

  open(onLog: StartupLog = silentLog): Promise<void> {
    this.opening ??= this.launcher.start(this.spec, onLog).then(async (started) => {
      // Fermé pendant son démarrage : il ne doit pas survivre à son propriétaire.
      if (this.closed) {
        await this.launcher.remove(started).catch(() => undefined)
        throw new Error('This confined container was closed while it started.')
      }
      this.started = started
      this.inner = this.launcher.provider(started.container)
    })
    return this.opening
  }

  spawn(request: SpawnRequest): Process {
    return this.ready().spawn(this.masked.request(request, this.environment))
  }

  spawnPty(request: PtyRequest): PtyProcess {
    return this.ready().spawnPty(this.masked.request(request, this.environment))
  }

  exec(request: ExecRequest): Promise<ExecResult> {
    try {
      return this.ready().exec(this.masked.request(request, this.environment))
    } catch (err) {
      return Promise.reject(err as Error)
    }
  }

  /**
   * Ferme le réseau du conteneur : son proxy à la passerelle de son réseau interne, la CA
   * de la session dans son tmp, le débranchement de tout autre réseau, la vérification
   * qu'il ne joint plus le serveur en direct, puis le proxy dans l'environnement de tout
   * ce qui s'y lance ensuite.
   */
  private async sealContainer(): Promise<void> {
    const inner = this.ready()
    const started = this.started!
    const sealed = this.spec.sealed!
    if (!started.sealed || !inner.force) throw new Error('This sealed container was started without its internal network.')
    this.proxy = await startSealedProxy({ policy: sealed.policy, ca: sealed.ca, listen: { host: started.sealed.gateway } })
    // Un proxy qui s'arrête seul laisserait la session sans réseau, en silence : le conteneur part avec lui.
    void this.proxy.closed.then(() => {
      if (!this.closed) void this.close()
    })
    await inner.exec({ command: '/bin/sh', args: ['-c', `mkdir -p ${SEALED_TRUST_DIR}`], timeoutMs: 30_000 })
    const trust = { ca: `${SEALED_TRUST_DIR}/ca.crt`, bundle: `${SEALED_TRUST_DIR}/ca-bundle.crt` }
    await inner.copyIn(sealed.trust.ca, trust.ca)
    await inner.copyIn(sealed.trust.bundle, trust.bundle)
    await this.launcher.seal(started, this.proxy.port)
    await untilCutOff(inner, started.sealed.probe, {
      unverifiable: 'The image of this project has none of curl, wget, bash with timeout, python3 or node: Solera cannot check that its sealed container lost its direct network.',
      notEnforced: 'The sealed container still reaches the Solera server directly after leaving its other networks: Docker did not cut it off.',
    })
    this.forced = clientEnv(`http://${this.proxy.host}:${String(this.proxy.port)}`, trust)
    inner.force(this.forced)
  }

  /** Le conteneur a-t-il fermé son réseau ? */
  get isSealed(): boolean {
    return this.forced !== null
  }

  resolveBinary(binary: string, managedDir = ''): string | null {
    return this.inner?.resolveBinary(binary, managedDir) ?? null
  }

  /** L'hôte de runner de son conteneur, une fois ouvert : son runner y tourne (#653). */
  get runnerHost(): string | undefined {
    return this.inner?.runnerHost
  }

  /** Ses dossiers sont montés au même chemin que sur l'hôte. */
  pathInside(hostPath: string): string {
    return hostPath
  }

  pathOutside(insidePath: string): string {
    return insidePath
  }

  /**
   * Scellé, la boucle locale de Solera reste la boucle locale : le CLI l'envoie au proxy
   * (`NO_PROXY` vide), qui tourne dans le serveur et joint le MCP à son adresse.
   */
  urlOfHost(url: string): string {
    const sealed = this.spec.sealed
    if (!sealed) return this.ready().urlOfHost(url)
    return LOOPBACK_HOSTS.includes(new URL(url).hostname) ? atMcp(url, sealed.mcp).replace(/\/$/, '') : url
  }

  urlFromHost(url: string): Promise<{ url: string; close(): void }> {
    return this.ready().urlFromHost(url)
  }

  copyIn(hostPath: string, insidePath: string): Promise<void> {
    return this.ready().copyIn(hostPath, insidePath)
  }

  copyOut(insidePath: string, hostPath: string): Promise<void> {
    return this.ready().copyOut(insidePath, hostPath)
  }

  /**
   * Les pièces jointes d'un message, copiées dans le tmp du conteneur : leur dossier
   * mêle tous les projets, il n'est pas monté (comme sous bwrap, #144).
   */
  async shareAttachments<T extends SharedAttachment>(
    attachments: T[],
  ): Promise<T[]> {
    const inner = this.ready()
    return Promise.all(
      attachments.map(async (attachment) => {
        if (attachment.inlineImage) return attachment
        const dir = posix.join('/tmp/solera-attachments', attachment.id)
        await inner.exec({ command: 'mkdir', args: ['-p', dir], timeoutMs: 15_000 })
        const inside = posix.join(dir, basename(attachment.filename) || 'file')
        await inner.copyIn(attachment.path, inside)
        return { ...attachment, path: inside }
      }),
    )
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    const started = this.started
    this.started = null
    this.inner = null
    this.masked.close()
    try {
      if (started) await this.launcher.remove(started)
    } finally {
      await this.proxy?.close()
    }
    await releasePlaceholders(this.spec.plan.placeholders)
  }

  /** Le conteneur, puis ceux de la copie de ses services : Services y somme la consommation. */
  get containerId(): string | null {
    return this.started?.container.id ?? null
  }

  get composeCopy(): string | null {
    return this.started?.composeCopy ?? null
  }

  get projectId(): string {
    return this.spec.projectId
  }

  /** Ses ports, servis sur la boucle locale de l'hôte pour l'aperçu de sa session (#141). */
  forwardedPorts(): ForwardedPortDto[] {
    return this.started?.ports?.list() ?? []
  }

  private ready(): EnvironmentProvider & ContainerProvider {
    if (this.closed) throw new Error('This confined container is closed.')
    if (!this.inner) throw new Error('This confined container has not been started.')
    return this.inner
  }
}

/** Où un conteneur `sealed` lit la CA de sa session : son tmp, à lui seul. */
const SEALED_TRUST_DIR = '/tmp/solera-sealed'

/** `url`, à l'adresse du MCP tel que le proxy le joint. */
function atMcp(url: string, mcp: Endpoint): string {
  const parsed = new URL(url)
  parsed.hostname = mcp.host.includes(':') ? `[${mcp.host}]` : mcp.host
  parsed.port = String(mcp.port)
  return parsed.toString()
}

/** Ce que le conteneur voit de l'hôte : la portée, dite en chemins réels, sans chaîne d'outils. */
export function ephemeralPlan(scope: ConfinementScope): ConfinementPlan {
  return confinementPlan({ scope, path: '', home: '/', coveredRoots: [], deniedRoots: [] })
}

/** Un montage tel que `docker run --mount` le lit. */
function bindMount(source: string, target: string, readonly = false): string {
  return `type=bind,source=${source},target=${target}${readonly ? ',readonly' : ''}`
}

/**
 * Les montages du conteneur, chacun au même chemin que sur l'hôte. Le dossier de travail
 * devient le `workspaceMount` : la racine inscriptible qui le contient.
 */
export function ephemeralMounts(
  plan: ConfinementPlan,
  cwd: string,
  agents: { source: string; target: string },
): { workspaceMount: string; mounts: string[]; sources: string[] } {
  const workspace = plan.writable.find((root) => isWithin(cwd, root)) ?? cwd
  const mounts = [
    ...plan.writable.filter((root) => root !== workspace).map((root) => bindMount(root, root)),
    ...plan.readable.map((path) => bindMount(path, path, true)),
    // Docker monte les plus profonds après leurs parents : ceux-ci passent en lecture
    // seule dans un dossier inscriptible.
    ...plan.protected.map((path) => bindMount(path, path, true)),
    bindMount(agents.source, agents.target, true),
  ]
  return {
    workspaceMount: bindMount(workspace, workspace),
    mounts,
    sources: [workspace, ...plan.writable, ...plan.readable, ...plan.protected, agents.source],
  }
}

/**
 * Ce que le `devcontainer.json` du projet ne transmet pas au conteneur d'une session
 * confinée : ce qui construit (l'image l'est déjà, features comprises), ce qui monte ou
 * ouvre l'hôte (montages, `runArgs`, privilèges, ports publiés), ce qui s'exécute sur
 * l'hôte (`initializeCommand`), et ce que Solera pose lui-même.
 */
const DROPPED_KEYS = [
  'image',
  'build',
  'dockerFile',
  'context',
  'dockerComposeFile',
  'service',
  'runServices',
  'features',
  'overrideFeatureInstallOrder',
  'mounts',
  'workspaceMount',
  'workspaceFolder',
  'runArgs',
  'appPort',
  'initializeCommand',
  'privileged',
  'capAdd',
  'securityOpt',
  'shutdownAction',
  'overrideCommand',
  'updateRemoteUserUID',
  'configFilePath',
]

export interface EphemeralConfigInput {
  /** La configuration du projet, telle que `devcontainer read-configuration` la rend. */
  configuration: unknown
  /** L'image du conteneur du projet, celle qu'on réutilise sans la reconstruire. */
  image: string
  cwd: string
  workspaceMount: string
  mounts: string[]
  runArgs: string[]
  /** L'environnement du conteneur du projet : celui que docker-compose lui donne y est. */
  containerEnv: Record<string, string>
}

/**
 * Le `devcontainer.json` du conteneur d'une session confinée, passé à
 * `devcontainer up --override-config` : celui du projet (utilisateur, variables,
 * commandes de cycle de vie, ports), sur l'image déjà construite, avec les seuls
 * montages de la session.
 *
 * `updateRemoteUserUID` à faux : l'image du projet a déjà l'UID de l'hôte, et le CLI
 * laisserait sinon une image par worktree. `overrideCommand` à vrai : l'image d'un
 * service docker-compose peut avoir une commande qui sort aussitôt.
 */
export function ephemeralConfig(input: EphemeralConfigInput): Record<string, unknown> {
  const source = (input.configuration && typeof input.configuration === 'object' ? input.configuration : {}) as Record<
    string,
    unknown
  >
  const kept = Object.fromEntries(Object.entries(source).filter(([key]) => !DROPPED_KEYS.includes(key)))
  const ownEnv =
    source.containerEnv && typeof source.containerEnv === 'object' ? (source.containerEnv as Record<string, string>) : {}
  return {
    ...kept,
    image: input.image,
    workspaceFolder: input.cwd,
    workspaceMount: input.workspaceMount,
    mounts: input.mounts,
    runArgs: input.runArgs,
    containerEnv: { ...input.containerEnv, ...ownEnv },
    overrideCommand: true,
    updateRemoteUserUID: false,
  }
}

/** Un montage du conteneur, tel que `docker inspect` le décrit. */
export interface InspectedMount {
  Type?: string
  Source?: string
  Destination?: string
}

/**
 * Ce qui, dans le conteneur démarré, ouvrirait l'hôte : un dossier de l'hôte que la
 * session n'a pas à voir (un montage qu'une feature déclare dans les métadonnées de
 * l'image, le socket de Docker), ou le mode privilégié. Vide s'il est sain. Les volumes
 * nommés restent : ils ne montrent rien de l'hôte.
 */
export function unconfinedParts(inspected: { mounts: InspectedMount[]; privileged: boolean }, allowed: string[]): string[] {
  const issues = inspected.privileged ? ['privileged mode'] : []
  for (const mount of inspected.mounts) {
    if (mount.Type !== 'bind' || !mount.Source) continue
    if (allowed.includes(mount.Source)) continue
    issues.push(`${mount.Source} mounted at ${mount.Destination ?? '?'}`)
  }
  return issues
}

/**
 * Le réseau du conteneur d'une session confinée, parmi ceux de sa copie des services
 * (`copied`) : celui du conteneur du projet transposé, `projet_default` devenant
 * `copie_default`. Un réseau qui n'est pas au projet (externe, celui de l'hôte, aucun)
 * n'est jamais repris (#409) : la copie a alors son réseau par défaut, ou le premier des
 * siens.
 */
export function copiedNetwork(network: string | undefined, project: string, copy: string, copied: string[]): string {
  const wanted = network?.startsWith(`${project}_`) ? `${copy}_${network.slice(project.length + 1)}` : `${copy}_default`
  const own = copied.filter((name) => name.startsWith(`${copy}_`))
  if (own.length === 0 || own.includes(wanted)) return wanted
  if (own.includes(`${copy}_default`)) return `${copy}_default`
  return own[0]!
}

/**
 * La configuration docker-compose d'une copie des services, depuis celle que
 * `docker compose config --format json` a résolue sous le nom de la copie :
 *
 * - seulement les services copiés : ni celui du dev container, ni ceux que `runServices`
 *   écarte, et leurs `depends_on` vers ceux-là tombent ;
 * - ni `ports` ni `container_name` : le service du projet tient déjà les mêmes ;
 * - un dossier de l'hôte monté (`./data:/var/lib/postgresql/data`) devient un volume
 *   anonyme, vide : deux bases sur le même dossier se corrompraient ;
 * - ni `network_mode` (l'hôte, ou le conteneur d'un service absent), ni privilèges ;
 * - chaque réseau et chaque volume déclaré prend le nom `copie_<clé>` : un `name:`
 *   explicite, que compose garde tel quel, rejoindrait le réseau ou les données du
 *   projet (#409). Les externes tombent : un service qui n'a plus de réseau rejoint
 *   celui par défaut de la copie, un volume externe devient un volume anonyme, vide ;
 * - un volume ne garde que ce nom : ni `driver` ni `driver_opts`, qui pourraient monter
 *   le dossier de l'hôte ou le stockage où le projet garde ses données.
 */
export function copiedCompose(
  resolved: unknown,
  options: { copy: string; exclude: string | null; only: string[] | null },
): { config: Record<string, unknown>; services: string[] } {
  const source = (resolved && typeof resolved === 'object' ? resolved : {}) as Record<string, unknown>
  const all = (source.services && typeof source.services === 'object' ? source.services : {}) as Record<
    string,
    Record<string, unknown>
  >
  const names = Object.keys(all).filter(
    (name) => name !== options.exclude && (options.only === null || options.only.includes(name)),
  )
  const networks = ownDeclarations(source.networks, options.copy, (entry, name) => ({ ...entry, name }))
  const volumes = ownDeclarations(source.volumes, options.copy, (_entry, name) => ({ name }))
  const services: Record<string, unknown> = {}
  for (const name of names) {
    const { ports: _ports, container_name: _name, network_mode: _mode, privileged: _privileged, ...service } = all[name]!
    if (Array.isArray(service.volumes)) {
      service.volumes = service.volumes.map((volume: unknown) => {
        const entry = volume as { type?: string; source?: string; target?: string }
        if (entry.type === 'bind') return { type: 'volume', target: entry.target }
        if (entry.type === 'volume' && entry.source && volumes.external.has(entry.source)) {
          const { source: _source, ...anonymous } = entry
          return anonymous
        }
        return volume
      })
    }
    if (service.depends_on && typeof service.depends_on === 'object' && !Array.isArray(service.depends_on)) {
      service.depends_on = Object.fromEntries(
        Object.entries(service.depends_on as Record<string, unknown>).filter(([dependency]) => names.includes(dependency)),
      )
    }
    if (service.networks) {
      const kept = Array.isArray(service.networks)
        ? (service.networks as string[]).filter((network) => !networks.external.has(network))
        : Object.fromEntries(Object.entries(service.networks as Record<string, unknown>).filter(([network]) => !networks.external.has(network)))
      if (Object.keys(kept).length > 0) service.networks = kept
      else delete service.networks
    }
    services[name] = service
  }
  const { services: _all, name: _project, networks: _networks, volumes: _volumes, ...rest } = source
  return {
    config: {
      ...rest,
      ...(source.networks !== undefined ? { networks: networks.own } : {}),
      ...(source.volumes !== undefined ? { volumes: volumes.own } : {}),
      services,
    },
    services: names,
  }
}

/** Les réseaux ou volumes déclarés d'une copie, réécrits sous le nom `copie_<clé>`, et les clés des externes, écartés. */
function ownDeclarations(
  declared: unknown,
  copy: string,
  rewrite: (entry: Record<string, unknown>, name: string) => Record<string, unknown>,
): { own: Record<string, unknown>; external: Set<string> } {
  const own: Record<string, unknown> = {}
  const external = new Set<string>()
  for (const [key, value] of Object.entries(declared && typeof declared === 'object' ? declared : {})) {
    const entry = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
    if (entry.external) external.add(key)
    else own[key] = rewrite(entry, `${copy}_${key}`)
  }
  return { own, external }
}
