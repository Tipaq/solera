import { createServer, type AddressInfo } from 'node:net'
import { posix } from 'node:path'
import type { SpawnRequest } from '../provider.js'
import { findRelay, relaySocket, type RelayLauncher } from './ports.js'

/** Le dev container d'un projet, une fois démarré : ce qu'il faut pour y lancer un processus. */

/** Les noms de la boucle locale, tels qu'une adresse d'écoute ou une URL les écrivent. */
export const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '::1', '[::1]']

export interface RunningContainer {
  id: string
  /** L'utilisateur sous lequel le `devcontainer.json` fait travailler (`remoteUser`). */
  user: string
  /** Le shell de connexion de cet utilisateur dans le conteneur. */
  loginShell: string
  /** Le dossier du projet sur l'hôte, et là où le `devcontainer.json` le monte. */
  workspace: string
  remoteWorkspaceFolder: string
  /**
   * Le conteneur a les montages de Solera : il l'a créé lui-même. Faux pour un conteneur
   * que VS Code a démarré avant lui : on y ouvre des terminaux, pas de session d'agent.
   */
  solerasMounts: boolean
  /**
   * L'environnement de l'utilisateur dans le conteneur, tel que `devcontainer exec` le
   * compose (`remoteEnv`, `userEnvProbe`) : le PATH d'un nvm ou d'un sdkman y est.
   */
  env: Record<string, string>
  /** Le CLI de chaque agent dans le conteneur, par nom de binaire. */
  agents: Map<string, string>
  /** L'hôte vu du conteneur : `host.docker.internal`, la passerelle sous Linux, ou `127.0.0.1` sur le réseau de l'hôte. */
  hostAddress: string
  /**
   * Où son hôte de runner se connecte, vu du conteneur, quand ce n'est pas l'adresse de
   * son MCP : celui d'un conteneur `sealed`, l'écoute des hôtes à la passerelle de son
   * réseau interne, la seule connexion qui survit à la coupure (#740).
   */
  runnerUrl?: string
}

/**
 * Les variables qui décrivent l'hôte et non ce que Solera ajoute : le conteneur garde
 * les siennes. Le reste de ce qui diffère de l'environnement du serveur (jetons, homes de
 * compte, origine des processus) traverse.
 */
const HOST_ONLY = new Set([
  'PATH',
  // Le PATH de Windows, que Solera complète pour un terminal : Linux distingue la casse.
  'Path',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'PWD',
  'OLDPWD',
  'SHLVL',
  'HOSTNAME',
  '_',
])

/** Les shells de l'hôte qu'un terminal ou une action demande : remplacés par celui du conteneur. */
const SHELLS = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh'])

/**
 * Ce que Solera ajoute à l'environnement du serveur pour un lancement, sans ce qui ne
 * vaut que pour l'hôte : ce qui traverse vers un conteneur. Partagé avec le fournisseur
 * « pod » (ADR 0002).
 */
export function passedEnv(env: NodeJS.ProcessEnv | undefined, host: NodeJS.ProcessEnv): Record<string, string> {
  if (!env) return {}
  const passed: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || HOST_ONLY.has(key) || key.startsWith('DOCKER_')) continue
    if (host[key] === value) continue
    passed[key] = value
  }
  return passed
}

/**
 * Avec les montages de Solera, les dossiers de travail sont au même chemin que sur
 * l'hôte. Sans eux, seul le dossier du projet existe, là où le `devcontainer.json` le
 * monte.
 */
export function containerPathInside(container: RunningContainer, hostPath: string): string {
  if (container.solerasMounts) return hostPath
  return moved(hostPath, container.workspace, container.remoteWorkspaceFolder)
}

export function containerPathOutside(container: RunningContainer, insidePath: string): string {
  if (!posix.isAbsolute(insidePath) || container.solerasMounts) return insidePath
  return moved(insidePath, container.remoteWorkspaceFolder, container.workspace)
}

/** La boucle locale de l'hôte devient l'hôte vu du conteneur. */
export function containerUrlOfHost(container: Pick<RunningContainer, 'hostAddress'>, url: string): string {
  const parsed = new URL(url)
  const address = container.hostAddress
  // Sur le réseau de l'hôte, sa boucle locale est aussi celle du conteneur.
  if (!LOOPBACK_HOSTS.includes(parsed.hostname) || LOOPBACK_HOSTS.includes(address)) return url
  parsed.hostname = address.includes(':') ? `[${address}]` : address
  return parsed.toString().replace(/\/$/, '')
}

/**
 * Un serveur de la boucle locale du conteneur, relayé sur celle de l'hôte : sous
 * Docker Desktop, l'adresse du conteneur n'est pas joignable de l'hôte, et le CLI
 * n'écoute de toute façon que sur sa boucle locale (#152). Chaque connexion lance un
 * relais par `launch`, l'hôte de runner du conteneur, comme les ports du projet
 * (`PortForwarder`).
 */
export async function containerUrlFromHost(
  docker: string,
  container: Pick<RunningContainer, 'id' | 'hostAddress'>,
  url: string,
  launch: RelayLauncher,
): Promise<{ url: string; close(): void }> {
  const parsed = new URL(url)
  const identity = { url, close: () => undefined }
  // Sur le réseau de l'hôte, sa boucle locale est aussi celle du conteneur.
  if (!LOOPBACK_HOSTS.includes(parsed.hostname) || LOOPBACK_HOSTS.includes(container.hostAddress)) return identity
  const relay = await findRelay(docker, container.id)
  if (!relay) {
    throw new Error(`The dev container has no tool to relay ${url} to the host: install one of socat, python3, node, bash or nc in its image.`)
  }
  const address = parsed.hostname.replace(/^\[|\]$/g, '')
  const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80))
  const server = createServer((socket) => {
    socket.pause()
    relaySocket(socket, launch, relay, address === 'localhost' ? '127.0.0.1' : address, port)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  parsed.hostname = '127.0.0.1'
  parsed.port = String((server.address() as AddressInfo).port)
  return { url: parsed.toString().replace(/\/$/, ''), close: () => server.close() }
}

/** Un shell de l'hôte devient le shell de connexion du conteneur ; un CLI apporté par Solera reste lui-même. */
function containerCommand(command: string, container: Pick<RunningContainer, 'loginShell' | 'agents'>): string {
  return SHELLS.has(binaryName(command)) && !container.agents.has(binaryName(command)) ? container.loginShell : command
}

/** Une commande de l'hôte, dite dans les termes du conteneur. */
export function containerCommandLine(
  request: Pick<SpawnRequest, 'command' | 'args'>,
  tty: boolean,
  container: Pick<RunningContainer, 'loginShell' | 'agents'>,
): string[] {
  const command = containerCommand(request.command, container)
  // Un terminal vide : le shell de connexion, qui charge le profil du conteneur.
  if (command === container.loginShell && request.args.length === 0 && tty) return [command, '-l']
  return [command, ...request.args]
}

/** Un chemin sous `from`, rendu sous `to` ; tel quel hors de `from`. */
function moved(path: string, from: string, to: string): string {
  const relative = posix.relative(from, path)
  if (relative.startsWith('..') || posix.isAbsolute(relative)) return path
  return posix.join(to, relative)
}

/** `claude`, `/usr/bin/zsh`, `C:\…\codex.cmd` → `claude`, `zsh`, `codex`. */
export function binaryName(command: string): string {
  const base = command.split(/[\\/]/).pop() ?? command
  return base.replace(/\.(cmd|bat|exe)$/i, '')
}
