import { z } from 'zod'

/**
 * L'environnement d'exécution d'une session : sa chaîne d'outils, et le profil
 * d'isolation qu'elle exige (D1 du plan de mise en production, ADR 0001).
 *
 * Deux questions séparées plutôt qu'une liste de modes : un dev container confiné se
 * compose des deux, il ne se construit pas une seconde fois. Le moteur qui tient la
 * promesse (un processus, bwrap, un conteneur, un pod), c'est le serveur qui le choisit
 * (`resolve`), jamais l'utilisateur.
 *
 * Le projet en a un par défaut ; une session en choisit un à sa création et le garde.
 */

/** La chaîne d'outils : la machine de Solera, ou le dev container du projet. */
export const toolchainSchema = z.enum(['machine', 'devcontainer'])
export type Toolchain = z.infer<typeof toolchainSchema>

/**
 * Le profil d'isolation : `open`, l'agent agit au nom de l'utilisateur ; `workspace`, il
 * n'écrit que dans son worktree et ne voit pas les identifiants de l'utilisateur ;
 * `sealed`, en plus, son réseau passe par un proxy (#412). Un profil est une promesse :
 * un serveur qui ne sait pas la tenir refuse la session.
 */
export const isolationProfileSchema = z.enum(['open', 'workspace', 'sealed'])
export type IsolationProfile = z.infer<typeof isolationProfileSchema>

export const executionEnvironmentSchema = z.object({
  toolchain: toolchainSchema,
  profile: isolationProfileSchema,
})
export type ExecutionEnvironment = z.infer<typeof executionEnvironmentSchema>

/** La machine, sans isolation : ce qu'un projet qui n'a rien réglé garde, comme avant. */
export const MACHINE_ENVIRONMENT: ExecutionEnvironment = Object.freeze({ toolchain: 'machine', profile: 'open' })

/** La machine, isolée au worktree : bwrap (Linux, WSL), seatbelt (macOS) ou un pod (#144, #312). */
export const MACHINE_WORKSPACE_ENVIRONMENT: ExecutionEnvironment = Object.freeze({ toolchain: 'machine', profile: 'workspace' })

/** Le dev container du projet, partagé par ses sessions non isolées : #140. */
export const DEVCONTAINER_ENVIRONMENT: ExecutionEnvironment = Object.freeze({ toolchain: 'devcontainer', profile: 'open' })

/**
 * Un conteneur à la session, éphémère, sur l'image du dev container du projet, son seul
 * worktree monté : #145.
 */
export const DEVCONTAINER_WORKSPACE_ENVIRONMENT: ExecutionEnvironment = Object.freeze({ toolchain: 'devcontainer', profile: 'workspace' })

/**
 * Ce qu'un moteur garantit d'une session qu'il lance (D2) : la base du modèle de menace,
 * et ce qu'une conversation garde du moteur qui l'a lancée (D3).
 */
export const engineGuaranteesSchema = z.object({
  /** Où l'agent peut écrire : partout où l'utilisateur du serveur le peut, le dossier du projet, ou son seul worktree. */
  files: z.enum(['host', 'project', 'worktree']),
  /** Les identifiants qu'il voit : ceux de l'utilisateur du serveur, ou le seul compte de son CLI. */
  credentials: z.enum(['user', 'agent']),
  /** Son réseau : ouvert, ou par un proxy qui filtre les destinations. */
  network: z.enum(['open', 'proxied']),
  /** Ses processus : peuvent survivre à la session, vivent avec le conteneur du projet, ou meurent avec la session. */
  processes: z.enum(['detached', 'project', 'session']),
  /** Ce qu'il voit de la machine : tout, une vue filtrée (espaces de noms, profil seatbelt), ou rien (conteneur, pod). */
  host: z.enum(['full', 'filtered', 'none']),
})
export type EngineGuarantees = z.infer<typeof engineGuaranteesSchema>

/** Le moteur qu'un serveur a choisi pour une session (D3) : son id, sa version, ses garanties. */
export interface EngineResolutionDto {
  id: string
  version: number
  guarantees: EngineGuarantees
}

/** Un profil autre qu'`open` : la session est confinée, ses terminaux aussi. */
export function isConfined(environment: ExecutionEnvironment): boolean {
  return environment.profile !== 'open'
}

export function sameEnvironment(a: ExecutionEnvironment, b: ExecutionEnvironment): boolean {
  return a.toolchain === b.toolchain && a.profile === b.profile
}

/**
 * Une clé stable pour un sélecteur ou une clé de traduction : `machine.open`,
 * `devcontainer.workspace`…
 */
export function environmentKey(environment: ExecutionEnvironment): `${Toolchain}.${IsolationProfile}` {
  return `${environment.toolchain}.${environment.profile}`
}

/**
 * Les environnements qu'on peut choisir pour un projet, ou pour une session à sa
 * création : ceux que ce serveur sait lancer, sur cette plateforme. L'hôte, et l'hôte
 * confiné sous Linux, WSL et macOS (#144), et le dev container d'un projet qui a un
 * `devcontainer.json` (#140).
 */
export interface ProjectEnvironmentsDto {
  /** L'environnement par défaut du projet ; l'hôte s'il n'a rien réglé. */
  default: ExecutionEnvironment
  choices: ExecutionEnvironment[]
  /**
   * Ce que Solera propose à la place du défaut, à confirmer : le dev container d'un
   * projet qui a un `devcontainer.json` et tourne encore sur l'hôte. Null sinon.
   */
  suggested: ExecutionEnvironment | null
  /**
   * Les sessions autonomes (tâches planifiées, cartes d'un jalon, sessions lancées par
   * un agent, relectures) sont-elles confinées quand leur lancement ne le dit pas (#146) ?
   */
  autonomousConfined: boolean
  /**
   * Les variables d'environnement du serveur que ses sessions confinées voient (#403),
   * par leur nom. Vide par défaut : le reste est retiré par le nettoyage d'environnement.
   */
  agentSecrets: string[]
  /** Les domaines que ses sessions `sealed` joignent en plus de l'API de leur CLI (#412). */
  sealedDomains: string[]
  /** La commande de la phase de préparation d'une session `sealed`, réseau ouvert (#412) ; null : aucune. */
  sealedPrepareCommand: string | null
  /**
   * La mémoire du pod du projet, quand Solera tourne dans Kubernetes (#310) : celle que
   * le projet a réglée (null : le défaut), le défaut et le plafond, en octets. Null hors
   * d'un cluster : le réglage n'y a pas d'objet, et se cache.
   */
  podMemory: { limit: number | null; default: number; max: number } | null
}

/** Le nom d'une variable d'environnement qu'un projet peut laisser voir à ses agents. */
export const AGENT_SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/** Au plus autant de secrets par projet. */
export const AGENT_SECRETS_MAX = 50

/**
 * Un domaine qu'un projet peut ouvrir à ses sessions `sealed` (#412) : un nom,
 * éventuellement `*.` devant, et un port facultatif. Ni IP (on n'ouvre pas une adresse
 * du réseau local par ce biais), ni chemin, ni motif plus large que `*.exemple.com`.
 */
export const SEALED_DOMAIN = /^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(:\d{1,5})?$/u

export function isSealedDomain(value: string): boolean {
  if (!SEALED_DOMAIN.test(value)) return false
  const port = value.includes(':') ? Number(value.split(':')[1]) : null
  return port === null || (port >= 1 && port <= 65535)
}

/** Au plus autant de domaines par projet. */
export const SEALED_DOMAINS_MAX = 50

/** La commande de préparation d'un projet, au plus. */
export const SEALED_PREPARE_COMMAND_MAX = 2000

/** La plus petite mémoire qu'un projet peut donner à son pod : de quoi loger une session. */
export const POD_MEMORY_MIN = 512 * 1024 ** 2

/**
 * Le `devcontainer.json` d'un projet, tel que ses réglages le montrent (#143) : celui du
 * dépôt, qui prévaut et qu'on ne fait que lire, ou celui que Solera garde hors du dépôt
 * pour un projet qui n'en a pas.
 */
export interface ProjectDevcontainerDto {
  /** Le chemin du `devcontainer.json` du dépôt, relatif au projet ; null s'il n'en a pas. */
  repository: string | null
  /** Le texte de celui que Solera garde ; null s'il n'en garde pas. */
  managed: string | null
  /** Le modèle de départ : l'image de base avec git, et les features de la stack détectée. */
  template: string
  /** La confiance donnée au `devcontainer.json` du dépôt ; null sans lui (#402). */
  trust: DevcontainerTrustDto | null
}

/**
 * La confiance donnée au `devcontainer.json` du dépôt (#402) : le démarrer exécute ce
 * qu'il dit, `initializeCommand` sur l'hôte même. Elle porte sur l'empreinte de ses
 * fichiers, et se redemande dès qu'elle change.
 */
export interface DevcontainerTrustDto {
  /** L'empreinte actuelle : celle à renvoyer pour faire confiance. */
  hash: string
  /** Les fichiers qu'elle couvre, le `devcontainer.json` d'abord, relatifs au projet. */
  files: string[]
  /** Ce qui s'exécute sur l'hôte ou l'ouvre au conteneur, tel qu'écrit (JSON). */
  hostEntries: { key: string; value: string }[]
  /** L'empreinte actuelle est celle à qui le propriétaire a fait confiance. */
  trusted: boolean
  /** L'empreinte de la dernière confiance donnée ; null si jamais. */
  trustedHash: string | null
  trustedBy: string | null
  trustedAt: string | null
}

/** Faire confiance au `devcontainer.json` du dépôt, tel que son empreinte le désigne. */
export const trustProjectDevcontainerBodySchema = z.object({
  hash: z.string().regex(/^[0-9a-f]{64}$/),
})

/** Écrire le `devcontainer.json` que Solera garde : du JSON avec commentaires (JSONC). */
export const putProjectDevcontainerBodySchema = z.object({
  content: z.string().min(2).max(256 * 1024),
})

/**
 * Un port du dev container, servi sur la boucle locale de l'hôte (#141) : déclaré dans
 * `forwardPorts`, ou détecté parce qu'un processus du conteneur s'est mis à l'écouter.
 */
export interface ForwardedPortDto {
  /** Le port tel que le conteneur l'écoute, et tel que l'agent le cite. */
  containerPort: number
  /** Le service qui l'écoute quand ce n'est pas le conteneur lui-même (`db` de `db:5432`). */
  host: string | null
  /** Où l'hôte le sert, sur `localhost` ; null quand il n'a pas pu l'être (voir `error`). */
  hostPort: number | null
  /** Le `label` de `portsAttributes`. */
  label: string | null
  protocol: 'http' | 'https'
  source: 'config' | 'detected'
  /** Le port était pris sur l'hôte : il y est servi sous un autre numéro. */
  remapped: boolean
  /**
   * Pourquoi il n'est pas joignable : pris sur l'hôte alors que `requireLocalPort` le
   * veut à son numéro, aucune écoute possible, ou aucun outil de relais dans le
   * conteneur. `detail` est le message système, ou la liste des outils cherchés.
   *
   * Dans un pod (#309) : `loopback_only`, le serveur n'écoute que sur la boucle locale
   * du pod, que le Service ne joint pas ; `preview_failed`, l'opérateur Tailscale n'a
   * pas pu publier la machine, `detail` dit pourquoi.
   */
  error: { code: 'port_taken' | 'listen_failed' | 'no_relay' | 'loopback_only' | 'preview_failed'; detail: string } | null
  /**
   * L'adresse où l'ouvrir quand ce n'est pas `localhost:hostPort` : la machine du
   * tailnet qui publie les ports d'un pod (#309). Absente ou null ailleurs.
   */
  url?: string | null
}

/**
 * L'environnement d'une session autonome (tâche planifiée, carte lancée par un jalon,
 * session lancée par un agent) : celui du projet, ou sa version confinée (#146).
 * `confined` est le choix du lancement ; null, c'est le réglage du projet qui tranche.
 * `false` rend celui du projet tel quel, confiné s'il l'est : on ne déconfine pas. On ne
 * fait que confiner, au profil `workspace` au moins : la chaîne d'outils reste celle du
 * projet, et un profil plus strict reste le sien.
 */
export function autonomousEnvironment(
  project: ExecutionEnvironment,
  projectConfined: boolean,
  confined: boolean | null,
): ExecutionEnvironment {
  return (confined ?? projectConfined) && !isConfined(project) ? { toolchain: project.toolchain, profile: 'workspace' } : project
}
