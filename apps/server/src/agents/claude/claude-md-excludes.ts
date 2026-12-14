// Sorti de `instructions/store.ts`, qui lit la base : le runner de Claude tourne aussi
// dans l'hôte de runner (ADR 0006), qui n'embarque pas la base.

/** Caractères spéciaux de picomatch, pour qu'un chemin compte pour lui-même. */
function escapeGlob(path: string): string {
  return path.replace(/[\\*?[\]{}()!+@]/g, '\\$&')
}

/**
 * Motifs `claudeMdExcludes` qui masquent à Claude les consignes du dépôt.
 *
 * Bornés aux dossiers donnés : un motif sans racine masquerait aussi le `CLAUDE.md` de
 * `~/.claude`, sondé sur Claude Code 2.1.286.
 */
export function claudeMdExcludes(roots: string[]): string[] {
  const bases = new Set(roots.map((root) => escapeGlob(root.replace(/\/+$/, ''))))
  return [...bases].flatMap((base) => [
    `${base}/**/CLAUDE.md`,
    `${base}/**/CLAUDE.local.md`,
    `${base}/**/AGENTS.md`,
  ])
}
