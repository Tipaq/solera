/**
 * Ce qu'est un outil, d'après son nom, pour les outils des CLI eux-mêmes.
 *
 * Les adaptateurs ramènent leurs outils aux noms de Claude Code (`ApplyPatch` pour
 * l'`apply_patch` d'OpenCode, par exemple) ; quelques noms bruts passent encore, dans
 * les fils des sous-agents, et sont reconnus ici avec les autres. Tester un nom à la
 * main ailleurs, c'est en oublier un. Les outils de Solera se reconnaissent par
 * `isSoleraTool`.
 */
export type ToolKind = 'write' | 'edit' | 'multiEdit' | 'notebook' | 'patch' | 'read' | 'search' | 'web' | 'shell'

const KINDS: Record<string, ToolKind> = {
  Write: 'write',
  write: 'write',
  Edit: 'edit',
  edit: 'edit',
  MultiEdit: 'multiEdit',
  NotebookEdit: 'notebook',
  ApplyPatch: 'patch',
  apply_patch: 'patch',
  Read: 'read',
  ViewImage: 'read',
  LS: 'read',
  Glob: 'search',
  Grep: 'search',
  WebFetch: 'web',
  WebSearch: 'web',
  Bash: 'shell',
}

export function toolKind(name: string): ToolKind | null {
  return Object.hasOwn(KINDS, name) ? KINDS[name]! : null
}

/** Un outil qui écrit des fichiers : son entrée dit ce qu'il change. */
export function isWriteTool(name: string): boolean {
  const kind = toolKind(name)
  return kind === 'write' || kind === 'edit' || kind === 'multiEdit' || kind === 'notebook' || kind === 'patch'
}
