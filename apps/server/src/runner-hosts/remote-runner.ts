import type { AgentConfig, RunnerCall, RunnerEvent, RunnerSnapshot, RunnerSpec } from '@solera/protocol'
import { journalDeath } from '../agents/session-close.js'
import type {
  AgentRunner,
  ElicitationAnswer,
  OutgoingAttachment,
  OutgoingMention,
  PermissionDecision,
  PlanReview,
  QuestionAnswer,
  RunnerContext,
} from '../agents/types.js'

/** Ce par quoi un `RemoteRunner` joint son hôte : la connexion du moment. */
export interface RunnerHostChannel {
  call(conversationId: string, call: RunnerCall): Promise<unknown>
}

/**
 * Un runner qui tourne dans un hôte de runner, vu du serveur (ADR 0006).
 *
 * Il implémente `AgentRunner` en relayant chaque méthode à l'hôte : le gestionnaire de
 * sessions ne voit pas la différence. Dans l'autre sens, il rejoue sur le contexte du
 * serveur ce que le runner a écrit dans le sien, dans l'ordre où l'hôte l'a numéroté.
 */
export class RemoteRunner implements AgentRunner {
  readonly conversationId: string
  private applied: AgentConfig

  constructor(
    private readonly ctx: RunnerContext,
    private readonly host: RunnerHostChannel,
    readonly steersImagesByPath: boolean,
  ) {
    this.conversationId = ctx.conversationId
    this.applied = ctx.config
  }

  get appliedConfig(): AgentConfig {
    return this.applied
  }

  /**
   * Ce que le contexte du serveur dit pour une configuration, calculé ici parce que
   * l'hôte n'a pas la base.
   */
  snapshot(config: AgentConfig): RunnerSnapshot {
    const mcp = this.ctx.resolveMcpServers(config)
    return {
      config,
      mcp: { servers: mcp.servers, failures: mcp.failures },
      projectOverview: this.ctx.projectOverview(config),
      memoryDir: this.ctx.memoryDir(config),
      skillRoots: this.ctx.skillRoots(config),
      maskedInstructionRoots: this.ctx.maskedInstructionRoots(),
      workTrees: this.ctx.workTrees?.() ?? [],
    }
  }

  private spec(): RunnerSpec {
    const ctx = this.ctx
    const taskGrants = ctx.taskGrants?.() ?? []
    return {
      conversationId: ctx.conversationId,
      cwd: ctx.cwd,
      binary: ctx.binary,
      attachmentsRoot: ctx.attachmentsRoot,
      prototypesDir: ctx.prototypesDir,
      ...(ctx.processEnv ? { processEnv: ctx.processEnv } : {}),
      resumeSessionId: ctx.resumeSessionId,
      ...(ctx.transcripts
        ? { transcripts: { ...ctx.transcripts, configDir: ctx.environment.pathInside(ctx.transcripts.configDir) } }
        : {}),
      ...(ctx.autonomous ? { autonomous: true } : {}),
      ...(taskGrants.length > 0 ? { taskGrants } : {}),
    }
  }

  /** Rejoue un événement de l'hôte sur le contexte du serveur. */
  apply(event: RunnerEvent): void {
    switch (event.kind) {
      case 'emit':
        this.ctx.emit(event.event, event.raw)
        return
      case 'status':
        this.ctx.setStatus(event.status)
        return
      case 'agentSessionId':
        this.ctx.setAgentSessionId(event.sessionId)
        return
      case 'config':
        this.ctx.updateConfig(event.config)
        return
      case 'permission.opened':
        this.ctx.openPermissionRequest(event.toolName, event.input, event.requestId)
        return
      case 'permission.closed':
        this.ctx.closePermissionRequest(event.requestId, event.decision)
        return
      case 'applied':
        this.applied = event.config
        return
    }
  }

  /**
   * L'hôte est perdu et ne reviendra pas : le runner est mort avec lui. Même chemin que
   * la mort d'un CLI (`reportUnexpectedExit`) : le statut d'abord, qui fait libérer la
   * session, puis le journal.
   */
  lost(message: string): void {
    this.ctx.setStatus('error')
    journalDeath(this.ctx, { type: 'error', code: 'runner_host_lost', message, recoverable: false })
  }

  /** Un appel dont la réponse ne compte pas : l'hôte la rend nulle. */
  private async call(call: RunnerCall): Promise<void> {
    await this.host.call(this.conversationId, call)
  }

  /**
   * Un appel qui rend un booléen. L'hôte n'est pas de confiance : une réponse d'une autre
   * forme est une erreur, et non un `true` qu'on croirait sur parole.
   */
  private async ask(call: RunnerCall): Promise<boolean> {
    const value = await this.host.call(this.conversationId, call)
    if (typeof value !== 'boolean') throw new Error(`runner host answered ${call.method} with ${typeof value}`)
    return value
  }

  private message(text: string, attachments: OutgoingAttachment[], mentions: OutgoingMention[], skills: string[]) {
    return {
      text,
      attachments,
      mentions,
      skills,
      references: this.ctx.sessionReferenceContext?.(text, this.applied) ?? null,
    }
  }

  async start(): Promise<void> {
    await this.call({ method: 'start', spec: this.spec(), snapshot: this.snapshot(this.ctx.config) })
  }

  async send(text: string, attachments: OutgoingAttachment[], mentions: OutgoingMention[], skills: string[]): Promise<void> {
    await this.call({ method: 'send', ...this.message(text, attachments, mentions, skills) })
  }

  steer(text: string, attachments: OutgoingAttachment[], mentions: OutgoingMention[], skills: string[]): Promise<boolean> {
    return this.ask({ method: 'steer', ...this.message(text, attachments, mentions, skills) })
  }

  applyConfig(config: AgentConfig): Promise<boolean> {
    return this.ask({ method: 'applyConfig', snapshot: this.snapshot(config) })
  }

  async reloadSkillLibrary(): Promise<void> {
    await this.call({ method: 'reloadSkillLibrary' })
  }

  async suggestedTitle(): Promise<string | null> {
    const value = await this.host.call(this.conversationId, { method: 'suggestedTitle' })
    return typeof value === 'string' ? value : null
  }

  async interrupt(): Promise<void> {
    await this.call({ method: 'interrupt' })
  }

  resolvePermission(requestId: string, decision: PermissionDecision): Promise<boolean> {
    return this.ask({ method: 'resolvePermission', requestId, decision })
  }

  answerQuestion(requestId: string, answer: QuestionAnswer): Promise<boolean> {
    return this.ask({ method: 'answerQuestion', requestId, answer })
  }

  resolveElicitation(requestId: string, answer: ElicitationAnswer): Promise<boolean> {
    return this.ask({ method: 'resolveElicitation', requestId, answer })
  }

  reviewPlan(requestId: string, review: PlanReview): Promise<boolean> {
    return this.ask({ method: 'reviewPlan', requestId, review })
  }

  compact(): Promise<boolean> {
    return this.ask({ method: 'compact' })
  }

  stopBackgroundTask(taskId: string): Promise<boolean> {
    return this.ask({ method: 'stopBackgroundTask', taskId })
  }

  async stop(): Promise<void> {
    // Un hôte injoignable n'empêche pas l'arrêt côté serveur : il arrêtera le runner
    // lui-même, sur le `release` de la prochaine connexion.
    await this.call({ method: 'stop' }).catch(() => undefined)
  }
}
