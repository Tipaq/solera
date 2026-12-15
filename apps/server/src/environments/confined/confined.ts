import { execFile, spawn as spawnProcess, type ChildProcess, type ChildProcessWithoutNullStreams, type StdioOptions } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { connect, createServer, type Server } from 'node:net'
import { copyFile, cp, mkdir, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { MACHINE_WORKSPACE_ENVIRONMENT, type ExecutionEnvironment } from '@solera/protocol'
import { resolveBinary } from '../../agents/cli-binary.js'
import type { ConfinedRunnerHosts } from '../../runner-hosts/confined.js'
import { runnerHostEntry, spawnDetached, type RunnerHostBoot } from '../../runner-hosts/launcher.js'
import { deferredProcess, type Process, type PtyProcess } from '../process.js'
import { EnvironmentUnavailableError, type EnvironmentProvider, type ExecRequest, type ExecResult, type PtyRequest, type SharedAttachment, type SpawnRequest } from '../provider.js'
import type { Backend, Launch, PrivateDirs, SealedLaunch } from './backend.js'
import { MaskedCredentials } from './egress/masking.js'
import { confinedEnv, confinementPlan, type ConfinementPlan, type ConfinementScope } from './plan.js'
import { executableRoot, realPathOf } from './paths.js'
import { releasePlaceholders } from './placeholders.js'
import { endpointOf, sealedPolicy, type SealedPolicyInput } from './sealed/policy.js'
import { clientEnv, startSealedProxy, writeTrustFiles, type SealedCa, type SealedProxy } from './sealed/proxy.js'

const PRIVATE_PREFIX = 'solera-confined-'

/**
 * Les dossiers privés d'une session dont l'hôte de runner est dédié (#732) : nommés par
 * la clé de l'hôte, pour qu'un serveur redémarré retrouve ceux que l'hôte vivant utilise,
 * et hors du balayage des dossiers d'un serveur mort.
 */
const HOSTED_PREFIX = 'solera-confined-runner-'

/** Les variables dont `systemd-run --user` a besoin pour joindre le gestionnaire, retirées avant srt. */
const USER_MANAGER_VARIABLES = ['XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'] as const

/** Ce qu'il faut à une session pour que son runner tourne dans un hôte à elle (#732). */
export interface ConfinedHosting {
  conversationId: string
  hosts: ConfinedRunnerHosts
  /** La clé de l'hôte qu'une reprise retrouve après un redémarrage ; absente pour un runner neuf. */
  key?: string
  /** Le point d'entrée de l'hôte, `runnerHostEntry()` par défaut ; un test le remplace. */
  entry?: string
}

/** Le port de la boucle locale du bac à sable où écoute le relais d'une session `sealed`. */
const SEALED_RELAY_PORT = 3128

/** Ce qu'il faut à une session `sealed` sur l'hôte (#412) : sa politique, la CA de l'instance, socat. */
export interface SealedNetwork {
  /** Ce que la session joint, sans la passerelle de jetons, que `seal` ajoute. */
  policy: SealedPolicyInput
  ca: SealedCa
  socat: string
}

/**
 * Où en est le réseau d'une session `sealed` : ouvert pendant la préparation, puis par le
 * proxy de la session, démarré au `seal`.
 */
type SealedState =
  | { phase: 'preparing' }
  | { phase: 'sealed'; proxy: SealedProxy; relay: Server; launch: SealedLaunch; env: Record<string, string> }
  | { phase: 'closed' }

/** Un processus lancé dans le bac à sable, et de quoi le tuer avec tout ce qu'il a lancé. */
interface Tracked {
  pid: number
  kill(): void
}

/**
 * L'hôte, confiné (ADR 0001, #144) : la chaîne d'outils de l'hôte en lecture seule,
 * l'écriture limitée aux dossiers de travail, un home et un tmp privés, aucun
 * identifiant de l'hôte, le réseau ouvert. Chaque lancement passe par srt (#415), avec
 * la configuration que `Backend.wrap` tire de la portée.
 *
 * Une instance par session : son runner, et les commandes que son agent lance (D11).
 * Jamais de pseudo-terminal : un bac à sable n'en a pas besoin. Chaque lancement est un
 * bac à sable neuf, qui partage le home et le tmp privés des autres lancements de
 * la même instance. `close` tue tout ce qu'elle a lancé et efface ses dossiers privés :
 * c'est la fin de la session.
 */
export class ConfinedEnvironment implements EnvironmentProvider {
  readonly environment: ExecutionEnvironment
  /**
   * La clé de l'hôte de runner dédié de la session (#732), lancé sous srt avec la même
   * configuration de fichiers que ses autres lancements. Absent : le runner tourne dans
   * le serveur, et ses CLI passent par `spawn`.
   */
  readonly runnerHost?: string
  /** Les CLI que la session a cherchés : son hôte de runner doit pouvoir les lancer. */
  private readonly binaries = new Set<string>()
  /** srt a composé la commande de l'hôte : relâché à la fermeture, l'hôte n'étant pas suivi ici. */
  private hostWrapped = false
  private dirs: PrivateDirs | null = null
  /** Le réseau d'une session `sealed`, une fois ouvert ; null pour `workspace`. */
  private sealedState: SealedState | null = null
  /** Pourquoi le proxy d'une session `sealed` s'est arrêté sans qu'on le ferme. */
  private broken: string | null = null
  readonly open?: (onLog?: (line: string) => void) => Promise<void>
  readonly seal?: (credentials?: Record<string, string>) => Promise<void>
  private readonly plans = new Map<string, ConfinementPlan>()
  private readonly live = new Set<Tracked>()
  private closed = false
  private readonly masked: MaskedCredentials

  constructor(
    private readonly backend: Backend,
    private readonly scope: ConfinementScope,
    private readonly host: { env: NodeJS.ProcessEnv; home: string } = { env: process.env, home: homedir() },
    /** Absent : le réseau de l'hôte, partagé (`workspace`). */
    private readonly sealed: SealedNetwork | null = null,
    /** Absent : le runner tourne dans le serveur. */
    private readonly hosting: ConfinedHosting | null = null,
  ) {
    this.masked = new MaskedCredentials(scope.masked ?? [])
    if (hosting) this.runnerHost = hosting.hosts.attach(hosting.conversationId, this, hosting.key)
    this.environment = sealed ? { toolchain: 'machine', profile: 'sealed' } : MACHINE_WORKSPACE_ENVIRONMENT
    if (sealed) {
      this.open = async () => {
        this.sealedState ??= { phase: 'preparing' }
      }
      this.seal = (credentials) => this.startSealed(sealed, credentials ?? {})
    }
  }

  /**
   * Ferme le réseau : démarre le proxy de la session et son relais, un socket Unix dans
   * le dossier privé, lisible du bac à sable mais pas inscriptible, que chaque connexion
   * relie au port du proxy sur la boucle locale de l'hôte. Les fichiers de confiance
   * vivent à côté. Les passerelles de jetons (D12) démarrent d'abord, depuis
   * `credentials` (le compte de la session) : la liste du proxy, figée, doit tenir leur port.
   */
  private async startSealed(sealed: SealedNetwork, credentials: Record<string, string>): Promise<void> {
    if (this.sealedState?.phase !== 'preparing') throw new Error('This sealed environment has not been opened.')
    const gateways = { ...credentials }
    await this.masked.apply(gateways)
    const local = (this.scope.masked ?? []).flatMap((entry) => (gateways[entry.baseUrlVariable] ? [endpointOf(gateways[entry.baseUrlVariable]!)] : []))
    const policy = sealedPolicy({ ...sealed.policy, local: [...(sealed.policy.local ?? []), ...local] })
    const dir = join(this.privateDirs().root, 'egress')
    mkdirSync(dir, { recursive: true, mode: 0o755 })
    const trust = writeTrustFiles(dir, sealed.ca)
    const proxy = await startSealedProxy({ policy, listen: { host: '127.0.0.1' }, ca: sealed.ca })
    const socket = join(dir, 'proxy.sock')
    const relay = createServer((client) => {
      const upstream = connect(proxy.port, proxy.host)
      client.pipe(upstream).pipe(client)
      const end = () => {
        client.destroy()
        upstream.destroy()
      }
      client.once('error', end)
      upstream.once('error', end)
      client.once('close', end)
      upstream.once('close', end)
    })
    try {
      await new Promise<void>((resolve, reject) => {
        relay.once('error', reject)
        relay.listen(socket, () => {
          relay.off('error', reject)
          resolve()
        })
      })
    } catch (err) {
      await proxy.close()
      throw err
    }
    if (this.closed) {
      relay.close()
      await proxy.close()
      throw new Error('This confined environment is closed.')
    }
    const proxyUrl = `http://127.0.0.1:${String(SEALED_RELAY_PORT)}`
    this.sealedState = {
      phase: 'sealed',
      proxy,
      relay,
      launch: { socket, dir, socat: sealed.socat, port: SEALED_RELAY_PORT },
      env: clientEnv(proxyUrl, trust),
    }
    // Un proxy qui s'arrête seul laisserait la session sans réseau, en silence : tout ce
    // qu'elle a lancé meurt, et plus rien ne démarre.
    void proxy.closed.then((why) => {
      if (this.closed) return
      this.broken = `the proxy of this sealed session stopped (${why})`
      for (const tracked of this.live) tracked.kill()
    })
  }

  spawn(request: SpawnRequest): Process {
    let group = false
    return deferredProcess(
      this.wrap(request).then((wrapped) => {
        group = wrapped.detached
        const child = this.start(wrapped, request, ['pipe', 'pipe', 'pipe'])
        return child as ChildProcessWithoutNullStreams
      }),
      (child, signal) => {
        if (group && child.pid !== undefined) killQuietly(-child.pid, signal)
        child.kill(signal)
      },
    )
  }

  /** Les terminaux ne sont jamais confinés (D11), et une commande d'agent passe par `spawn`. */
  spawnPty(_request: PtyRequest): PtyProcess {
    throw new Error('A confined environment never runs a pseudo-terminal.')
  }

  async exec(request: ExecRequest): Promise<ExecResult> {
    const wrapped = await this.wrap(request)
    return new Promise((resolve, reject) => {
      // `spawn` plutôt qu'`execFile`, qui ne sait pas détacher : sous seatbelt, la
      // fermeture tue le groupe entier.
      const child = this.start(wrapped, request, ['ignore', 'pipe', 'pipe'])
      const stop = () => {
        if (wrapped.detached && child.pid !== undefined) killQuietly(-child.pid)
        child.kill('SIGKILL')
      }
      // Le plafond d'`execFile` : une commande bavarde ne remplit pas la mémoire du serveur.
      let overflow: Error | null = null
      const collect = (stream: NodeJS.ReadableStream, chunks: Buffer[]) => {
        let size = 0
        stream.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > EXEC_MAX_BUFFER) {
            overflow ??= new Error(`${request.command}: output exceeded ${String(EXEC_MAX_BUFFER)} bytes.`)
            stop()
            return
          }
          chunks.push(chunk)
        })
      }
      const stdout: Buffer[] = []
      const stderr: Buffer[] = []
      collect(child.stdout!, stdout)
      collect(child.stderr!, stderr)
      const timer = setTimeout(stop, request.timeoutMs)
      child.once('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
      child.once('close', (code, signal) => {
        clearTimeout(timer)
        if (overflow) return reject(overflow)
        if (code === null) return reject(new Error(`${request.command} was killed (${signal ?? 'unknown signal'}).`))
        resolve({ stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString(), code })
      })
    })
  }

  /**
   * La chaîne d'outils est celle de l'hôte : le CLI s'y cherche de la même façon. Avec un
   * hôte de runner, par son chemin réel, que son bac à sable rend lisible : un lien comme
   * `agents/bin/claude` vit dans un dossier qu'il ne montre pas.
   */
  resolveBinary(binary: string, managedDir: string): string | null {
    const found = resolveBinary(binary, managedDir)
    if (!found || !this.runnerHost) return found
    const real = (found.startsWith('/') && realPathOf(found)) || found
    this.binaries.add(real)
    return real
  }

  /**
   * Lance l'hôte de runner de la session (#732) dans un bac à sable fait comme ses autres
   * lancements : la portée de la session, son home et son tmp privés, l'environnement
   * nettoyé, et lisibles en plus le Node du serveur, le bundle de l'hôte et les CLI que la
   * session a cherchés. Le réseau est celui de l'hôte (`workspace`) : il joint le serveur
   * sur sa boucle locale.
   *
   * Détaché comme l'hôte de la machine, et pour la même raison : il survit au serveur.
   * Un shell garde srt pour enfant au lieu de s'effacer devant lui : bwrap meurt avec son
   * parent, qui ne doit pas être le serveur. Son spool est dans le tmp privé : l'agent
   * peut l'y lire, mais l'hôte n'est pas de confiance (ADR 0006).
   */
  async launchRunnerHost(key: string, boot: RunnerHostBoot, logDir: string): Promise<number | undefined> {
    const dirs = this.privateDirs()
    const entry = this.hosting?.entry ?? runnerHostEntry()
    const wrapped = await this.wrap({ command: process.execPath, args: [entry], cwd: dirs.home }, [...this.binaries])
    this.hostWrapped = true
    // `systemd-run --user` joint le gestionnaire par ces variables, que le bac à sable
    // ne doit pas voir : le shell les retire avant srt.
    const manager = Object.fromEntries(USER_MANAGER_VARIABLES.flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : [])))
    // `exit` en dernier : sans lui, le shell pourrait s'effacer devant srt (`exec`).
    const script = `unset ${USER_MANAGER_VARIABLES.join(' ')}\n${wrapped.line}\nexit $?`
    return spawnDetached(
      logDir,
      key,
      {
        ...boot,
        spoolDir: join(dirs.tmp, '.solera-runner-host'),
        environment: this.environment,
        // Les `node_modules` du serveur ne sont pas lisibles : le module du bundle, sous Linux.
        ...(process.platform === 'linux' ? { bundledPty: true } : {}),
      },
      { command: '/bin/sh', args: ['-c', script], env: { ...wrapped.env, ...manager }, cwd: dirs.home },
    )
  }

  /** Les dossiers de travail sont montés à leur propre chemin. */
  pathInside(hostPath: string): string {
    return hostPath
  }

  pathOutside(insidePath: string): string {
    return insidePath
  }

  urlOfHost(url: string): string {
    return url
  }

  /** Le bac à sable voit l'hôte à ses propres chemins, home et tmp privés compris. */
  async copyIn(hostPath: string, insidePath: string): Promise<void> {
    if (hostPath !== insidePath) await cp(hostPath, insidePath, { recursive: true })
  }

  async copyOut(insidePath: string, hostPath: string): Promise<void> {
    if (insidePath !== hostPath) await cp(insidePath, hostPath, { recursive: true })
  }

  /**
   * Les pièces jointes d'un message, rendues lisibles : leur dossier mêle celles de tous
   * les projets, il n'est donc pas monté. Chacune est copiée dans le tmp privé, et le
   * chemin que l'agent reçoit est celui de la copie. Une image envoyée en ligne n'a pas
   * besoin de chemin : le serveur la lit sur l'hôte.
   */
  async shareAttachments<T extends SharedAttachment>(
    attachments: T[],
  ): Promise<T[]> {
    return Promise.all(
      attachments.map(async (attachment) => {
        // Une image en ligne est lue par le runner : dans le serveur, à son chemin ; dans
        // l'hôte de la session, sous srt, seulement par une copie dans le tmp privé.
        if (attachment.inlineImage && !this.runnerHost) return attachment
        const target = join(this.privateDirs().tmp, 'solera-attachments', attachment.id, basename(attachment.filename) || 'file')
        await mkdir(dirname(target), { recursive: true })
        await copyFile(attachment.path, target)
        return { ...attachment, path: target }
      }),
    )
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    // L'hôte d'abord : il arrête son runner et tout ce que son agent a lancé.
    const owned = this.runnerHost && this.hosting ? await this.hosting.hosts.detach(this.runnerHost, this) : true
    if (this.hostWrapped) this.backend.done()
    // L'arbre d'abord, tant que les liens de parenté tiennent : un processus sorti de son
    // groupe par `setsid` (seatbelt) en descend encore. Puis les groupes et les lanceurs.
    const roots = [...this.live].map((tracked) => tracked.pid)
    for (const pid of await descendantsOf(roots)) killQuietly(pid)
    for (const tracked of this.live) tracked.kill()
    this.live.clear()
    const state = this.sealedState
    this.sealedState = { phase: 'closed' }
    if (state?.phase === 'sealed') {
      state.relay.close()
      await state.proxy.close()
    }
    await this.masked.close()
    if (this.dirs && owned) await rm(this.dirs.root, { recursive: true, force: true })
    this.dirs = null
    for (const plan of this.plans.values()) await releasePlaceholders(plan.placeholders)
  }

  /** Le moteur du bac à sable, pour Services. */
  get engine(): Backend['name'] {
    return this.backend.name
  }

  /**
   * Les processus que ses lancements ont démarrés sur l'hôte, encore vivants : Services
   * y somme la consommation de tout ce qui en descend.
   */
  pids(): number[] {
    const host = this.runnerHost && this.hosting ? this.hosting.hosts.pid(this.runnerHost) : null
    return [...[...this.live].map((tracked) => tracked.pid), ...(host === null ? [] : [host])]
  }

  /** Le home et le tmp privés sur l'hôte, ce qu'il écrit hors de ses dossiers de travail. */
  get privateRoot(): string | null {
    return this.dirs?.root ?? null
  }

  /** Ce que le bac à sable voit : utile aux tests et au diagnostic. */
  planFor(path: string): ConfinementPlan {
    let plan = this.plans.get(path)
    if (!plan) {
      plan = confinementPlan({
        scope: this.scope,
        path,
        home: this.host.home,
        coveredRoots: this.backend.coveredRoots,
        deniedRoots: this.backend.deniedRoots,
      })
      this.plans.set(path, plan)
    }
    return plan
  }

  /** `executables` : d'autres exécutables que le lancement doit pouvoir lancer à son tour. */
  private async wrap(request: SpawnRequest, executables: readonly string[] = []) {
    if (this.closed) throw new Error('This confined environment is closed.')
    if (this.broken) throw new Error(`This confined environment cannot launch anything: ${this.broken}.`)
    if (this.sealed && !this.sealedState) throw new Error('This sealed environment has not been opened.')
    const state = this.sealedState?.phase === 'sealed' ? this.sealedState : null
    if (this.sealedState?.phase === 'closed') throw new Error('This confined environment is closed.')
    const dirs = this.privateDirs()
    const requestedPath = request.env?.PATH ?? this.host.env.PATH ?? ''
    const plan = this.planFor(requestedPath)
    const env = confinedEnv(request.env, this.host.env, {
      ...plan.env,
      PATH: plan.toolchain.pathEntries.length > 0 ? plan.toolchain.pathEntries.join(':') : '/usr/local/bin:/usr/bin:/bin',
      HOME: dirs.home,
      TMPDIR: dirs.tmp,
      // Après la préparation : tout passe par le proxy de la session, plus par celui de l'hôte.
      ...state?.env,
    })
    // Un jeton changé depuis le scellement (un autre compte) aurait sa passerelle sur un
    // port que la liste figée du proxy ne tient pas, et fermerait celle du premier : le
    // lancement est refusé avant d'y toucher (#746).
    const changed = state ? this.masked.changed(env) : null
    if (changed) {
      throw new EnvironmentUnavailableError(
        this.environment,
        `The ${changed.variable} of this sealed session changed after it was sealed, and its proxy only reaches the gateway of the first one: start a new session.`,
        { code: 'sealed_credential_changed' },
      )
    }
    // Le jeton de compte devient une sentinelle, l'URL d'API celle de sa passerelle (D12).
    let maskedArgs: string[]
    try {
      maskedArgs = await this.masked.apply(env)
    } catch (err) {
      const detail = (err as Error).message
      throw new EnvironmentUnavailableError(this.environment, detail, { code: 'credential_masking_failed', params: { detail } })
    }
    // Le CLI et son interpréteur peuvent vivre hors du `PATH` : dans les données de
    // Solera, ou dans le paquet que le SDK désigne en premier argument.
    const extraReadable = [request.command, request.args[0] ?? '', ...executables]
      .map((path) => executableRoot(path, this.host.home))
      .filter((root): root is string => root !== null)
    // Par son chemin réel : un lien comme `agents/bin/claude` vit dans un dossier que le
    // bac à sable ne montre pas, seule sa cible y est.
    const command = (request.command.startsWith('/') && realPathOf(request.command)) || request.command
    const launch: Launch = { command, args: [...request.args, ...maskedArgs], cwd: request.cwd, env }
    const wrapped = await this.backend.wrap(plan, dirs, launch, extraReadable, state?.launch)
    // Fermé pendant que srt composait la commande : rien ne démarre plus.
    if (this.closed) {
      this.backend.done()
      throw new Error('This confined environment is closed.')
    }
    return { ...wrapped, env }
  }

  /** Lance la commande composée et la suit ; srt est relâché même si le lancement lève. */
  private start(
    wrapped: { command: string; args: string[]; detached: boolean; env: Record<string, string> },
    request: SpawnRequest,
    stdio: StdioOptions,
  ): ChildProcess {
    let child: ChildProcess
    try {
      child = spawnProcess(wrapped.command, wrapped.args, {
        cwd: request.cwd,
        env: wrapped.env,
        signal: request.signal,
        stdio,
        detached: wrapped.detached,
      })
    } catch (err) {
      this.backend.done()
      throw err
    }
    this.track(child, wrapped.detached)
    return child
  }

  private track(child: ChildProcess, group: boolean): void {
    const pid = child.pid
    if (pid === undefined) {
      this.backend.done()
      return
    }
    const tracked: Tracked = {
      pid,
      kill: () => {
        if (group) killQuietly(-pid)
        killQuietly(pid)
      },
    }
    this.live.add(tracked)
    child.once('exit', () => {
      this.backend.done()
      // Sous bwrap, la fin du processus extérieur emporte tout le bac à sable. Sous
      // seatbelt, son groupe peut lui survivre : on le garde jusqu'à la fermeture.
      if (!group) this.live.delete(tracked)
    })
  }

  private privateDirs(): PrivateDirs {
    if (this.dirs) return this.dirs
    sweepStalePrivateDirs()
    if (this.runnerHost) return (this.dirs = this.hostedDirs(this.runnerHost))
    // Le chemin réel : srt compare des chemins réels (`/private/var/…` sous macOS).
    const root = realpathSync(mkdtempSync(join(tmpdir(), `${PRIVATE_PREFIX}${process.pid}-`)))
    const dirs = { root, home: join(root, 'home'), tmp: join(root, 'tmp') }
    mkdirSync(dirs.home, { mode: 0o700 })
    mkdirSync(dirs.tmp, { mode: 0o700 })
    for (const link of this.scope.homeLinks) {
      const at = join(dirs.home, link.path)
      mkdirSync(dirname(at), { recursive: true })
      symlinkSync(link.target, at)
    }
    this.dirs = dirs
    return dirs
  }

  /**
   * Les dossiers privés d'une session à hôte dédié, à un chemin tiré de la clé de l'hôte :
   * ceux qu'un hôte encore vivant utilise, après un redémarrage du serveur, sont repris
   * tels quels. Le tmp est partagé : un chemin qui n'est pas un dossier à nous, privé, est
   * refusé plutôt que suivi.
   */
  private hostedDirs(key: string): PrivateDirs {
    const path = join(tmpdir(), `${HOSTED_PREFIX}${key.replace(/^confined:/u, '').replaceAll(/[^A-Za-z0-9-]/gu, '-')}`)
    mkdirSync(path, { recursive: true, mode: 0o700 })
    const stats = lstatSync(path)
    if (!stats.isDirectory() || (process.getuid && stats.uid !== process.getuid()) || (stats.mode & 0o077) !== 0) {
      throw new Error(`${path} is not a private directory of this user: refusing to use it.`)
    }
    const root = realpathSync(path)
    const dirs = { root, home: join(root, 'home'), tmp: join(root, 'tmp') }
    mkdirSync(dirs.home, { recursive: true, mode: 0o700 })
    mkdirSync(dirs.tmp, { recursive: true, mode: 0o700 })
    for (const link of this.scope.homeLinks) {
      const at = join(dirs.home, link.path)
      if (existsSync(at) || isLink(at)) continue
      mkdirSync(dirname(at), { recursive: true })
      symlinkSync(link.target, at)
    }
    return dirs
  }

}

let swept = false

/**
 * Les dossiers privés laissés par un serveur mort sans fermer ses bacs à sable. Le pid
 * dans le nom les attribue : ceux d'une autre instance vivante ne sont pas touchés.
 */
function sweepStalePrivateDirs(): void {
  if (swept) return
  swept = true
  let names: string[]
  try {
    names = readdirSync(tmpdir())
  } catch {
    return
  }
  for (const name of names) {
    const pid = Number(/^solera-confined-(\d+)-/u.exec(name)?.[1])
    if (!pid || pid === process.pid || alive(pid)) continue
    try {
      rmSync(join(tmpdir(), name), { recursive: true, force: true })
    } catch {
      // Un autre utilisateur, ou déjà parti.
    }
  }
}

/** Un lien, même cassé. */
function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch {
    return false
  }
}

/** Ce qu'`exec` garde de chaque flux, comme le `maxBuffer` d'`execFile`. */
const EXEC_MAX_BUFFER = 1024 * 1024

function killQuietly(pid: number, signal: NodeJS.Signals = 'SIGKILL'): void {
  try {
    process.kill(pid, signal)
  } catch {
    // Déjà mort.
  }
}

/**
 * Tous les descendants vivants de `roots`, d'après la table des processus (`ps`, sous
 * Linux comme sous macOS). Un processus orphelin, rattaché à `init` ou à `launchd`, n'en
 * est plus un : c'est la limite S8 de seatbelt. Vide si `ps` manque.
 */
export async function descendantsOf(roots: readonly number[]): Promise<number[]> {
  if (roots.length === 0) return []
  const table = await new Promise<string>((resolve) => {
    execFile('ps', ['-A', '-o', 'pid=,ppid='], { maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => resolve(err ? '' : String(stdout)))
  })
  const children = new Map<number, number[]>()
  for (const line of table.split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/u).map(Number)
    if (!pid || ppid === undefined || Number.isNaN(ppid)) continue
    children.set(ppid, [...(children.get(ppid) ?? []), pid])
  }
  const found: number[] = []
  const queue = [...roots]
  const seen = new Set(roots)
  while (queue.length > 0) {
    for (const child of children.get(queue.shift()!) ?? []) {
      if (seen.has(child)) continue
      seen.add(child)
      found.push(child)
      queue.push(child)
    }
  }
  return found
}

/** Le processus vit-il ? Un processus d'un autre utilisateur compte. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}
