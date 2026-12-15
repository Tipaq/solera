import { execFile, spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { resolveBinary } from '../../agents/cli-binary.js'
import { launchOf } from '../../agents/launch.js'

const run = promisify(execFile)

/** La version de `@devcontainers/cli` que Solera installe quand le poste n'en a pas. */
const DEVCONTAINER_CLI = { package: '@devcontainers/cli', version: '0.90.0' }

/** Un `up` qui construit une image peut durer : au-delà, on le dit perdu. */
const UP_TIMEOUT_MS = 30 * 60 * 1000
const INSTALL_TIMEOUT_MS = 10 * 60 * 1000
const DOCKER_TIMEOUT_MS = 30_000

/** Où est la configuration d'un dev container dans un dossier, s'il en a une. */
export function devcontainerConfigOf(workspace: string): string | null {
  for (const candidate of [join(workspace, '.devcontainer', 'devcontainer.json'), join(workspace, '.devcontainer.json')]) {
    // Un fichier : un confinement ouvert pose un dossier vide à la place d'un `.devcontainer.json` absent.
    if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate
  }
  return null
}

/** Les fichiers docker-compose d'une configuration, en chemins absolus. */
export function composeFilesOf(configuration: unknown, configPath: string): string[] {
  const value = (configuration as { dockerComposeFile?: unknown } | null)?.dockerComposeFile
  const files = typeof value === 'string' ? [value] : Array.isArray(value) ? value.filter((file) => typeof file === 'string') : []
  return files.map((file) => (isAbsolute(file) ? file : resolve(dirname(configPath), file)))
}

/** Un montage tel que `devcontainer up --mount` l'accepte : ni lecture seule ni options. */
export interface Mount {
  source: string
  target: string
}

/** Ce que `devcontainer up` rend sur sa dernière ligne, quand il réussit. */
export interface UpResult {
  containerId: string
  remoteUser: string
  remoteWorkspaceFolder: string
}

/** Un conteneur tel que `docker inspect` le décrit, réduit à ce que Solera lit. */
export interface ContainerInfo {
  id: string
  running: boolean
  /** Les destinations de ses montages, vues du conteneur. */
  mountTargets: string[]
}

/** Ce que `describe` lit d'un conteneur. */
export interface ContainerDescription {
  image: string
  env: Record<string, string>
  networkMode: string
  networks: string[]
  /** L'adresse IPv4 du conteneur sur chacun de ses réseaux. */
  addresses: Record<string, string>
  privileged: boolean
  /** Les capacités ajoutées (`--cap-add`), telles que Docker les écrit. */
  capAdd: string[]
  mounts: Array<{ Type?: string; Source?: string; Destination?: string }>
  labels: Record<string, string>
}

interface InspectedContainer {
  Config?: { Image?: string; Env?: string[] | null; Labels?: Record<string, string> | null }
  HostConfig?: { NetworkMode?: string; Privileged?: boolean; CapAdd?: string[] | null }
  NetworkSettings?: { Networks?: Record<string, { IPAddress?: string } | null> | null }
  Mounts?: Array<{ Type?: string; Source?: string; Destination?: string }> | null
}

function containerDescriptionOf(inspected: InspectedContainer): ContainerDescription {
  const env: Record<string, string> = {}
  for (const entry of inspected.Config?.Env ?? []) {
    const at = entry.indexOf('=')
    if (at > 0) env[entry.slice(0, at)] = entry.slice(at + 1)
  }
  return {
    image: inspected.Config?.Image ?? '',
    env,
    networkMode: inspected.HostConfig?.NetworkMode ?? '',
    networks: Object.keys(inspected.NetworkSettings?.Networks ?? {}),
    addresses: Object.fromEntries(
      Object.entries(inspected.NetworkSettings?.Networks ?? {})
        .map(([name, network]) => [name, network?.IPAddress ?? ''])
        .filter(([, address]) => address),
    ),
    privileged: inspected.HostConfig?.Privileged ?? false,
    capAdd: inspected.HostConfig?.CapAdd ?? [],
    mounts: inspected.Mounts ?? [],
    labels: inspected.Config?.Labels ?? {},
  }
}

/** Docker ou le CLI `devcontainer` manque : on dit quoi installer. */
class ToolMissingError extends Error {
  constructor(
    readonly tool: 'docker' | 'devcontainer',
    message: string,
  ) {
    super(message)
    this.name = 'ToolMissingError'
  }
}

/**
 * Les deux outils que le fournisseur `devcontainer` pilote : le CLI officiel
 * `@devcontainers/cli` pour démarrer le conteneur selon le `devcontainer.json` du dépôt,
 * qu'on lit sans jamais l'écrire, et `docker` pour y lancer des processus.
 *
 * Le CLI officiel est cherché comme un CLI d'agent : dans le préfixe npm de Solera,
 * puis dans le PATH. Absent, Solera l'installe dans son préfixe.
 */
export class DevcontainerTools {
  private installing: Promise<string> | null = null

  constructor(private readonly managedDir: string) {}

  docker(): string {
    const docker = resolveBinary('docker')
    if (!docker) {
      throw new ToolMissingError(
        'docker',
        'Docker is not installed or not on the PATH of the Solera server. Install Docker (Docker Desktop on macOS and Windows, with WSL integration enabled for this distribution under WSL), then retry.',
      )
    }
    return docker
  }

  /** Le CLI `devcontainer`, installé dans le préfixe de Solera au premier besoin. */
  async devcontainer(): Promise<string> {
    const found = resolveBinary('devcontainer', this.managedDir)
    if (found) return found
    this.installing ??= this.install().finally(() => {
      this.installing = null
    })
    return this.installing
  }

  /** Docker répond-il ? Un client sans moteur (Docker Desktop éteint) ne suffit pas. */
  async assertDockerRunning(): Promise<void> {
    const docker = this.docker()
    try {
      await run(docker, ['version', '--format', '{{.Server.Version}}'], { timeout: DOCKER_TIMEOUT_MS, windowsHide: true })
    } catch (err) {
      const detail = (err as { stderr?: string }).stderr?.trim() || (err as Error).message
      // Le groupe `docker` ne vaut que pour les processus lancés après l'ajout : sous WSL,
      // il faut `wsl --shutdown` pour que le service de Solera le reçoive.
      if (/permission denied/i.test(detail)) {
        throw new ToolMissingError(
          'docker',
          `The Solera server may not use Docker: add its user to the docker group, then restart the server (under WSL, run \`wsl --shutdown\` from Windows first). (${detail})`,
        )
      }
      throw new ToolMissingError('docker', `Docker is installed but its engine does not answer: start Docker, then retry. (${detail})`)
    }
  }

  /**
   * Démarre le dev container du dossier, ou réutilise celui qui tourne déjà pour lui,
   * y compris celui de VS Code : le CLI le retrouve par son label
   * `devcontainer.local_folder`. Les montages ne s'appliquent qu'à un conteneur créé ici.
   * Chaque ligne du journal passe par `onLog` pendant le démarrage. `rebuild` supprime
   * le conteneur existant et en crée un neuf, son image reconstruite d'après le `devcontainer.json`.
   * `config` : un `devcontainer.json` hors du dossier, celui que Solera garde pour un projet (#143).
   */
  async up(workspace: string, mounts: Mount[], onLog: (line: string) => void, rebuild = false, config?: string): Promise<UpResult> {
    return this.runUp(
      [
        '--workspace-folder',
        workspace,
        ...configArgs(config),
        ...mounts.flatMap((mount) => ['--mount', `type=bind,source=${mount.source},target=${mount.target}`]),
        ...(rebuild ? ['--remove-existing-container'] : []),
      ],
      onLog,
    )
  }

  /**
   * Crée le conteneur d'une session confinée (#145) d'après `overrideConfig`, un
   * `devcontainer.json` écrit par Solera qui remplace celui du projet. `idLabel` le
   * distingue de tout autre conteneur du même dossier ; la racine git n'est pas montée,
   * les montages de la configuration disent tout ce qu'il voit.
   */
  upEphemeral(workspace: string, overrideConfig: string, idLabel: string, onLog: (line: string) => void): Promise<UpResult> {
    return this.runUp(
      [
        '--workspace-folder',
        workspace,
        '--override-config',
        overrideConfig,
        '--id-label',
        idLabel,
        '--mount-workspace-git-root=false',
      ],
      onLog,
    )
  }

  private async runUp(upArgs: string[], onLog: (line: string) => void): Promise<UpResult> {
    const launch = await this.cli()
    const args = [...launch.args, 'up', ...upArgs, '--docker-path', this.docker()]
    return new Promise((resolve, reject) => {
      const child = spawn(launch.command, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: UP_TIMEOUT_MS })
      let stdout = ''
      let pending = ''
      const tail: string[] = []
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk
      })
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk: string) => {
        pending += chunk
        const lines = pending.split(/\r?\n/)
        pending = lines.pop() ?? ''
        for (const line of lines) {
          if (!line.trim()) continue
          tail.push(line)
          if (tail.length > 40) tail.shift()
          onLog(line)
        }
      })
      child.on('error', reject)
      child.on('close', (code) => {
        if (pending.trim()) tail.push(pending)
        const result = parseUpResult(stdout)
        if (code === 0 && result && 'containerId' in result) return resolve(result)
        const message = result && 'message' in result ? result.message : `devcontainer up exited with code ${code ?? '?'}`
        reject(new Error(`${message}\n${tail.slice(-15).join('\n')}`.trim()))
      })
    })
  }

  /**
   * Ce que Solera lit du `devcontainer.json` : où il monte le dossier du projet (un
   * montage de Solera au même chemin ferait doublon, ce que Docker refuse), et sa
   * configuration, pour ses ports.
   */
  async readConfiguration(workspace: string, config?: string): Promise<{ workspaceFolder: string | null; configuration: unknown }> {
    const launch = await this.cli()
    try {
      const { stdout } = await run(
        launch.command,
        [
          ...launch.args,
          'read-configuration',
          '--workspace-folder',
          workspace,
          ...configArgs(config),
          '--docker-path',
          this.docker(),
        ],
        { timeout: DOCKER_TIMEOUT_MS * 2, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      )
      const parsed = JSON.parse(stdout.trim().split('\n').pop() ?? '{}') as {
        workspace?: { workspaceFolder?: unknown }
        configuration?: unknown
      }
      return {
        workspaceFolder: typeof parsed.workspace?.workspaceFolder === 'string' ? parsed.workspace.workspaceFolder : null,
        configuration: parsed.configuration ?? null,
      }
    } catch (err) {
      const detail = (err as { stderr?: string }).stderr?.trim() || (err as Error).message
      throw new Error(`The devcontainer.json of ${workspace} cannot be read: ${detail}`)
    }
  }

  /**
   * L'adresse de l'hôte vue du conteneur : `host.docker.internal` sous Docker Desktop
   * (macOS, Windows, WSL), sous Linux natif la passerelle du réseau du conteneur, ou la
   * boucle locale s'il partage le réseau de l'hôte. Null quand il n'en voit aucune.
   */
  async hostAddress(containerId: string): Promise<string | null> {
    const docker = this.docker()
    if (await this.dockerDesktop()) return 'host.docker.internal'
    const network = await run(
      docker,
      ['inspect', '--format', '{{.HostConfig.NetworkMode}}|{{range .NetworkSettings.Networks}}{{.Gateway}},{{.IPv6Gateway}} {{end}}', containerId],
      { timeout: DOCKER_TIMEOUT_MS, windowsHide: true },
    )
    return hostAddressOf(network.stdout)
  }

  /**
   * Si le conteneur joint `url`, depuis l'intérieur : par `/dev/tcp` de bash, curl ou
   * wget, le premier qu'il a. Null quand il n'a aucun des trois, ou que la sonde n'a pas
   * pu se jouer : on ne sait pas.
   */
  async reaches(containerId: string, url: string): Promise<boolean | null> {
    const { hostname, port, protocol } = new URL(url)
    const host = hostname.replace(/^\[|\]$/g, '')
    const target = port || (protocol === 'https:' ? '443' : '80')
    try {
      await run(this.docker(), ['exec', '-u', 'root', containerId, '/bin/sh', '-c', REACH_PROBE, 'probe', host, target, url], {
        timeout: DOCKER_TIMEOUT_MS,
        windowsHide: true,
      })
      return true
    } catch (err) {
      const { code, killed } = err as { code?: unknown; killed?: boolean }
      if (killed || code === 4) return false
      return null
    }
  }

  async inspect(containerId: string): Promise<ContainerInfo | null> {
    try {
      const { stdout } = await run(
        this.docker(),
        ['inspect', '--format', '{{.Id}}\t{{.State.Running}}\t{{range .Mounts}}{{.Destination}}\n{{end}}', containerId],
        { timeout: DOCKER_TIMEOUT_MS, windowsHide: true },
      )
      const [head = '', ...rest] = stdout.split('\n')
      const [id = containerId, running, firstMount = ''] = head.split('\t')
      return {
        id,
        running: running === 'true',
        mountTargets: [firstMount, ...rest].map((line) => line.trim()).filter(Boolean),
      }
    } catch {
      return null
    }
  }

  /**
   * Ce que le conteneur d'une session confinée reprend de celui du projet : son image,
   * son environnement, son réseau et, sous docker-compose, son projet. Null s'il a
   * disparu.
   */
  async describe(containerId: string): Promise<ContainerDescription | null> {
    try {
      const { stdout } = await run(this.docker(), ['inspect', '--format', '{{json .}}', containerId], {
        timeout: DOCKER_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
      })
      return containerDescriptionOf(JSON.parse(stdout) as InspectedContainer)
    } catch {
      return null
    }
  }

  /** Lance `docker compose` sur un projet, et rend sa sortie. */
  async compose(args: string[], timeoutMs = UP_TIMEOUT_MS): Promise<string> {
    try {
      const { stdout } = await run(this.docker(), ['compose', ...args], {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      })
      return stdout
    } catch (err) {
      const detail = (err as { stderr?: string }).stderr?.trim() || (err as Error).message
      throw new Error(`docker compose ${args.find((arg) => !arg.startsWith('-') && !arg.includes('/')) ?? ''} failed: ${detail}`)
    }
  }

  /**
   * Supprime tout ce qui porte ces labels : conteneurs, puis réseaux et volumes. Ce qu'un
   * autre tient encore reste ; ne lève pas.
   */
  async removeLabelled(...labels: string[]): Promise<void> {
    const filters = labels.flatMap((label) => ['--filter', `label=${label}`])
    const docker = this.docker()
    const list = async (args: string[]) =>
      (await run(docker, args, { timeout: DOCKER_TIMEOUT_MS, windowsHide: true }).catch(() => ({ stdout: '' }))).stdout
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
    const containers = await list(['ps', '-aq', ...filters])
    if (containers.length > 0) {
      await run(docker, ['rm', '-f', '-v', ...containers], { timeout: DOCKER_TIMEOUT_MS * 2, windowsHide: true }).catch(() => undefined)
    }
    const networks = await list(['network', 'ls', '-q', ...filters])
    if (networks.length > 0) {
      await run(docker, ['network', 'rm', ...networks], { timeout: DOCKER_TIMEOUT_MS, windowsHide: true }).catch(() => undefined)
    }
    const volumes = await list(['volume', 'ls', '-q', ...filters])
    if (volumes.length > 0) {
      await run(docker, ['volume', 'rm', ...volumes], { timeout: DOCKER_TIMEOUT_MS, windowsHide: true }).catch(() => undefined)
    }
  }

  /** Docker Desktop (macOS, Windows, WSL), dont les conteneurs tournent dans une VM à part. */
  async dockerDesktop(): Promise<boolean> {
    const info = await run(this.docker(), ['info', '--format', '{{.OperatingSystem}}'], { timeout: DOCKER_TIMEOUT_MS, windowsHide: true })
    return /docker desktop/i.test(info.stdout)
  }

  /**
   * Crée un réseau `--internal` (#740) : ni route vers l'extérieur, ni NAT ; seule la
   * passerelle, l'adresse de l'hôte sur ce réseau, reste joignable. Rend cette passerelle.
   */
  async createInternalNetwork(name: string, labels: string[]): Promise<string> {
    const docker = this.docker()
    try {
      await run(docker, ['network', 'create', '--internal', ...labels.flatMap((label) => ['--label', label]), name], {
        timeout: DOCKER_TIMEOUT_MS,
        windowsHide: true,
      })
      const { stdout } = await run(docker, ['network', 'inspect', '--format', '{{range .IPAM.Config}}{{.Gateway}} {{end}}', name], {
        timeout: DOCKER_TIMEOUT_MS,
        windowsHide: true,
      })
      const gateway = internalGatewayOf(stdout)
      if (!gateway) throw new Error(`the network ${name} has no IPv4 gateway`)
      return gateway
    } catch (err) {
      const detail = (err as { stderr?: string }).stderr?.trim() || (err as Error).message
      throw new Error(`docker network create failed: ${detail}`)
    }
  }

  /** Branche un conteneur sur un réseau, joignable par ces noms. */
  async connectNetwork(network: string, containerId: string, aliases: string[] = []): Promise<void> {
    await run(this.docker(), ['network', 'connect', ...aliases.flatMap((alias) => ['--alias', alias]), network, containerId], {
      timeout: DOCKER_TIMEOUT_MS,
      windowsHide: true,
    })
  }

  /** Débranche un conteneur d'un réseau. */
  async disconnectNetwork(network: string, containerId: string): Promise<void> {
    await run(this.docker(), ['network', 'disconnect', '--force', network, containerId], { timeout: DOCKER_TIMEOUT_MS, windowsHide: true })
  }

  /** Les valeurs d'un label sur les réseaux qui le portent, avec leur id. */
  async labelledNetworks(label: string, valueOf: string): Promise<Array<{ id: string; value: string }>> {
    const { stdout } = await run(
      this.docker(),
      ['network', 'ls', '--filter', `label=${label}`, '--format', `{{.ID}}\t{{.Label "${valueOf}"}}`],
      { timeout: DOCKER_TIMEOUT_MS, windowsHide: true },
    ).catch(() => ({ stdout: '' }))
    return stdout
      .split('\n')
      .map((line) => line.split('\t'))
      .filter(([id]) => id?.trim())
      .map(([id = '', value = '']) => ({ id: id.trim(), value: value.trim() }))
  }

  /** Les valeurs d'un label sur les conteneurs qui le portent, avec leur id. */
  async labelled(label: string, valueOf: string): Promise<Array<{ id: string; value: string }>> {
    const { stdout } = await run(
      this.docker(),
      ['ps', '-a', '--filter', `label=${label}`, '--format', `{{.ID}}\t{{.Label "${valueOf}"}}`],
      { timeout: DOCKER_TIMEOUT_MS, windowsHide: true },
    ).catch(() => ({ stdout: '' }))
    return stdout
      .split('\n')
      .map((line) => line.split('\t'))
      .filter(([id]) => id?.trim())
      .map(([id = '', value = '']) => ({ id: id.trim(), value: value.trim() }))
  }

  /** Joue une commande dans le conteneur, en root ou sous un utilisateur, et rend sa sortie. */
  async execIn(containerId: string, args: string[], user?: string): Promise<string> {
    const { stdout } = await run(
      this.docker(),
      ['exec', ...(user ? ['-u', user] : []), containerId, ...args],
      { timeout: DOCKER_TIMEOUT_MS, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
    )
    return stdout
  }

  /**
   * Comment lancer le CLI `devcontainer`. C'est un script Node : sous Windows son lanceur
   * `.cmd` se déplie, ailleurs on le passe au Node de ce serveur, le PATH d'un service
   * n'ayant pas forcément le sien.
   */
  private async cli(): Promise<{ command: string; args: string[] }> {
    const cli = await this.devcontainer()
    return process.platform === 'win32' ? launchOf(cli) : { command: process.execPath, args: [cli] }
  }

  private async install(): Promise<string> {
    const npm = resolveBinary('npm')
    if (!npm) {
      throw new ToolMissingError(
        'devcontainer',
        `The devcontainer CLI is missing and npm is not available to install it: run \`npm install -g ${DEVCONTAINER_CLI.package}\` on the Solera server.`,
      )
    }
    await mkdir(this.managedDir, { recursive: true })
    const launch = launchOf(npm)
    try {
      await run(
        launch.command,
        [
          ...launch.args,
          'install',
          '-g',
          '--prefix',
          this.managedDir,
          '--no-fund',
          '--no-audit',
          `${DEVCONTAINER_CLI.package}@${DEVCONTAINER_CLI.version}`,
        ],
        { timeout: INSTALL_TIMEOUT_MS, windowsHide: true },
      )
    } catch (err) {
      const detail = (err as { stderr?: string }).stderr?.trim() || (err as Error).message
      throw new ToolMissingError(
        'devcontainer',
        `Installing ${DEVCONTAINER_CLI.package} failed: ${detail}. Install it yourself with \`npm install -g ${DEVCONTAINER_CLI.package}\`.`,
      )
    }
    const installed = resolveBinary('devcontainer', this.managedDir)
    if (!installed) throw new ToolMissingError('devcontainer', `${DEVCONTAINER_CLI.package} was installed but cannot be found.`)
    return installed
  }
}

function configArgs(config: string | undefined): string[] {
  return config ? ['--config', config] : []
}

/**
 * L'hôte vu du conteneur, d'après `docker inspect` (`mode|passerelle4,passerelle6 …`) :
 * la boucle locale sur le réseau de l'hôte, sinon la première passerelle IPv4, sinon la
 * première IPv6. Null sans réseau (`none`) ou sur celui d'un autre conteneur.
 */
export function hostAddressOf(inspected: string): string | null {
  const [mode = '', networks = ''] = inspected.trim().split('|')
  if (mode === 'host') return '127.0.0.1'
  const pairs = networks.split(/\s+/).filter(Boolean).map((pair) => pair.split(','))
  return pairs.map(([v4]) => v4).find(Boolean) ?? pairs.map(([, v6]) => v6).find(Boolean) ?? null
}

/** La passerelle IPv4 d'un réseau, d'après `docker network inspect` (`passerelle passerelle …`). */
export function internalGatewayOf(inspected: string): string | null {
  return inspected.split(/\s+/).find((gateway) => /^\d+\.\d+\.\d+\.\d+$/.test(gateway)) ?? null
}

/**
 * La sonde de `reaches`, en sh : 0 joint, 4 pas joint, 3 aucun outil pour le dire (le
 * CLI docker garde 1 et 125-127 pour ses propres erreurs). Chaque outil présent a sa
 * chance, un bash sans `/dev/tcp` ne suffisant pas à conclure. Toute réponse HTTP
 * compte, même une erreur : c'est la connexion qu'on éprouve.
 */
const REACH_PROBE = `
host=$1 port=$2 url=$3 tried=
limit() { if command -v timeout >/dev/null 2>&1; then timeout 5 "$@"; else "$@"; fi; }
if command -v bash >/dev/null 2>&1; then
  tried=1
  limit bash -c 'exec 3<>"/dev/tcp/$0/$1"' "$host" "$port" 2>/dev/null && exit 0
fi
if command -v curl >/dev/null 2>&1; then
  tried=1
  curl -sk -o /dev/null --max-time 5 "$url"
  case $? in 6|7|28) ;; *) exit 0;; esac
fi
if command -v wget >/dev/null 2>&1; then
  tried=1
  limit wget -S -O /dev/null -T 5 "$url" 2>&1 | grep -q 'HTTP/' && exit 0
fi
[ -n "$tried" ] && exit 4
exit 3
`

/** La dernière ligne JSON de `devcontainer up` : son verdict. */
export function parseUpResult(
  stdout: string,
): UpResult | { outcome: 'error'; message: string } | null {
  const lines = stdout.split('\n').map((line) => line.trim()).filter((line) => line.startsWith('{'))
  const last = lines.at(-1)
  if (!last) return null
  try {
    const parsed = JSON.parse(last) as Record<string, unknown>
    if (parsed.outcome === 'success' && typeof parsed.containerId === 'string') {
      return {
        containerId: parsed.containerId,
        remoteUser: typeof parsed.remoteUser === 'string' ? parsed.remoteUser : 'root',
        remoteWorkspaceFolder: typeof parsed.remoteWorkspaceFolder === 'string' ? parsed.remoteWorkspaceFolder : '/',
      }
    }
    const message = [parsed.message, parsed.description].filter((part) => typeof part === 'string').join(': ')
    return { outcome: 'error', message: message || 'devcontainer up failed' }
  } catch {
    return null
  }
}
