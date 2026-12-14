import { z } from 'zod'

/**
 * Accord durable d'une tâche planifiée (D15, #689) : un « toujours autoriser » donné
 * pendant un tir, gardé sur la tâche et rejoué aux tirs suivants, visible et révocable
 * sur sa page.
 *
 * Un accord n'est jamais un mode : il ne touche ni au mode de permission ni au sandbox,
 * et le bypass reste interdit (`autonomousConfig`, `isBypassConfig`). Il ne doit pas non
 * plus y revenir par accumulation. D'où sa forme étroite : l'outil et sa cible exacte
 * (la commande, le chemin, l'URL), jamais « tout le shell » ni « toutes les éditions ».
 * Un outil sans cible ne s'accorde en entier que s'il figure sur une liste blanche
 * d'outils qui n'exécutent ni n'écrivent rien d'eux-mêmes (`WHOLE_TOOL`), ou s'il est
 * MCP. La cible ignore le dossier courant (`cwd` de Codex) : un tir part souvent d'un
 * worktree neuf, et la même commande doit y être reconnue.
 *
 * Pendant le tir où il est donné, l'accord vaut pour le CLI comme un « pour la session » :
 * Claude y applique alors ses propres suggestions (`Bash(npm test:*)`), plus larges que
 * la cible gardée. Seule la cible exacte passe aux tirs suivants. Une demande d'élargir le sandbox
 * (`Permissions` de Codex) ne s'accorde jamais durablement.
 *
 * Solera l'applique lui-même, avant d'ouvrir la demande (`PendingInteractions`) : la
 * même règle vaut pour les quatre CLI, sans rien écrire dans leurs réglages, et une
 * révocation vaut dès la demande suivante.
 */
export interface TaskGrantRule {
  toolName: string
  /** La cible exacte : commande, chemin ou URL. Null : l'outil entier. */
  match: string | null
}

/** Au-delà, la tâche refuse un accord de plus : une liste aussi longue ne se relit plus. */
export const MAX_TASK_GRANTS = 50

/** Les outils qui ne s'accordent jamais durablement : un élargissement du sandbox, une sortie de plan. */
const NEVER_DURABLE = new Set(['Permissions', 'ExitPlanMode', 'AskUserQuestion'])

/**
 * Les seuls outils accordables en entier, sans cible : ils lisent, cherchent ou tiennent
 * une liste, sans rien exécuter ni écrire d'eux-mêmes. Liste blanche à dessein : un outil
 * inconnu, ou que l'adaptateur n'a pas su nommer, exige une cible, et un nouvel outil qui
 * écrit ne devient pas accordable en entier par oubli. Les outils MCP le sont aussi, un à
 * un : c'est leur nom qui s'accorde, choisi sur la demande par une personne.
 */
const WHOLE_TOOL = new Set(['Read', 'Grep', 'Glob', 'LS', 'WebSearch', 'ToolSearch', 'TodoWrite', 'TodoRead'])

function wholeToolGrantable(toolName: string): boolean {
  // `mcp__serveur__outil` chez Claude, `serveur/outil` chez opencode et Grok (`describeTool`).
  return WHOLE_TOOL.has(toolName) || toolName.startsWith('mcp__') || /^[^/\s]+\/[^/\s]+$/.test(toolName)
}

const MAX_MATCH_CHARS = 2000

function target(input: unknown): string | null {
  if (typeof input !== 'object' || input === null) return null
  const fields = input as Record<string, unknown>
  const command = Array.isArray(fields.command) && fields.command.every((part) => typeof part === 'string')
    ? fields.command.join(' ')
    : fields.command
  for (const value of [command, fields.file_path, fields.filePath, fields.notebook_path, fields.path, fields.url]) {
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return null
}

/**
 * L'accord qu'un « toujours autoriser » donnerait pour cet appel ; null quand l'appel ne
 * peut pas s'accorder durablement (voir `TaskGrantRule`).
 */
export function taskGrantFor(toolName: string, input: unknown): TaskGrantRule | null {
  if (toolName === '' || NEVER_DURABLE.has(toolName)) return null
  // Un appel qui vise plusieurs cibles (un `apply_patch` d'opencode sur plusieurs fichiers)
  // n'a pas de cible exacte : l'accorder pour la première laisserait passer les autres.
  if (typeof input === 'object' && input !== null) {
    const patterns = (input as Record<string, unknown>).patterns
    if (Array.isArray(patterns) && patterns.length > 1) return null
  }
  const match = target(input)
  if (match !== null) return match.length > MAX_MATCH_CHARS ? null : { toolName, match }
  return wholeToolGrantable(toolName) ? { toolName, match: null } : null
}

/** Vrai quand l'un des accords couvre cet appel : même outil, même cible exacte. */
export function taskGrantCovers(grants: readonly TaskGrantRule[], toolName: string, input: unknown): boolean {
  const wanted = taskGrantFor(toolName, input)
  if (!wanted) return false
  return grants.some((grant) => grant.toolName === wanted.toolName && grant.match === wanted.match)
}

export const taskGrantRuleSchema = z.object({
  toolName: z.string(),
  match: z.string().nullable(),
})

/** Un accord tel que la page de la tâche le montre. */
export interface TaskGrantDto extends TaskGrantRule {
  id: string
  /** Le compte qui a cliqué ; null s'il a été supprimé depuis. */
  grantedBy: string | null
  grantedAt: number
  /** La session où il a été donné, pour y remonter ; null si elle a disparu. */
  conversationId: string | null
}
