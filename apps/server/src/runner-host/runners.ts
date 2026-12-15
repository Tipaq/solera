import type { AgentKind } from '@solera/protocol'
import type { AgentRunner, RunnerContext } from '../agents/types.js'

/**
 * Les runners que l'hôte sait porter : les mêmes classes que le serveur, sans leur
 * adaptateur, qui reste au serveur (modèles, usage, forks).
 *
 * Chargés à la demande : le SDK de Claude pèse à lui seul la moitié de la mémoire d'un
 * hôte, qui n'a pas à le porter tant qu'aucune session Claude n'y tourne.
 */
export async function createRunner(kind: AgentKind, ctx: RunnerContext): Promise<AgentRunner> {
  switch (kind) {
    case 'claude':
      return new (await import('../agents/claude/runner.js')).ClaudeRunner(ctx)
    case 'codex':
      return new (await import('../agents/codex/runner.js')).CodexRunner(ctx)
    case 'opencode':
      return new (await import('../agents/opencode/runner.js')).OpencodeRunner(ctx)
    case 'grok':
      return new (await import('../agents/grok/runner.js')).GrokRunner(ctx)
  }
}
