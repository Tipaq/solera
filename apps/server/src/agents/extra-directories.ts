import type { AgentConfig } from '@solera/protocol'
import type { RunnerContext } from './types.js'

/** Les dossiers hors du cwd que l'agent reçoit, vus de l'hôte. */
export interface ExtraDirectories {
  /** Ceux que l'agent écrit : les réglages, les worktrees, les prototypes, la mémoire. */
  writable: string[]
  /** Ceux qu'il ne fait que lire : les pièces jointes. */
  readable: string[]
}

/**
 * Les dossiers à ouvrir à l'agent hors de son dossier de travail, décidés ici pour les
 * quatre CLI. Chaque runner les traduit ensuite dans son protocole, tels que le CLI les
 * voit (`pathInside`).
 *
 * Chaque runner faisait sa liste, et elles avaient dérivé : Codex n'ouvrait pas la
 * mémoire, OpenCode pas les worktrees, Grok rien du tout. Les racines de skills n'y sont
 * pas : chaque CLI a sa façon propre de les recevoir (plugins, `skills/extraRoots`…).
 *
 * Relu à chaque appel : les worktrees se créent en cours de session, la mémoire se
 * coupe à chaud.
 */
export function extraDirectories(
  ctx: Pick<RunnerContext, 'attachmentsRoot' | 'prototypesDir' | 'memoryDir' | 'workTrees'>,
  config: AgentConfig,
): ExtraDirectories {
  const memoryDir = ctx.memoryDir(config)
  return {
    writable: [...new Set([
      ...config.additionalDirectories,
      ...(ctx.workTrees?.() ?? []),
      ...(ctx.prototypesDir ? [ctx.prototypesDir] : []),
      ...(memoryDir ? [memoryDir] : []),
    ])],
    readable: [ctx.attachmentsRoot],
  }
}

/** Tous les dossiers ouverts, pour un CLI qui ne distingue pas lecture et écriture. */
export function allExtraDirectories(dirs: ExtraDirectories): string[] {
  return [...new Set([...dirs.writable, ...dirs.readable])]
}
