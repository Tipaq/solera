import { randomUUID } from 'node:crypto'
import type { AgentConfig, RunnerEvent, RunnerSnapshot, RunnerSpec } from '@solera/protocol'
import { hostTranscripts } from '../agents/claude/transcript.js'
import type { RunnerContext } from '../agents/types.js'
import type { EnvironmentProvider } from '../environments/provider.js'

/**
 * Le `RunnerContext` d'une conversation, reconstruit dans l'hôte de runner (ADR 0006).
 *
 * Les écritures du contexte deviennent des événements de l'hôte, qui passent par le
 * spool. Ses lectures sont des fonctions synchrones d'une configuration : l'hôte n'a pas
 * la base, il rend l'instantané que le serveur a calculé pour cette configuration, ou à
 * défaut le dernier reçu.
 */
export class HostedContext {
  private readonly snapshots: RunnerSnapshot[] = []

  constructor(
    private readonly spec: RunnerSpec,
    snapshot: RunnerSnapshot,
    private readonly environment: EnvironmentProvider,
    private readonly sink: (event: RunnerEvent) => void,
  ) {
    this.remember(snapshot)
  }

  /** Un instantané de plus, reçu avec un `applyConfig`. */
  remember(snapshot: RunnerSnapshot): void {
    const key = JSON.stringify(snapshot.config)
    const known = this.snapshots.findIndex((candidate) => JSON.stringify(candidate.config) === key)
    if (known >= 0) this.snapshots.splice(known, 1)
    this.snapshots.push(snapshot)
    // Le runner ne relit que la configuration qu'il vient de recevoir ou celle qu'il
    // tient : quelques-unes suffisent.
    if (this.snapshots.length > 4) this.snapshots.shift()
  }

  private snapshotFor(config: AgentConfig): RunnerSnapshot {
    const key = JSON.stringify(config)
    return (
      this.snapshots.find((candidate) => JSON.stringify(candidate.config) === key) ??
      (this.snapshots.at(-1) as RunnerSnapshot)
    )
  }

  get latestConfig(): AgentConfig {
    return (this.snapshots.at(-1) as RunnerSnapshot).config
  }

  context(): RunnerContext {
    const spec = this.spec
    return {
      conversationId: spec.conversationId,
      cwd: spec.cwd,
      config: this.latestConfig,
      binary: spec.binary,
      environment: this.environment,
      attachmentsRoot: spec.attachmentsRoot,
      prototypesDir: spec.prototypesDir,
      // Ceux que le serveur a désignés, vus d'ici ; ceux du poste pour un serveur d'avant #653.
      transcripts: spec.transcripts ?? hostTranscripts(),
      processEnv: spec.processEnv,
      resumeSessionId: spec.resumeSessionId,
      autonomous: spec.autonomous ?? false,
      taskGrants: () => spec.taskGrants ?? [],
      resolveMcpServers: (config) => this.snapshotFor(config).mcp,
      projectOverview: (config) => this.snapshotFor(config).projectOverview,
      memoryDir: (config) => this.snapshotFor(config).memoryDir,
      skillRoots: (config) => this.snapshotFor(config).skillRoots,
      maskedInstructionRoots: () => this.snapshots.at(-1)?.maskedInstructionRoots ?? [],
      workTrees: () => this.snapshots.at(-1)?.workTrees ?? [],
      // Calculé par le serveur et arrivé avec le message : voir `withReferences`.
      sessionReferenceContext: (text) => this.references.get(text) ?? null,
      emit: (event, raw) => this.sink({ kind: 'emit', event, ...(raw === undefined ? {} : { raw }) }),
      setStatus: (status) => this.sink({ kind: 'status', status }),
      setAgentSessionId: (sessionId) => this.sink({ kind: 'agentSessionId', sessionId }),
      updateConfig: (config) => this.sink({ kind: 'config', config }),
      openPermissionRequest: (toolName, input) => {
        const requestId = randomUUID()
        this.sink({ kind: 'permission.opened', requestId, toolName, input })
        return requestId
      },
      closePermissionRequest: (requestId, decision) => this.sink({ kind: 'permission.closed', requestId, decision }),
    }
  }

  private readonly references = new Map<string, string | null>()

  /**
   * Le contexte des sessions citées par un message, que le serveur a calculé pour son
   * texte. Le runner le relit par ce texte pendant `send` ou `steer`, peut-être après
   * une attente : il est gardé jusqu'aux messages suivants.
   */
  withReferences(text: string, references: string | null): void {
    this.references.delete(text)
    this.references.set(text, references)
    if (this.references.size > 4) this.references.delete(this.references.keys().next().value as string)
  }
}
