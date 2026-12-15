import type { ForwardedPortDto } from './environments.js'

/**
 * Ce qu'une entrée représente : un agent ou un terminal (`launcher`), ce qu'il a lancé
 * avec toute sa descendance (`command`), un outil d'agent tel qu'un serveur MCP
 * (`helper`), ou un processus dont le lanceur a disparu, encore tenu par le service
 * systemd de Solera (`detached`).
 */
export type ServiceKind = 'launcher' | 'command' | 'helper' | 'detached'

export interface ServiceProcessSummary {
  name: string
  count: number
}

/** Processus encore rattachés à l'exécution de Solera, avec ou sans port. */
export interface ServiceDto {
  id: string
  kind: ServiceKind
  pid: number
  name: string
  /** Ligne de commande abrégée : enrobage du CLI retiré, chemins réduits, secrets masqués. */
  command: string | null
  parentPid: number
  parentName: string | null
  /** Le lanceur sous lequel ranger une commande ou un outil. */
  launcherPid: number | null
  stopsWithSolera: boolean
  cwd: string | null
  ports: number[]
  startedAt: number
  memoryBytes: number
  /**
   * Part d'un cœur consommée depuis le scan précédent (1 = un cœur plein), l'arbre
   * entier compris. Null au premier scan : il faut deux mesures pour une charge.
   */
  cpu: number | null
  /** L'entrée et tout ce qui en descend. */
  processCount: number
  /** Les descendants par nom, du plus nombreux au plus rare. */
  processes: ServiceProcessSummary[]
  projectId: string | null
  projectName: string | null
  conversationId: string | null
  conversationTitle: string | null
  origin: 'agent' | 'terminal' | 'unknown'
  canStop: boolean
}

/**
 * App permanente : une unité systemd utilisateur `solera-app-*`, créée par un agent
 * pour ce qui doit rester en ligne au-delà d'une session.
 */
export interface ServiceAppDto {
  /** L'unité et son invocation : relancée entre-temps, ce n'est plus la même. */
  id: string
  unit: string
  /** Vide quand systemd l'a déduite de la commande, qu'elle recopierait. */
  description: string
  /** L'exécutable seul, comme le nom d'un processus. */
  executable: string | null
  /** Ligne de commande abrégée, secrets masqués, comme pour un processus. */
  command: string | null
  /** `ActiveState` de systemd. */
  state: 'active' | 'activating' | 'deactivating' | 'reloading' | 'failed' | 'inactive' | (string & {})
  subState: string
  result: string
  mainPid: number | null
  ports: number[]
  cwd: string | null
  startedAt: number | null
  memoryBytes: number | null
  /** Comme pour un processus : part d'un cœur depuis le scan précédent. */
  cpu: number | null
  /** Relancée à l'ouverture de la session utilisateur, donc après un redémarrage. */
  enabled: boolean
  transient: boolean
  projectId: string | null
  projectName: string | null
  conversationId: string | null
  conversationTitle: string | null
  origin: 'agent' | 'terminal' | 'unknown'
  canStop: boolean
  canRestart: boolean
  /** Retirer de la liste une app en échec (`reset-failed`). */
  canReset: boolean
}

export type ServiceAppAction = 'stop' | 'restart' | 'reset'

/**
 * La machine qui fait tourner Solera, à côté de ce que Solera y fait tourner : ce qui
 * dit si un service de plus tient encore. Sous WSL, ce sont les chiffres de la VM.
 */
export interface SystemLoadDto {
  /** Charge de tous les cœurs depuis la mesure précédente, de 0 à 1. Null à la première. */
  cpu: number | null
  cores: number
  /** Charge moyenne sur 1, 5 et 15 minutes, au sens de `uptime`. */
  load: [number, number, number]
  /** La machine, ou la limite du cgroup du serveur (son pod, son conteneur) si elle est plus basse. */
  memoryTotal: number
  /**
   * Ce que le noyau peut rendre sans swapper (`MemAvailable`), pas seulement le libre ;
   * sous une limite de cgroup, ce qui en reste, cache de fichiers inactif compris.
   */
  memoryAvailable: number
  /** `memoryTotal` est la limite du conteneur de Solera, pas la machine. */
  memoryLimited: boolean
  swapTotal: number
  swapFree: number
}

export interface ServicesDto {
  supported: boolean
  scannedAt: number
  services: ServiceDto[]
  apps: ServiceAppDto[]
  environments: ServiceEnvironmentDto[]
  system: SystemLoadDto | null
}

/**
 * Ce qu'est un environnement de la liste « Environnements » : le dev container d'un
 * projet, partagé par ses sessions (#140), ou le bac à sable d'une session ou d'un
 * terminal confinés sur l'hôte (#144). Le conteneur confiné (#145) s'y ajoutera.
 */
export type ServiceEnvironmentKind = 'devcontainer' | 'sandbox'

/**
 * Ce qui le fait tourner : Docker pour un conteneur, Kubernetes pour le pod d'un projet
 * quand Solera tourne dans un cluster (ADR 0002), bwrap ou seatbelt pour un bac à sable.
 */
export type ServiceEnvironmentEngine = 'docker' | 'kubernetes' | 'bwrap' | 'seatbelt'

export type ServiceEnvironmentState = 'starting' | 'running' | 'stopped' | 'failed'

/** `reset-data` : effacer les volumes des services docker-compose du pod d'un projet (#386), puis le recréer. */
export type ServiceEnvironmentAction = 'stop' | 'restart' | 'rebuild' | 'reset-data'

/** Une session de Solera qui tourne dans l'environnement. */
export interface ServiceEnvironmentSession {
  conversationId: string
  title: string | null
}

/** Un terminal ouvert dans l'environnement, et le pid de son lanceur sur l'hôte. */
export interface ServiceEnvironmentTerminal {
  id: string
  title: string
  pid: number | null
}

/**
 * Un environnement d'exécution, dans Services : son type, qui s'en sert, son état et sa
 * consommation. On l'affiche sans le plafonner.
 */
export interface ServiceEnvironmentDto {
  /** `devcontainer:<projet>`, `sandbox:session:<conversation>`. */
  id: string
  kind: ServiceEnvironmentKind
  engine: ServiceEnvironmentEngine
  /** Le nom du conteneur, ou rien pour un bac à sable : sa session le nomme. */
  name: string | null
  state: ServiceEnvironmentState
  /** Pourquoi il est en échec : la fin du journal de démarrage, ou le code de sortie. */
  error: string | null
  projectId: string | null
  projectName: string | null
  /** Le pod partagé des sessions hors projet dans un cluster (#731) : à personne, rangé à part. */
  sharedPod: boolean
  sessions: ServiceEnvironmentSession[]
  terminals: ServiceEnvironmentTerminal[]
  /** VS Code y est attaché : son serveur tourne dans le conteneur. */
  vscodeAttached: boolean
  /** Comme pour un processus : part d'un cœur. Null tant qu'on ne l'a pas mesurée. */
  cpu: number | null
  memoryBytes: number | null
  /**
   * La limite au-delà de laquelle il tombe, quand il en a une : celle du conteneur `dev`
   * du pod d'un projet (#310), à laquelle `memoryBytes` se compare. Null sinon.
   */
  memoryLimitBytes: number | null
  /** Ce qu'il a écrit : la couche du conteneur, ou le home et le tmp privés du bac à sable. */
  diskBytes: number | null
  /** L'image sur laquelle le conteneur est construit, partagée avec d'autres. */
  imageBytes: number | null
  /** Ports en écoute dans l'environnement. */
  ports: number[]
  /** Ceux qu'un dev container sert sur l'hôte pour l'aperçu web (#141), et à quelle adresse. */
  forwardedPorts: ForwardedPortDto[]
  startedAt: number | null
  /** Les autres conteneurs de son docker-compose, comptés dans la consommation. */
  companions: string[]
  /**
   * Le pod d'un projet dont rien ne se sert (ni session, ni terminal, ni aperçu) : quand
   * il s'arrêtera si cela dure (#741). Null s'il sert, ou sans arrêt automatique.
   */
  idleStopsAt: number | null
  /** Le pod d'un projet arrêté faute d'usage, et quand (#741) ; la session suivante le recrée. */
  idleStoppedAt: number | null
  canStop: boolean
  canRestart: boolean
  canRebuild: boolean
  /** Le pod d'un projet dont les services docker-compose ont gardé des données (#386). */
  canResetData: boolean
  hasLog: boolean
}

/**
 * L'id d'un environnement dans Services : le dev container d'un projet, le bac à sable
 * d'une session (un terminal n'en a jamais, D11). La pastille d'une session s'en sert pour
 * désigner sa ligne.
 */
export function environmentServiceId(
  target: { kind: 'devcontainer'; projectId: string } | { kind: 'sandbox'; conversationId: string },
): string {
  if (target.kind === 'devcontainer') return `devcontainer:${target.projectId}`
  return `sandbox:session:${target.conversationId}`
}

/**
 * La part de sa limite au-delà de laquelle un environnement est près de tomber : celle
 * de l'alerte `ContainerMemoryNearLimit` du cluster (85 %), pour que Services prévienne
 * en même temps qu'elle.
 */
export const MEMORY_NEAR_LIMIT = 0.85

export function nearMemoryLimit(used: number | null, limit: number | null): boolean {
  return used !== null && limit !== null && limit > 0 && used >= limit * MEMORY_NEAR_LIMIT
}

/** Le journal d'un environnement : son dernier démarrage, puis la sortie du conteneur. */
export interface ServiceEnvironmentLogDto {
  startup: string[]
  output: string
}
