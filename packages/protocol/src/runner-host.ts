import { z } from 'zod'
import { agentConfigSchema } from './agent-config.js'
import { conversationStatusSchema } from './api.js'
import { elicitationActionSchema, elicitationContentSchema } from './elicitation.js'
import { soleraEventSchema } from './events.js'
import { mcpServerSchema } from './mcp.js'
import { taskGrantRuleSchema } from './task-grants.js'

/**
 * Le protocole entre le serveur et un hôte de runner (ADR 0006).
 *
 * L'hôte appelle le serveur par WebSocket et porte les runners d'un environnement ; le
 * serveur lui confie des conversations et relaie les méthodes d'`AgentRunner`. Tout ce
 * que l'hôte envoie est validé ici : il tourne dans la frontière de l'agent, il n'est
 * pas de confiance.
 *
 * À incrémenter à chaque changement qu'une version précédente ne saurait pas lire. Le
 * serveur accepte cette version et la précédente (`RUNNER_PROTOCOL_MIN`), et la CI fait
 * tourner un hôte de la version N-1 contre le serveur N.
 */
export const RUNNER_PROTOCOL_VERSION = 2
export const RUNNER_PROTOCOL_MIN = Math.max(1, RUNNER_PROTOCOL_VERSION - 1)

/** Le chemin de la connexion, sur l'adresse que les agents joignent déjà. */
export const RUNNER_CONNECT_PATH = '/api/v1/runners/connect'

/** Distinct des jetons MCP et des jetons d'API : trois familles, trois préfixes. */
export const RUNNER_TOKEN_PREFIX = 'solera_runner_'

/**
 * Les codes de fermeture que le serveur pose sur la connexion. L'hôte ne réessaie pas
 * après un refus de jeton ou de version : réessayer ne changerait rien.
 */
export const RUNNER_CLOSE = {
  /** Jeton absent, inconnu ou révoqué. */
  unauthorized: 4401,
  /** Version de protocole que ce serveur ne lit pas ; la raison dit laquelle il attend. */
  unsupportedProtocol: 4426,
  /** Message illisible ou hors de la portée de l'hôte : il est coupé. */
  invalidMessage: 4400,
  /** Un autre hôte s'est connecté avec le même jeton. */
  replaced: 4409,
} as const

const attachmentSchema = z.object({
  id: z.string(),
  filename: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number(),
  path: z.string(),
  inlineImage: z.boolean(),
})

const mentionSchema = z.object({
  relativePath: z.string(),
  path: z.string(),
  name: z.string(),
})

/**
 * Ce que le serveur calcule pour une configuration, à la place des lectures synchrones
 * du `RunnerContext` : l'hôte n'a pas la base. Envoyé au lancement et à chaque
 * `applyConfig`, avec la configuration qu'il décrit.
 */
export const runnerSnapshotSchema = z.object({
  config: agentConfigSchema,
  mcp: z.object({
    servers: z.array(mcpServerSchema),
    failures: z.array(z.object({ name: z.string(), error: z.string() })),
  }),
  projectOverview: z.string().nullable(),
  memoryDir: z.string().nullable(),
  skillRoots: z.array(z.string()),
  maskedInstructionRoots: z.array(z.string()),
  workTrees: z.array(z.string()),
})
export type RunnerSnapshot = z.infer<typeof runnerSnapshotSchema>

/** Les données du `RunnerContext` d'une conversation, figées à son lancement. */
export const runnerSpecSchema = z.object({
  conversationId: z.string(),
  cwd: z.string(),
  binary: z.string(),
  attachmentsRoot: z.string(),
  prototypesDir: z.string().nullable(),
  processEnv: z.record(z.string(), z.string()).optional(),
  resumeSessionId: z.string().nullable(),
  /**
   * Où le CLI range ses transcripts, vu de l'environnement de l'hôte : dans un conteneur,
   * le `CLAUDE_CONFIG_DIR` que Solera y monte, et non celui de l'hôte (#653). Absent (un
   * serveur d'avant) : celui du process de l'hôte.
   */
  transcripts: z.object({ configDir: z.string(), searchById: z.boolean().optional() }).optional(),
  /** Une session sans personne devant l'écran (D15) ; absent : non. */
  autonomous: z.boolean().optional(),
  /**
   * Les accords durables de la tâche (#689), lus au lancement : sur un hôte, un accord
   * révoqué pendant le tir vaut encore jusqu'au suivant. Absent : aucun.
   */
  taskGrants: z.array(taskGrantRuleSchema).optional(),
})
export type RunnerSpec = z.infer<typeof runnerSpecSchema>

const permissionDecisionSchema = z.object({
  decision: z.enum(['allowed', 'denied']),
  scope: z.enum(['once', 'session']),
  decidedBy: z.string().nullable(),
})

const message = {
  text: z.string(),
  attachments: z.array(attachmentSchema),
  mentions: z.array(mentionSchema),
  skills: z.array(z.string()),
  /** `sessionReferenceContext`, calculé par le serveur pour ce texte. */
  references: z.string().nullable(),
}

/** Une méthode d'`AgentRunner`, appelée par le serveur. */
export const runnerCallSchema = z.discriminatedUnion('method', [
  z.object({ method: z.literal('start'), spec: runnerSpecSchema, snapshot: runnerSnapshotSchema }),
  z.object({ method: z.literal('send'), ...message }),
  z.object({ method: z.literal('steer'), ...message }),
  z.object({ method: z.literal('applyConfig'), snapshot: runnerSnapshotSchema }),
  z.object({ method: z.literal('reloadSkillLibrary') }),
  z.object({ method: z.literal('suggestedTitle') }),
  z.object({ method: z.literal('interrupt') }),
  z.object({ method: z.literal('compact') }),
  z.object({ method: z.literal('resolvePermission'), requestId: z.string(), decision: permissionDecisionSchema }),
  z.object({
    method: z.literal('answerQuestion'),
    requestId: z.string(),
    answer: z.object({
      status: z.enum(['answered', 'cancelled']),
      answers: z.record(z.string(), z.array(z.string())),
      decidedBy: z.string().nullable(),
    }),
  }),
  z.object({
    method: z.literal('resolveElicitation'),
    requestId: z.string(),
    answer: z.object({ action: elicitationActionSchema, content: elicitationContentSchema, decidedBy: z.string().nullable() }),
  }),
  z.object({
    method: z.literal('reviewPlan'),
    requestId: z.string(),
    review: z.object({
      decision: z.enum(['approved', 'rejected']),
      followUpMode: z.string().nullable(),
      decidedBy: z.string().nullable(),
    }),
  }),
  z.object({ method: z.literal('stopBackgroundTask'), taskId: z.string() }),
  z.object({ method: z.literal('stop') }),
])
export type RunnerCall = z.infer<typeof runnerCallSchema>
export type RunnerMethod = RunnerCall['method']

/**
 * Ce qu'un runner écrit dans son contexte, devenu événement de l'hôte. Passe par le
 * spool : il survit à une coupure et n'arrive qu'une fois au journal.
 */
export const runnerEventSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('emit'), event: soleraEventSchema, raw: z.unknown().optional() }),
  z.object({ kind: z.literal('status'), status: conversationStatusSchema }),
  z.object({ kind: z.literal('agentSessionId'), sessionId: z.string() }),
  /** `updateConfig` : une configuration que la session a changée d'elle-même. */
  z.object({ kind: z.literal('config'), config: agentConfigSchema }),
  /** L'identifiant vient de l'hôte : rien de synchrone ne traverse la connexion. */
  z.object({ kind: z.literal('permission.opened'), requestId: z.string(), toolName: z.string(), input: z.unknown() }),
  z.object({ kind: z.literal('permission.closed'), requestId: z.string(), decision: permissionDecisionSchema }),
  /** La configuration sous laquelle le runner tourne réellement (`appliedConfig`). */
  z.object({ kind: z.literal('applied'), config: agentConfigSchema }),
])
export type RunnerEvent = z.infer<typeof runnerEventSchema>

/** Une erreur rendue par une méthode, avec de quoi la reconstruire côté serveur. */
export const runnerErrorSchema = z.object({
  message: z.string(),
  /** Code et statut d'une `HttpError`, que l'interface traduit. */
  code: z.string().optional(),
  statusCode: z.number().optional(),
  params: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
})
export type RunnerError = z.infer<typeof runnerErrorSchema>

/**
 * Les capacités qu'un serveur annonce dans son `welcome`, au-delà de la version du
 * protocole. Un hôte n'envoie un message facultatif que si le serveur l'a annoncé : un
 * serveur plus ancien couperait la connexion sur un message qu'il ne connaît pas, et un
 * hôte plus ancien ignore la liste.
 */
export const RUNNER_FEATURES = {
  /** Le serveur reçoit les messages `log` et les réécrit dans son journal (#668). */
  log: 'log',
  /**
   * La contre-pression des flux de processus (#749), annoncée des deux côtés : par le
   * serveur dans son `welcome`, par l'hôte dans son `hello`. Chacun n'envoie `process.ack`
   * qu'à un pair qui l'a annoncée, et n'attend les siens que de lui.
   */
  flow: 'flow',
} as const

/**
 * Les octets bruts d'un flux de processus qu'un côté envoie sans accusé de l'autre, avec
 * `RUNNER_FEATURES.flow` : au-delà, l'hôte cesse de lire la sortie du processus, et le
 * serveur fait attendre qui écrit sur son entrée.
 */
export const RUNNER_PROCESS_WINDOW = 1_048_576

/**
 * L'API de processus de l'hôte (v2, #637) : l'hôte d'un pod ou d'un conteneur lance et
 * possède tous les processus de son environnement (terminaux, services, actions,
 * sondes), pas seulement les CLI de ses runners. Le serveur choisit l'identifiant de
 * chaque processus ; les flux voyagent en base64, la sortie d'un pseudo-terminal en
 * texte déjà décodé.
 *
 * Ces messages ne passent pas par le spool : un processus qui n'est pas un runner ne
 * survit pas à son serveur. L'hôte garde leur sortie le temps d'une coupure courte, et
 * les tue au-delà du délai de grâce.
 */
export const RUNNER_PROCESS_PROTOCOL = 2

/** Taille d'un morceau de flux, encodé, au-delà de laquelle le message est refusé. */
export const RUNNER_PROCESS_CHUNK_MAX = 1_048_576

const processIdSchema = z.string().min(1).max(64)
const processChunkSchema = z.string().max(RUNNER_PROCESS_CHUNK_MAX)
/** Un nom de signal POSIX ; l'hôte refuse ceux que son système ne connaît pas. */
const signalSchema = z.string().regex(/^SIG[A-Z0-9]+$/)

/** Ce que le serveur demande à l'hôte pour un processus. */
const processServerMessages = [
  z.object({
    t: z.literal('process.spawn'),
    id: processIdSchema,
    command: z.string().min(1),
    args: z.array(z.string()),
    /** Chemin vu de l'environnement ; absent : le dossier de l'hôte. */
    cwd: z.string().optional(),
    /** Ajouté à l'environnement de l'hôte, qui le complète. */
    env: z.record(z.string(), z.string()).optional(),
    /** Présent : un pseudo-terminal, dont la sortie arrive en `process.data`. */
    pty: z.object({ name: z.string(), cols: z.number().int().positive(), rows: z.number().int().positive() }).optional(),
  }),
  /** Des octets pour son entrée ; pour un pseudo-terminal, du texte en UTF-8. */
  z.object({ t: z.literal('process.stdin'), id: processIdSchema, data: processChunkSchema }),
  z.object({ t: z.literal('process.end'), id: processIdSchema }),
  z.object({ t: z.literal('process.resize'), id: processIdSchema, cols: z.number().int().positive(), rows: z.number().int().positive() }),
  /** Avec `RUNNER_FEATURES.flow` : des octets de sa sortie que le serveur a fait suivre. */
  z.object({ t: z.literal('process.ack'), id: processIdSchema, bytes: z.number().int().positive() }),
  /**
   * Un signal au groupe du processus. SIGTERM et SIGHUP sont suivis de SIGKILL au groupe
   * entier s'il vit encore après le délai de l'hôte : ce que faisait `reap.ts`.
   */
  z.object({ t: z.literal('process.kill'), id: processIdSchema, signal: signalSchema }),
  /**
   * Des processus que le serveur ne connaît pas (un serveur redémarré, un `kill` pendant
   * une coupure) : à tuer comme par `process.kill`, sans plus rien en rendre.
   */
  z.object({ t: z.literal('process.release'), ids: z.array(processIdSchema) }),
] as const

/** Ce que l'hôte rend d'un processus. */
const processHostMessages = [
  z.object({ t: z.literal('process.output'), id: processIdSchema, stream: z.enum(['stdout', 'stderr']), data: processChunkSchema }),
  z.object({ t: z.literal('process.data'), id: processIdSchema, data: processChunkSchema }),
  /** Avec `RUNNER_FEATURES.flow` : des octets de son entrée que le processus a reçus. */
  z.object({ t: z.literal('process.ack'), id: processIdSchema, bytes: z.number().int().positive() }),
  /** Sa fin, après toute sa sortie. `error` : il n'a pas démarré (introuvable, dossier absent). */
  z.object({
    t: z.literal('process.exit'),
    id: processIdSchema,
    code: z.number().int().nullable(),
    signal: signalSchema.nullable(),
    error: z.string().max(4096).optional(),
  }),
] as const

/** Taille d'une ligne de log au-delà de laquelle le serveur coupe l'hôte ; l'hôte tronque bien avant. */
export const RUNNER_LOG_LINE_MAX = 4096
/** Lignes par message `log`. */
export const RUNNER_LOG_BATCH_MAX = 200
/** Longueur d'une source (label de CLI) et d'un identifiant de conversation dans une ligne de log. */
export const RUNNER_LOG_SOURCE_MAX = 64
export const RUNNER_LOG_CONVERSATION_MAX = 128
/** Lignes perdues qu'un seul message `log` peut annoncer. */
export const RUNNER_LOG_DROPPED_MAX = 100_000

/** Une ligne que l'hôte a écrite dans son fichier de log, relayée au serveur. */
export const runnerLogLineSchema = z.object({
  /** L'heure de l'hôte, en millisecondes. */
  at: z.number(),
  level: z.enum(['info', 'warn', 'error']),
  /** `host` pour l'hôte lui-même, sinon le label du CLI qui a écrit sur stderr. */
  source: z.string().min(1).max(RUNNER_LOG_SOURCE_MAX),
  conversationId: z.string().max(RUNNER_LOG_CONVERSATION_MAX).optional(),
  text: z.string().max(RUNNER_LOG_LINE_MAX),
})
export type RunnerLogLine = z.infer<typeof runnerLogLineSchema>

export const runnerHostMessageSchema = z.discriminatedUnion('t', [
  z.object({
    t: z.literal('hello'),
    protocol: z.number().int(),
    /** Version de Solera de l'hôte, pour les journaux et l'écran. */
    version: z.string(),
    /** Les conversations dont l'hôte porte encore un runner : à rattacher. */
    conversations: z.array(z.string()),
    /** v2 : les processus qu'il porte encore ; le serveur relâche ceux qu'il ne connaît pas. */
    processes: z.array(processIdSchema).optional(),
    /** Voir `RUNNER_FEATURES` ; absent chez un hôte qui n'en a aucune. */
    features: z.array(z.string()).optional(),
  }),
  z.object({ t: z.literal('event'), seq: z.number().int().positive(), conversationId: z.string(), event: runnerEventSchema }),
  /** La réponse à un `call` : `error` présent si la méthode a échoué, `value` sinon. */
  z.object({ t: z.literal('result'), id: z.number().int(), value: z.unknown().optional(), error: runnerErrorSchema.optional() }),
  /**
   * Des lignes de log de l'hôte, hors spool : perdues si la connexion tombe. `dropped`
   * compte celles que l'hôte a jetées depuis le message précédent (tampon plein, débit).
   * Seulement si le serveur a annoncé `RUNNER_FEATURES.log`.
   */
  z.object({
    t: z.literal('log'),
    lines: z.array(runnerLogLineSchema).max(RUNNER_LOG_BATCH_MAX),
    dropped: z.number().int().nonnegative().max(RUNNER_LOG_DROPPED_MAX),
  }),
  ...processHostMessages,
])
export type RunnerHostMessage = z.infer<typeof runnerHostMessageSchema>

export const runnerServerMessageSchema = z.discriminatedUnion('t', [
  /** `ackedSeq` : la dernière séquence écrite au journal ; l'hôte renvoie le reste. */
  z.object({
    t: z.literal('welcome'),
    protocol: z.number().int(),
    ackedSeq: z.number().int(),
    /** Voir `RUNNER_FEATURES` ; absent chez un serveur qui n'en a aucune. */
    features: z.array(z.string()).optional(),
  }),
  z.object({ t: z.literal('ack'), seq: z.number().int() }),
  z.object({ t: z.literal('call'), id: z.number().int(), conversationId: z.string(), call: runnerCallSchema }),
  /** Conversations que le serveur ne rattache pas : leurs runners sont à arrêter. */
  z.object({ t: z.literal('release'), conversations: z.array(z.string()) }),
  ...processServerMessages,
])
export type RunnerServerMessage = z.infer<typeof runnerServerMessageSchema>
