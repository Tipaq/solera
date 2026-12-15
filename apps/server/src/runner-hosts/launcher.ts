import { RUNNER_CONNECT_PATH, type ExecutionEnvironment } from '@solera/protocol'
import { spawn } from 'node:child_process'
import { closeSync, mkdirSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readCgroup, underUserUnit } from '../platform/systemd-unit.js'

/** Ce que l'hôte lit sur stdin au démarrage, voir `runner-host/main.ts`. */
export interface RunnerHostBoot {
  url: string
  token: string
  /** Où l'hôte garde son spool. */
  spoolDir: string
  orphanMs: number
  /**
   * Sans serveur depuis ce délai, l'hôte tue ses processus qui ne sont pas des runners
   * (#637) ; 30 s par défaut.
   */
  processGraceMs?: number
  /**
   * Vrai pour un hôte lancé dans un pod ou un conteneur : il charge le module de
   * pseudo-terminal de son bundle plutôt qu'un `node-pty` trouvé sur place (#637).
   */
  bundledPty?: boolean
  /**
   * L'environnement où tourne un hôte lancé dans un pod ou un conteneur, tel que ses
   * runners le lisent (Codex y lit le confinement) ; absent pour l'hôte de la machine
   * (#653). Ses CLI y reçoivent l'environnement de l'hôte, plus ce que Solera ajoute.
   */
  environment?: ExecutionEnvironment
  /**
   * Où l'hôte d'un conteneur note les groupes de ses processus (#416) : au démarrage, il
   * tue ceux qu'un hôte mort sans s'arrêter a laissés. Absent : pas de registre.
   */
  ledgerDir?: string
}

/**
 * Lance un hôte de runner et rend son pid s'il tourne sur cette machine ; un test en
 * passe un qui tourne dans le process. Une promesse quand la commande se compose d'abord
 * (celle d'un bac à sable, #732) : le registre n'attend pas, il note le pid à son arrivée.
 */
export type RunnerHostLauncher = (key: string, boot: RunnerHostBoot) => number | undefined | Promise<number | undefined>

/**
 * Le point d'entrée de l'hôte : à côté de ce fichier en développement, dans
 * `dist/runner-host/` une fois construit, où le code de ce module a rejoint `dist/`.
 */
export function runnerHostEntry(): string {
  const url = import.meta.url
  return fileURLToPath(new URL(url.endsWith('.ts') ? '../runner-host/main.ts' : './runner-host/main.js', url))
}

/** Ce qui décide de la commande qui lance l'hôte, lu sur la machine par défaut. */
export interface HostCommandInput {
  key: string
  /** Ce qui lance l'hôte : son Node, ou le shell qui tient le bac à sable d'une session confinée. */
  node: string
  args: string[]
  /** `/proc/self/cgroup`, vide hors de Linux. */
  cgroup: string
  /** `INVOCATION_ID`, que systemd pose dans l'environnement de ses unités. */
  invocationId: string | undefined
  now: number
}

/**
 * La commande qui lance l'hôte. Sous une unité systemd utilisateur, elle passe par
 * `systemd-run --user --scope` : l'hôte prend un scope à lui, hors du groupe de contrôle
 * du service, que systemd tue en entier à l'arrêt. Seul l'hôte en sort ; les autres
 * enfants du serveur (terminaux, services, leurs serveurs de dev) restent dans l'unité
 * et meurent avec elle, comme avant.
 *
 * Ailleurs, rien à faire : un process en tête de sa propre session (`detached`) survit
 * à launchd, qui ne tue que le groupe de process de son job, et à un terminal fermé.
 */
export function hostCommand(input: HostCommandInput): { command: string; args: string[] } {
  if (!underUserUnit(input.cgroup, input.invocationId)) return { command: input.node, args: input.args }
  return {
    command: 'systemd-run',
    args: ['--user', '--scope', '--collect', '--quiet', `--unit=solera-runner-host-${input.key}-${input.now}`, '--', input.node, ...input.args],
  }
}

/**
 * Lance l'hôte sur la machine du serveur, **détaché** : sa propre session, sa sortie
 * dans un fichier, rien qui le relie au serveur, et sous systemd son propre scope
 * (`hostCommand`). Il survit ainsi à la fin du serveur (ADR 0006).
 *
 * Le jeton passe par stdin, jamais par l'argv ni l'environnement, que les autres
 * process du même compte lisent.
 */
export function detachedLauncher(logDir: string): RunnerHostLauncher {
  return (key, boot) =>
    spawnDetached(logDir, key, boot, {
      // En développement, le serveur tourne sous tsx : ses options de chargement
      // servent aussi à l'hôte. Construit, elles sont vides.
      command: process.execPath,
      args: [...process.execArgv.filter((arg) => !arg.startsWith('--inspect')), runnerHostEntry()],
      env: process.env,
    })
}

/** Ce que `spawnDetached` lance : l'hôte, ou ce qui le lance. */
export interface DetachedProgram {
  command: string
  args: string[]
  env: NodeJS.ProcessEnv
  cwd?: string
}

/**
 * Lance `program` détaché, sa sortie dans `<logDir>/<clé>.log`, sous son propre scope
 * systemd s'il le faut, et lui donne `boot` sur stdin. Rend son pid.
 */
export function spawnDetached(logDir: string, key: string, boot: RunnerHostBoot, program: DetachedProgram): number | undefined {
  mkdirSync(logDir, { recursive: true })
  const log = openSync(join(logDir, `${key}.log`), 'a')
  try {
    const { command, args } = hostCommand({
      key,
      node: program.command,
      args: program.args,
      cgroup: readCgroup(),
      invocationId: process.env.INVOCATION_ID,
      now: Date.now(),
    })
    const child = spawn(command, args, {
      detached: true,
      stdio: ['pipe', log, log],
      env: program.env,
      ...(program.cwd ? { cwd: program.cwd } : {}),
    })
    // Introuvable (`systemd-run` absent) : sans écouteur, l'erreur abattrait le serveur.
    // L'hôte ne se connectera pas, et l'envoi le dira par `runner_host_unavailable`.
    child.on('error', (err) => console.warn(`[runner-hosts] lancement de l'hôte ${key} impossible : ${err.message}`))
    child.stdin?.on('error', () => undefined)
    child.stdin?.end(JSON.stringify(boot))
    child.unref()
    return child.pid
  } finally {
    closeSync(log)
  }
}

/** L'adresse WebSocket de connexion des hôtes, à partir de celle que les agents joignent. */
export function runnerConnectUrl(agentUrl: string): string {
  return `${agentUrl.replace(/^http/, 'ws')}${RUNNER_CONNECT_PATH}`
}

/** Où chaque hôte se connecte et qui le lance, d'après le préfixe de sa clé. */
export interface RunnerHostRouting {
  connectUrl(key: string): string
  launch: RunnerHostLauncher
  external(key: string): boolean
  alive(key: string): Promise<boolean>
}

/** Les hôtes des dev containers Docker (#653), vus du partage : `ContainerRunnerHosts`. */
export interface ContainerHostRouting {
  handles(key: string): boolean
  connectUrl(key: string): string
  launch: RunnerHostLauncher
  alive(key: string): Promise<boolean>
}

/**
 * Les hôtes dédiés des sessions confinées sur la machine (#732), vus du partage :
 * `ConfinedRunnerHosts`. Ils joignent le port principal, comme celui de la machine : leur
 * bac à sable partage le réseau de l'hôte.
 */
export interface ConfinedHostRouting {
  handles(key: string): boolean
  launch: RunnerHostLauncher
}

/** Le préfixe des clés des hôtes de pod : `pod:<nom du pod>`. */
export const POD_HOST_PREFIX = 'pod:'

/**
 * Le partage des hôtes par clé : `machine`, lancé détaché à côté du serveur, qu'il joint
 * sur son port principal ; `pod:<nom>` (#652), que le conteneur du pod lance lui-même avec
 * le boot de son Secret, et qui joint le Service de Solera au port des hôtes (#416) ;
 * `container:…` (#653), lancé par `docker exec`, que le serveur sait encore vivant ;
 * `confined:<conversation>` (#732), lancé détaché sous srt, qui joint le port principal.
 */
export function runnerHostRouting(options: {
  /** L'adresse de connexion de l'hôte de la machine. */
  machineUrl: string
  launchMachine: RunnerHostLauncher
  /** Solera vu d'un pod, `http://solera.solera.svc:7518` ; null hors d'un cluster. */
  podUrl: string | null
  /** Les hôtes des dev containers ; null sans Docker. */
  containers?: ContainerHostRouting | null
  /** Les hôtes des sessions confinées ; null quand elles gardent leur runner dans le serveur. */
  confined?: ConfinedHostRouting | null
}): RunnerHostRouting {
  const pod = (key: string) => options.podUrl !== null && key.startsWith(POD_HOST_PREFIX)
  const container = (key: string) => !!options.containers?.handles(key)
  const confined = (key: string) => !!options.confined?.handles(key)
  return {
    connectUrl: (key) => (pod(key) ? runnerConnectUrl(options.podUrl!) : container(key) ? options.containers!.connectUrl(key) : options.machineUrl),
    launch: (key, boot) => {
      if (pod(key)) throw new Error(`The runner host ${key} is launched by its pod, not by the server.`)
      if (confined(key)) return options.confined!.launch(key, boot)
      return container(key) ? options.containers!.launch(key, boot) : options.launchMachine(key, boot)
    },
    external: pod,
    alive: async (key) => (container(key) ? options.containers!.alive(key) : false),
  }
}
