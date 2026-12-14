import type { AgentKind } from '@solera/protocol'
import { ClaudeRunner } from '../agents/claude/runner.js'
import { CodexRunner } from '../agents/codex/runner.js'
import { GrokRunner } from '../agents/grok/runner.js'
import { OpencodeRunner } from '../agents/opencode/runner.js'
import type { AgentRunner, RunnerContext } from '../agents/types.js'

/**
 * Les runners que l'hôte sait porter : les mêmes classes que le serveur, sans leur
 * adaptateur, qui reste au serveur (modèles, usage, forks).
 */
export function createRunner(kind: AgentKind, ctx: RunnerContext): AgentRunner {
  switch (kind) {
    case 'claude':
      return new ClaudeRunner(ctx)
    case 'codex':
      return new CodexRunner(ctx)
    case 'opencode':
      return new OpencodeRunner(ctx)
    case 'grok':
      return new GrokRunner(ctx)
  }
}
