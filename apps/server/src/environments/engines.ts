import { release } from 'node:os'
import type { AgentKind, EngineGuarantees, IsolationProfile, Toolchain } from '@solera/protocol'
import type { Unavailable } from './confined/backend.js'

/**
 * Les moteurs qui savent lancer une session, et ce que chacun garantit (D2 du plan de
 * mise en production). Le serveur choisit le moteur d'une session (`resolve`) ;
 * l'utilisateur ne choisit que sa chaîne d'outils et son profil d'isolation.
 *
 * La liste est dans l'ordre de préférence : pour une demande, le premier moteur qui
 * tient le profil et qui tourne ici l'emporte. Un processus nu passe donc avant bwrap
 * pour une session `open`.
 */

export type EngineId =
  | 'process'
  | 'bwrap'
  | 'seatbelt'
  | 'pod-machine'
  | 'docker-project'
  | 'docker-session'
  | 'pod-project'
  | 'pod-session'

/**
 * Le module qui porte un moteur (D7) : le découpage en modules activés par config viendra
 * avec #411 ; d'ici là, un serveur les a tous.
 */
export type EngineModule = 'core' | 'native-confinement' | 'docker' | 'kubernetes'

export const ALL_ENGINE_MODULES: ReadonlySet<EngineModule> = new Set(['core', 'native-confinement', 'docker', 'kubernetes'])

/** Le système sur lequel tourne le serveur. WSL compte à part : ses moteurs sont ceux de Linux, mais pas ses refus. */
export type ResolverOs = 'linux' | 'wsl' | 'macos' | 'windows'

/** Ce que le résolveur sait du serveur et du projet ; une sonde coûteuse n'est jouée qu'au besoin. */
export interface PlatformFacts {
  os: ResolverOs
  /** Dans un cluster Kubernetes : `confinesHost`, Solera connaît sa propre image et isole la machine dans un pod. Null ailleurs. */
  cluster: { confinesHost: boolean } | null
  /** Le projet a un `devcontainer.json`, le sien ou celui que Solera garde, que ce serveur saurait démarrer. */
  devcontainer: boolean
  /** Le confinement natif (bwrap, seatbelt) démarre-t-il ? Null : oui ; sinon pourquoi. */
  nativeConfinement(): Unavailable | null
}

export interface ResolveRequest {
  toolchain: Toolchain
  profile: IsolationProfile
  /** Le CLI de la session ; null pour un terminal ou la liste des choix d'un projet. */
  agent: AgentKind | null
  modules: ReadonlySet<EngineModule>
}

/** Pourquoi une session ne démarre pas : un code que l'interface traduit, ses paramètres, et un message en clair. */
export interface Refusal {
  code: string
  message: string
  params?: Record<string, string>
}

export interface Engine {
  id: EngineId
  /** Change quand ce que fait le moteur change : une conversation garde la version qui l'a lancée (D3). */
  version: number
  toolchain: Toolchain
  module: EngineModule
  guarantees: EngineGuarantees
  /** Le serveur doit démarrer quelque chose (`Environments.prepare`) avant d'y lancer une session. */
  prepares: boolean
  /** Le moteur existe-t-il sur cette plateforme ? */
  runsOn(platform: PlatformFacts): boolean
  /** Ce qui l'empêche, ici, de lancer cette session ; null s'il le peut. */
  refuse(request: ResolveRequest, platform: PlatformFacts): Refusal | null
}

/** Ce qu'un profil exige au moins d'un moteur. */
export function satisfies(guarantees: EngineGuarantees, profile: IsolationProfile): boolean {
  if (profile === 'open') return true
  const isolated = guarantees.files === 'worktree' && guarantees.credentials === 'agent'
  return profile === 'workspace' ? isolated : isolated && guarantees.network === 'proxied'
}

const OPEN_ON_HOST: EngineGuarantees = { files: 'host', credentials: 'user', network: 'open', processes: 'detached', host: 'full' }
/** Le conteneur ou le pod du projet, partagé par ses sessions `open`. */
const PROJECT_CONTAINER: EngineGuarantees = { files: 'project', credentials: 'user', network: 'open', processes: 'project', host: 'none' }
/** Un conteneur ou un pod à la session, son seul worktree monté. */
const SESSION_CONTAINER: EngineGuarantees = { files: 'worktree', credentials: 'agent', network: 'open', processes: 'session', host: 'none' }

/** Le nom d'un CLI, tel qu'un message de refus le donne. */
export const AGENT_NAMES: Record<AgentKind, string> = { claude: 'Claude', codex: 'Codex', grok: 'Grok', opencode: 'OpenCode' }

/**
 * Les pods ne portent encore que les comptes de Claude (#312) : Codex et Grok gardent les
 * leurs dans un dossier qu'un pod ne monte pas, OpenCode n'a pas de compte isolé. Null
 * pour un CLI qu'ils portent, ou sans CLI.
 */
export function podAgentRefusal(agent: AgentKind | null): Refusal | null {
  if (agent === null || agent === 'claude') return null
  const message = `Only Claude sessions run in a Kubernetes pod for now: the ${agent} CLI keeps its accounts in a folder the pod does not mount yet.`
  return { code: 'pod_agent_unsupported', message, params: { agent: AGENT_NAMES[agent] } }
}

function onlyClaudeInPods(request: ResolveRequest): Refusal | null {
  return podAgentRefusal(request.agent)
}

function needsDevcontainer(platform: PlatformFacts): Refusal | null {
  if (platform.devcontainer) return null
  const message = 'This project has no .devcontainer/devcontainer.json, and Solera keeps none for it: create one from the project settings to run it in a dev container.'
  return { code: 'devcontainer_missing', message, params: { detail: message } }
}

function nativeRefusal(platform: PlatformFacts): Refusal | null {
  const unavailable = platform.nativeConfinement()
  return unavailable ? confinementRefusal(unavailable) : null
}

/** Le refus d'une session confinée : pourquoi, et la commande qui y remédie. */
export function confinementRefusal(unavailable: Unavailable): Refusal {
  return {
    code: unavailable.code,
    message: `This server cannot confine a session: ${unavailable.code}${unavailable.detail ? ` (${unavailable.detail})` : ''}.`,
    params: { fix: unavailable.fix ?? '', detail: unavailable.detail ?? '' },
  }
}

/**
 * Docker sert hors d'un cluster, sauf sous Windows natif : ses chemins `C:\…` ne se
 * montent pas tels quels dans un conteneur Linux. Le serveur y tourne dans WSL2 (#407).
 */
function dockerRunsOn(platform: PlatformFacts): boolean {
  return platform.cluster === null && platform.os !== 'windows'
}

export const ENGINES: readonly Engine[] = [
  {
    id: 'process',
    version: 1,
    toolchain: 'machine',
    module: 'core',
    guarantees: OPEN_ON_HOST,
    prepares: false,
    runsOn: () => true,
    refuse: () => null,
  },
  {
    // Avant bwrap : dans le cluster, bwrap n'a pas d'espaces de noms utilisateur.
    id: 'pod-machine',
    version: 1,
    toolchain: 'machine',
    module: 'kubernetes',
    guarantees: SESSION_CONTAINER,
    prepares: true,
    runsOn: (platform) => platform.cluster?.confinesHost === true,
    refuse: onlyClaudeInPods,
  },
  {
    id: 'bwrap',
    version: 1,
    toolchain: 'machine',
    module: 'native-confinement',
    guarantees: { files: 'worktree', credentials: 'agent', network: 'open', processes: 'session', host: 'filtered' },
    prepares: false,
    runsOn: (platform) => (platform.os === 'linux' || platform.os === 'wsl') && platform.cluster?.confinesHost !== true,
    refuse: (_request, platform) => nativeRefusal(platform),
  },
  {
    // Sans espace de noms de processus : un processus détaché survit à la session.
    id: 'seatbelt',
    version: 1,
    toolchain: 'machine',
    module: 'native-confinement',
    guarantees: { files: 'worktree', credentials: 'agent', network: 'open', processes: 'detached', host: 'filtered' },
    prepares: false,
    runsOn: (platform) => platform.os === 'macos',
    refuse: (_request, platform) => nativeRefusal(platform),
  },
  {
    id: 'docker-project',
    version: 1,
    toolchain: 'devcontainer',
    module: 'docker',
    guarantees: PROJECT_CONTAINER,
    prepares: true,
    runsOn: dockerRunsOn,
    refuse: (_request, platform) => needsDevcontainer(platform),
  },
  {
    id: 'docker-session',
    version: 1,
    toolchain: 'devcontainer',
    module: 'docker',
    guarantees: SESSION_CONTAINER,
    prepares: true,
    runsOn: dockerRunsOn,
    refuse: (_request, platform) => needsDevcontainer(platform),
  },
  {
    id: 'pod-project',
    version: 1,
    toolchain: 'devcontainer',
    module: 'kubernetes',
    guarantees: PROJECT_CONTAINER,
    prepares: true,
    runsOn: (platform) => platform.cluster !== null,
    refuse: (request, platform) => needsDevcontainer(platform) ?? onlyClaudeInPods(request),
  },
  {
    id: 'pod-session',
    version: 1,
    toolchain: 'devcontainer',
    module: 'kubernetes',
    guarantees: SESSION_CONTAINER,
    prepares: true,
    runsOn: (platform) => platform.cluster !== null,
    refuse: (request, platform) => needsDevcontainer(platform) ?? onlyClaudeInPods(request),
  },
]

/** Le système du serveur ; WSL se reconnaît à son noyau. */
export function currentOs(platform: NodeJS.Platform = process.platform, kernel: string = release()): ResolverOs {
  if (platform === 'darwin') return 'macos'
  if (platform === 'win32') return 'windows'
  return /microsoft/i.test(kernel) ? 'wsl' : 'linux'
}
