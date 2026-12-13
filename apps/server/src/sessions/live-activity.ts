import { basename } from 'node:path'
import { isSpawnTool, type SessionActivity, type SoleraEvent, type ToolPresentation } from '@solera/protocol'
import { clip } from '../text.js'

/**
 * Ce qu'une session fait en ce moment, tiré de son flux d'événements (#452) : le dernier
 * outil appelé, ce sur quoi il porte, le dernier fichier modifié et les sous-agents en
 * vol. Les lignes de carte, la page carte et le graphe n'ont que ça à montrer d'un tour
 * en cours, sans s'abonner au journal de chaque session.
 *
 * En mémoire seulement : l'activité appartient au tour, et meurt avec lui. Elle est nulle
 * avant le premier appel d'un tour : un écran n'a alors rien à montrer de plus que le statut.
 * Un sous-agent lancé en fond cesse d'être compté au retour de son appel, qui n'attend pas
 * sa fin : les travaux de fond ont leur compteur dans le statut (`background`).
 */

/** Au-delà, la cible d'un appel ne tient plus sur une ligne de carte. */
const TARGET_MAX = 120

/** Une poussée par seconde et par session au plus : les lignes n'ont que faire de chaque appel. */
export const ACTIVITY_THROTTLE_MS = 1_000

const PATH_KEYS = ['file_path', 'notebook_path', 'path', 'file']
const PATTERN_KEYS = ['pattern', 'query']
const OTHER_KEYS = ['url', 'skill', 'uri', 'name']

function field(input: unknown, key: string): string | null {
  if (!input || typeof input !== 'object') return null
  const value = (input as Record<string, unknown>)[key]
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function firstField(input: unknown, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = field(input, key)
    if (value) return value
  }
  return null
}

/** Le premier fichier d'une modification Codex (`Edit` à `changes`, sans chemin à plat). */
function firstChange(input: unknown): string | null {
  const changes = input && typeof input === 'object' ? (input as Record<string, unknown>).changes : null
  return Array.isArray(changes) ? field(changes[0], 'path') : null
}

/**
 * Ce sur quoi porte un appel, en clair et sans guillemets : le web les ajoute selon
 * l'outil. Un fichier se réduit à son nom, une commande à sa première ligne.
 */
export function activityTarget(name: string, input: unknown, presentation?: ToolPresentation): string | null {
  const target = (() => {
    if (isSpawnTool(name)) return field(input, 'description') ?? field(input, 'prompt')
    const command = field(input, 'command')
    if (command) return command.split('\n')[0]!.trim()
    const pattern = firstField(input, PATTERN_KEYS)
    if (pattern) return pattern
    const path = firstField(input, PATH_KEYS) ?? presentation?.paths?.[0] ?? firstChange(input)
    if (path) return basename(path)
    return firstField(input, OTHER_KEYS) ?? presentation?.title?.trim() ?? null
  })()
  return target ? clip(target, TARGET_MAX) : null
}

interface Tracked {
  activity: SessionActivity | null
  /** L'appel affiché, que `tool.input_updated` peut encore préciser. */
  toolCallId: string | null
  subagents: Set<string>
  /** Les appels faits par un sous-agent : leurs fichiers modifiés ne sont pas ceux de la session. */
  nested: Set<string>
  timer: NodeJS.Timeout | null
  /** Un changement arrivé pendant la fenêtre, à pousser à son terme. */
  dirty: boolean
}

export class LiveActivity {
  private readonly tracked = new Map<string, Tracked>()

  constructor(
    private readonly publish: (conversationId: string, activity: SessionActivity | null) => void,
    private readonly throttleMs = ACTIVITY_THROTTLE_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /** L'activité en cours, pour l'instantané d'un socket qui arrive. */
  current(conversationId: string): SessionActivity | null {
    return this.tracked.get(conversationId)?.activity ?? null
  }

  observe(conversationId: string, event: SoleraEvent): void {
    switch (event.type) {
      case 'turn.started':
      case 'turn.completed':
      case 'session.ended':
        this.clear(conversationId)
        return
      case 'tool.started': {
        // Les appels d'un sous-agent restent les siens : la session, elle, attend l'appel qui l'a lancé.
        const entry = this.entry(conversationId)
        if (event.parentToolCallId !== null) {
          entry.nested.add(event.toolCallId)
          return
        }
        if (isSpawnTool(event.name)) entry.subagents.add(event.toolCallId)
        entry.toolCallId = event.toolCallId
        this.set(conversationId, entry, {
          tool: event.name,
          target: activityTarget(event.name, event.input, event.presentation),
          agentType: isSpawnTool(event.name) ? field(event.input, 'subagent_type') : null,
          at: this.now(),
        })
        return
      }
      case 'tool.input_updated': {
        const entry = this.tracked.get(conversationId)
        if (!entry?.activity || entry.toolCallId !== event.toolCallId) return
        const tool = event.name ?? entry.activity.tool
        this.set(conversationId, entry, {
          tool,
          target: activityTarget(tool, event.input, event.presentation) ?? entry.activity.target,
          agentType: isSpawnTool(tool) ? (field(event.input, 'subagent_type') ?? entry.activity.agentType) : null,
        })
        return
      }
      case 'tool.completed': {
        const entry = this.tracked.get(conversationId)
        entry?.nested.delete(event.toolCallId)
        if (!entry?.subagents.delete(event.toolCallId) || !entry.activity) return
        this.set(conversationId, entry, {})
        return
      }
      case 'file.edited': {
        const entry = this.tracked.get(conversationId)
        if (!entry?.activity || entry.nested.has(event.toolCallId)) return
        this.set(conversationId, entry, { file: event.path })
        return
      }
      default:
        return
    }
  }

  /** Hors d'un tour : rien à dire. Poussé sans attendre, la ligne doit s'éteindre avec le tour. */
  clear(conversationId: string): void {
    const entry = this.tracked.get(conversationId)
    if (!entry) return
    if (entry.timer) clearTimeout(entry.timer)
    this.tracked.delete(conversationId)
    if (entry.activity) this.publish(conversationId, null)
  }

  private entry(conversationId: string): Tracked {
    let entry = this.tracked.get(conversationId)
    if (!entry) {
      entry = { activity: null, toolCallId: null, subagents: new Set(), nested: new Set(), timer: null, dirty: false }
      this.tracked.set(conversationId, entry)
    }
    return entry
  }

  private set(conversationId: string, entry: Tracked, patch: Partial<SessionActivity>): void {
    entry.activity = {
      tool: '',
      target: null,
      agentType: null,
      file: null,
      at: this.now(),
      ...entry.activity,
      ...patch,
      subagents: entry.subagents.size,
    }
    this.schedule(conversationId, entry)
  }

  /** Le premier changement part tout de suite, les suivants au terme de la fenêtre. */
  private schedule(conversationId: string, entry: Tracked): void {
    if (entry.timer) {
      entry.dirty = true
      return
    }
    this.publish(conversationId, entry.activity)
    const tick = () => {
      if (!entry.dirty) {
        entry.timer = null
        return
      }
      entry.dirty = false
      this.publish(conversationId, entry.activity)
      entry.timer = setTimeout(tick, this.throttleMs)
      entry.timer.unref?.()
    }
    entry.timer = setTimeout(tick, this.throttleMs)
    entry.timer.unref?.()
  }
}
