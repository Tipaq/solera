import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parse as parseToml } from 'smol-toml'
import { z } from 'zod'
import { cronScheduleSchema } from '@solera/protocol'
import { DEFAULT_IDLE_MINUTES } from './environments/idle.js'

/** Les plages nommées que comprend `proxy-addr`, sur lequel Fastify s'appuie. */
const PROXY_PRESETS = new Set(['loopback', 'linklocal', 'uniquelocal'])

/**
 * Les proxys dont Solera croit les en-têtes `X-Forwarded-*` par défaut : la boucle locale
 * seule, d'où proxifient un nginx sur la même machine et Tailscale Serve. Pas les réseaux
 * privés : une machine du réseau local, ou un pod du cluster, y écrirait elle-même
 * l'adresse que compte la limite de connexion. Le chart Helm ajoute le CIDR des pods,
 * où vit l'ingress (`trustedProxies`).
 */
const DEFAULT_TRUSTED_PROXIES = ['loopback']

/** Une plage nommée, une adresse, ou une adresse suivie de `/préfixe` ou `/masque`. */
function isTrustedProxyEntry(entry: string): boolean {
  if (PROXY_PRESETS.has(entry)) return true
  const [address = '', range, ...rest] = entry.split('/')
  const family = isIP(address)
  if (!family || rest.length > 0) return false
  if (range === undefined) return true
  if (/^\d+$/.test(range)) return Number(range) <= (family === 4 ? 32 : 128)
  return isIP(range) === family
}

const trustedProxiesSchema = z.union([
  z.number().int().min(0),
  z.array(
    z.string().refine(isTrustedProxyEntry, (entry) => ({
      message: `adresse de proxy invalide : ${entry}`,
    })),
  ),
])

/**
 * Lit `SOLERA_TRUSTED_PROXIES` : un nombre de sauts (`1`), ou une liste séparée par des
 * virgules (`loopback,10.42.0.0/16`). Absente, le défaut.
 */
export function parseTrustedProxies(raw: string | undefined): number | string[] {
  if (raw === undefined) return [...DEFAULT_TRUSTED_PROXIES]
  const trimmed = raw.trim()
  const value = /^\d+$/.test(trimmed)
    ? Number(trimmed)
    : trimmed.split(',').map((entry) => entry.trim()).filter(Boolean)
  const parsed = trustedProxiesSchema.safeParse(value)
  if (!parsed.success) {
    throw new Error(`SOLERA_TRUSTED_PROXIES invalide : ${parsed.error.issues.map((i) => i.message).join(', ')}`)
  }
  return parsed.data
}

const configSchema = z.object({
  server: z
    .object({
      host: z.string().default('127.0.0.1'),
      port: z.number().int().min(1).max(65535).default(7517),
      /**
       * Racine publique de l'instance, pour les liens que l'API met dans ses réponses.
       *
       * Vide, elle se déduit de l'en-tête `Host` de la requête, ce qui marche aussi bien
       * par le nom de domaine que par l'adresse locale. La renseigner ferme le cas où un
       * appelant forge ce `Host` pour obtenir un lien vers un autre site, qu'il ferait
       * ensuite suivre à un humain.
       */
      publicUrl: z.string().default(''),
      /**
       * L'adresse de Solera que les CLI des sessions joignent sur l'hôte, pour son
       * serveur MCP (`instance/agent-url.ts`).
       *
       * Vide, elle se déduit de l'adresse d'écoute : la boucle locale quand le serveur
       * écoute partout, l'adresse elle-même sinon. La renseigner sert le cas où cette
       * déduction se trompe : un proxy devant, un nom à préférer.
       */
      agentUrl: z.string().default(''),
      /**
       * Un second port, réservé aux agents qui joignent Solera par le réseau : les pods
       * de projet et de session du cluster (`http/agent-listener.ts`). Il ne sert que le
       * serveur MCP et ignore les en-têtes de proxy. Zéro : pas de second port.
       */
      agentPort: z.number().int().min(0).max(65535).default(0),
      /**
       * Un troisième port, réservé à la connexion des hôtes de runner des pods
       * (`http/agent-listener.ts`, `listenForRunners`) : il ne sert que ce WebSocket. Les
       * pods `sealed`, à qui le port des agents est fermé, le joignent encore (#416).
       * Zéro : les hôtes passent par le port des agents.
       */
      runnerPort: z.number().int().min(0).max(65535).default(0),
      /**
       * Le port des métriques Prometheus (`metrics/listener.ts`), à part de celui de
       * l'interface et sans authentification : à n'ouvrir qu'au collecteur. Zéro : pas
       * de métriques.
       */
      metricsPort: z.number().int().min(0).max(65535).default(0),
      /**
       * Les proxys dont les en-têtes `X-Forwarded-For`, `-Proto` et `-Host` sont crus :
       * une liste d'adresses, de plages CIDR ou de noms (`loopback`, `linklocal`,
       * `uniquelocal`), ou un nombre de sauts à croire en partant du socket.
       *
       * L'adresse du client en dépend, et avec elle la limite de tentatives de connexion :
       * croire tout le monde laisserait un client écrire lui-même l'adresse comptée, et
       * la changer à chaque essai. Une liste vide ne croit personne.
       */
      trustedProxies: trustedProxiesSchema.default(DEFAULT_TRUSTED_PROXIES),
    })
    .default({}),
  limits: z
    .object({
      /**
       * Ignoré depuis #310 : une session est admise selon la mémoire disponible, pas
       * selon un nombre (`sessions/admission.ts`). Gardé pour qu'un `config.toml`
       * d'avant se lise encore.
       */
      maxConcurrentSessions: z.number().int().min(1).optional(),
      sessionIdleTimeoutMin: z.number().int().min(1).default(30),
      ptyIdleTimeoutMin: z.number().int().min(1).default(60),
      maxAttachmentBytes: z.number().int().default(20 * 1024 * 1024),
    })
    .default({}),
  retention: z
    .object({
      archivedEventsDays: z.number().int().min(1).default(90),
      /**
       * Jours d'inactivité au bout desquels une conversation lue et au repos est
       * rangée. Zéro coupe le rangement automatique, l'action manuelle restant là.
       */
      autoArchiveDays: z.number().int().min(0).default(14),
      /**
       * Motif cron du passage d'archivage. Au petit matin par défaut, et décalé des
       * autres ménages pour ne pas se retrouver à quatre sur l'unique rédacteur SQLite.
       */
      autoArchiveSchedule: cronScheduleSchema.default('45 4 * * *'),
    })
    .default({}),
  backup: z
    .object({
      /**
       * Sauvegarde planifiée de la base, de la mémoire et des clés : `backup/backup.ts`.
       * Vrai par défaut : une instance sans sauvegarde ne le découvre qu'en la perdant.
       */
      enabled: z.boolean().default(true),
      /**
       * Où les écrire. Vide : `backups/` dans le dossier de données, qui protège d'une
       * fausse manœuvre ou d'une base abîmée, pas de la perte du disque. Un autre
       * disque vaut mieux. `SOLERA_BACKUP_DIR` l'emporte, pour le chart Helm.
       */
      dir: z.string().default(''),
      /** Au petit matin, avant les ménages de 4 h, qui écrivent dans la base. */
      schedule: cronScheduleSchema.default('30 3 * * *'),
      /** Combien en garder ; les plus anciennes s'effacent après chaque sauvegarde réussie. */
      keep: z.number().int().min(1).default(7),
    })
    .default({}),
  mcp: z
    .object({
      /**
       * Monte le serveur MCP de Solera dans les conversations, qui ouvre à l'agent
       * l'historique du projet.
       *
       * Vrai par défaut, et coupable ici pour toute l'instance : certains ne veulent de
       * Solera qu'une interface à Claude Code et Codex, sans les capacités que la
       * plateforme ajoute par-dessus. À faux, l'entrée disparaît aussi de l'interface,
       * un réglage visible mais inopérant valant moins que pas de réglage du tout.
       */
      soleraServer: z.boolean().default(true),
      /**
       * Prête la mémoire de Solera aux agents : les trois outils `*_memory`, l'index
       * injecté à Codex et à opencode, et le dossier que Claude reçoit en
       * `autoMemoryDirectory`.
       *
       * Vrai par défaut comme le réglage de conversation qu'il chapeaute. À faux, la
       * mémoire est éteinte pour toute l'instance et l'entrée disparaît de l'interface,
       * par le même raisonnement que `soleraServer`. Pour qui ne veut pas qu'une session
       * laisse derrière elle, hors de la base, de quoi orienter les suivantes.
       */
      agentMemory: z.boolean().default(true),
      /**
       * Laisse les agents déclarer un projet et demander le rangement d'une
       * conversation (`create_project`, `move_conversation`).
       *
       * Faux par défaut comme le réglage de conversation qu'il chapeaute : ces deux
       * outils agissent au-dessus du projet où la session travaille. À faux, l'entrée
       * disparaît aussi de l'interface, par le même raisonnement que `soleraServer`.
       */
      projectFiling: z.boolean().default(false),
      /**
       * Laisse les agents proposer de changer une carte du board — colonne, parente,
       * échéance, blocages — (`update_cards`), que l'utilisateur accorde d'un clic.
       *
       * Vrai par défaut comme le réglage de conversation qu'il chapeaute (#66) : rien ne
       * change sans le clic. À faux, l'entrée disparaît aussi de l'interface, par le même
       * raisonnement que `soleraServer`.
       */
      cardFiling: z.boolean().default(true),
      /**
       * Laisse les agents demander une décision (`request_decision`), que l'utilisateur
       * tranche plus tard sans que la session attende.
       *
       * Vrai par défaut, comme `cardFiling` : c'est un veto, pas une
       * portée. Le réglage de conversation qu'il chapeaute est déjà faux par défaut, et
       * rien ne s'applique sans une personne ; l'éteindre ici fait disparaître l'entrée
       * de l'interface, par le même raisonnement que `soleraServer`.
       */
      decisions: z.boolean().default(true),
    })
    .default({}),
  vault: z
    .object({
      /**
       * Racine du vault du lieu *Savoir*, vide par défaut.
       *
       * Défaut de provisionnement seulement : l'interface écrit la valeur en base, et
       * celle-ci l'emporte (voir `readAppSettings`).
       *
       * Un dossier local, hors de `/mnt/c` sous WSL — l'indexation y est trop lente —
       * et versionné par git : c'est ce qui donne la synchronisation, l'historique par
       * note, et le rattrapage borné d'un vault modifié ailleurs.
       */
      path: z.string().default(''),
    })
    .default({}),
  runners: z
    .object({
      /**
       * Fait tourner les sessions de l'hôte non confinées dans un hôte de runner, hors du
       * process du serveur (ADR 0006) : elles survivent alors à ses redémarrages. Une
       * session confinée `workspace` sur la machine a alors le sien, sous srt (#732).
       *
       * Faux par défaut le temps de l'essayer sur de vraies sessions : un hôte de runner
       * coûte environ 80 Mo et change la façon dont les agents meurent. Sous systemd,
       * l'hôte prend son propre scope pour survivre au service (`runner-hosts/launcher.ts`).
       */
      host: z.boolean().default(false),
      /**
       * Heures sans serveur, et sans tour en cours, au bout desquelles un hôte de runner
       * s'arrête seul.
       */
      orphanHours: z.number().positive().default(24),
    })
    .default({}),
  devcontainers: z
    .object({
      /**
       * Minutes sans session, terminal, aperçu ouvert ni VS Code au bout desquelles
       * Solera arrête le dev container Docker d'un projet, ses services docker-compose
       * avec (#744) ; la session suivante le relance. Zéro : jamais. Dans un cluster,
       * c'est le chart qui règle les pods (`environments.idleMinutes`).
       */
      idleMinutes: z.number().min(0).default(DEFAULT_IDLE_MINUTES),
    })
    .default({}),
  skills: z
    .object({
      /**
       * Livre la bibliothèque de skills de Solera aux sessions. Coupable ici pour toute
       * l'instance, par le même raisonnement que `mcp.soleraServer`.
       */
      library: z.boolean().default(true),
    })
    .default({}),
  agents: z
    .object({
      claude: z
        .object({ binary: z.string().default('claude'), enabled: z.boolean().default(true) })
        .default({}),
      codex: z
        .object({ binary: z.string().default('codex'), enabled: z.boolean().default(true) })
        .default({}),
      opencode: z
        .object({ binary: z.string().default('opencode'), enabled: z.boolean().default(true) })
        .default({}),
      grok: z
        .object({ binary: z.string().default('grok'), enabled: z.boolean().default(true) })
        .default({}),
    })
    .default({}),
})

export type Config = z.infer<typeof configSchema> & {
  paths: Paths
  /**
   * Nom du cookie de session, propre au répertoire de données.
   *
   * Un cookie ne distingue pas les ports : deux instances sur la même machine — le
   * daemon et un serveur d'essai — se voient sous le même nom d'hôte et partageaient
   * donc le même cookie. Se connecter à l'une déconnectait l'autre, chacune recevant
   * un jeton que sa base ne connaît pas. Le suffixe les sépare sans rien à configurer.
   *
   * Même raisonnement et même clé que le cache des sources de skills : c'est le
   * répertoire de données qui identifie une instance.
   */
  sessionCookie: string
}

export interface Paths {
  data: string
  database: string
  attachments: string
  /** Contenu des artefacts que l'agent livre, rangé par empreinte. */
  artifacts: string
  /**
   * Préfixe npm où Solera installe les CLI qu'il gère lui-même.
   *
   * Sous le répertoire de données, et non ailleurs : en Docker c'est déjà le volume
   * monté, donc les CLI survivent au remplacement du conteneur sans qu'il faille en
   * monter un second, et le dossier appartient déjà à l'utilisateur du service.
   */
  agents: string
  worktrees: string
  /**
   * Dossier de travail des fils libres, un sous-dossier vide par conversation.
   *
   * Un fil sans projet n'a pas de répertoire de travail — c'est sa définition — mais un
   * CLI se lance toujours quelque part, et le lancer dans le home donnerait à l'agent
   * la machine entière à lire. On lui donne donc un dossier à lui, vide et jetable,
   * que l'interface n'expose jamais : ni fichiers, ni git, ni terminaux.
   */
  threads: string
  logs: string
  /** Les hôtes de runner : leur log et leur spool, voir `runner-hosts/`. */
  runnerHosts: string
  /** Bibliothèque de skills, voir `skill-library/layout.ts`. */
  skillLibrary: string
  /** Mémoire des agents, un dossier par projet, voir `memory/store.ts`. */
  memory: string
  /**
   * Clones des sources de skills, dans le cache et non dans les données : ils se
   * refont d'un rafraîchissement, et la sauvegarde n'a pas à les transporter.
   */
  skillSourcesCache: string
  /** Un `CODEX_HOME` par compte Codex supplémentaire, voir `codex-accounts/homes.ts`. */
  codexAccounts: string
  /** Un `GROK_HOME` par compte Grok supplémentaire, voir `grok-accounts/homes.ts`. */
  grokAccounts: string
  /** Une connexion par abonnement Claude, pour sa seule jauge, voir `claude-accounts/gauges.ts`. */
  claudeAccounts: string
  /** La clé qui chiffre les secrets en base, hors de la base : voir `secrets/cipher.ts`. */
  secretKey: string
  /** Les clés VAPID du push, voir `push/push-service.ts`. */
  vapidKeys: string
  /** Les terminaux rangés pour survivre à un redémarrage. */
  terminals: string
  /** Les design systems clonés pour Storybook. */
  designSystems: string
  /** Les prototypes, un dossier par design system. */
  prototypes: string
  /** Qui a lancé quel process, pour rattacher un service à son projet : `services/origins.ts`. */
  processOrigins: string
  /** L'état des vérifications des tâches planifiées, un dossier par tâche. */
  scheduleState: string
  /** Les CLI installés pour les conteneurs, montés en lecture seule dans chacun. */
  containerAgents: string
  /** Les dev containers que Solera génère pour un projet qui n'en a pas. */
  devcontainers: string
  /** La confiance donnée au `devcontainer.json` du dépôt de chaque projet (#402). */
  devcontainerTrust: string
  /** Les homes des agents dans les conteneurs, un par compte. */
  containerHomes: string
  /** Les dossiers d'un conteneur éphémère, le temps de sa vie. */
  ephemeral: string
  /** Les lanceurs que Solera écrit pour être appelé de l'extérieur (l'aide d'identifiants git). */
  bin: string
  webRoot: string
}

/**
 * Le fichier d'exemple et l'usage TOML courant écrivent `max_concurrent_sessions`,
 * mais le schéma est en camelCase. Sans cette passe, les clés snake_case étaient
 * silencieusement ignorées et l'utilisateur tournait sur les défauts en croyant
 * ses réglages appliqués. On accepte donc les deux graphies.
 */
function camelizeKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(camelizeKeys)
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, val]) => [
      key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()),
      camelizeKeys(val),
    ]),
  )
}

function xdg(envVar: string, fallback: string): string {
  const fromEnv = process.env[envVar]
  return fromEnv && fromEnv.length > 0 ? fromEnv : join(homedir(), fallback)
}

/**
 * Tout ce qui vit sous le répertoire de données, nommé ici et nulle part ailleurs : un
 * module qui écrit dans les données reçoit son dossier, il n'en compose pas le nom.
 */
export function dataPaths(data: string): Omit<Paths, 'skillSourcesCache' | 'webRoot'> {
  return {
    data,
    database: join(data, 'solera.db'),
    attachments: join(data, 'attachments'),
    artifacts: join(data, 'artifacts'),
    agents: join(data, 'agents'),
    worktrees: join(data, 'worktrees'),
    threads: join(data, 'threads'),
    logs: join(data, 'logs'),
    runnerHosts: join(data, 'runner-hosts'),
    skillLibrary: join(data, 'skill-library'),
    memory: join(data, 'memory'),
    codexAccounts: join(data, 'codex-accounts'),
    grokAccounts: join(data, 'grok-accounts'),
    claudeAccounts: join(data, 'claude-accounts'),
    secretKey: join(data, 'secret.key'),
    vapidKeys: join(data, 'vapid.json'),
    terminals: join(data, 'terminals'),
    designSystems: join(data, 'design-systems'),
    prototypes: join(data, 'prototypes'),
    processOrigins: join(data, 'process-origins'),
    scheduleState: join(data, 'schedule-state'),
    containerAgents: join(data, 'container-agents'),
    devcontainers: join(data, 'devcontainers'),
    devcontainerTrust: join(data, 'devcontainer-trust'),
    containerHomes: join(data, 'container-homes'),
    ephemeral: join(data, 'ephemeral'),
    bin: join(data, 'bin'),
  }
}

function resolvePaths(): Paths {
  const data = process.env.SOLERA_DATA_DIR ?? join(xdg('XDG_DATA_HOME', '.local/share'), 'solera')
  return {
    ...dataPaths(data),
    // Propre à chaque répertoire de données : deux instances sur une machine (un serveur
    // de test à côté du daemon) ont les mêmes identifiants de sources préconfigurées, et
    // ne doivent pas rafraîchir le même clone en même temps.
    skillSourcesCache: join(
      xdg('XDG_CACHE_HOME', '.cache'),
      'solera',
      createHash('sha256').update(data).digest('hex').slice(0, 12),
      'skill-sources',
    ),
    webRoot: process.env.SOLERA_WEB_ROOT ?? join(import.meta.dirname, '../../web/dist'),
  }
}

/**
 * Un fichier de configuration absent est normal : tous les champs ont un défaut.
 * En revanche un fichier présent mais invalide doit faire échouer le démarrage,
 * sinon on tourne silencieusement avec des réglages que l'utilisateur croit appliqués.
 */
export function loadConfig(): Config {
  const configPath =
    process.env.SOLERA_CONFIG ?? join(xdg('XDG_CONFIG_HOME', '.config'), 'solera/config.toml')

  let raw: unknown = {}
  try {
    raw = parseToml(readFileSync(configPath, 'utf8'))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error(`Configuration illisible (${configPath}): ${(err as Error).message}`)
    }
  }

  const parsed = configSchema.safeParse(camelizeKeys(raw))
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n')
    throw new Error(`Configuration invalide (${configPath}):\n${issues}`)
  }

  const config = parsed.data

  // En conteneur, écrire un fichier TOML pour changer l'adresse d'écoute est
  // disproportionné : l'image Docker fixe SOLERA_HOST=0.0.0.0 et l'utilisateur
  // ajuste le port par variable d'environnement.
  if (process.env.SOLERA_HOST) config.server.host = process.env.SOLERA_HOST
  if (process.env.SOLERA_PORT) {
    const port = Number(process.env.SOLERA_PORT)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`SOLERA_PORT invalide: ${process.env.SOLERA_PORT}`)
    }
    config.server.port = port
  }
  if (process.env.SOLERA_AGENT_PORT) {
    const port = Number(process.env.SOLERA_AGENT_PORT)
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error(`SOLERA_AGENT_PORT invalide: ${process.env.SOLERA_AGENT_PORT}`)
    }
    config.server.agentPort = port
  }
  if (process.env.SOLERA_RUNNER_PORT) {
    const port = Number(process.env.SOLERA_RUNNER_PORT)
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error(`SOLERA_RUNNER_PORT invalide: ${process.env.SOLERA_RUNNER_PORT}`)
    }
    config.server.runnerPort = port
  }
  if (process.env.SOLERA_METRICS_PORT) {
    const port = Number(process.env.SOLERA_METRICS_PORT)
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error(`SOLERA_METRICS_PORT invalide: ${process.env.SOLERA_METRICS_PORT}`)
    }
    config.server.metricsPort = port
  }
  if (process.env.SOLERA_AGENT_URL) config.server.agentUrl = process.env.SOLERA_AGENT_URL
  if (process.env.SOLERA_BACKUP_DIR) config.backup.dir = process.env.SOLERA_BACKUP_DIR
  if (process.env.SOLERA_TRUSTED_PROXIES !== undefined) {
    config.server.trustedProxies = parseTrustedProxies(process.env.SOLERA_TRUSTED_PROXIES)
  }
  assertDistinctPorts(config.server)

  const paths = resolvePaths()
  return {
    ...config,
    paths,
    sessionCookie: `solera_session_${createHash('sha256').update(paths.data).digest('hex').slice(0, 8)}`,
  }
}

/**
 * Le port des agents et celui des métriques, quand ils sont ouverts, ne peuvent pas
 * reprendre un port déjà pris : le serveur tomberait sur EADDRINUSE après avoir ouvert
 * l'interface, à moitié démarré. Mieux vaut le dire avant.
 */
export function assertDistinctPorts(server: { port: number; agentPort: number; runnerPort?: number; metricsPort: number }): void {
  const taken = new Map<number, string>([[server.port, 'server.port']])
  for (const [name, port] of [
    ['server.agent_port', server.agentPort],
    ['server.runner_port', server.runnerPort ?? 0],
    ['server.metrics_port', server.metricsPort],
  ] as const) {
    if (port === 0) continue
    const other = taken.get(port)
    if (other) throw new Error(`${name} (${port}) reprend le port de ${other} : donne-lui le sien`)
    taken.set(port, name)
  }
}

/** Le dossier des sauvegardes : celui de la configuration, à défaut `backups/` dans les données. */
export function backupRoot(config: Pick<Config, 'backup' | 'paths'>): string {
  return config.backup.dir || join(config.paths.data, 'backups')
}
