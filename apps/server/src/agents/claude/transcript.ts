import { appendFile, cp, mkdir, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { SessionStore } from '@anthropic-ai/claude-agent-sdk'
import type { ContentBlock, SoleraEvent } from '@solera/protocol'
import { toWorkspacePath } from '../paths.js'
import { editedPath } from './file-edits.js'
import { TranscriptReader } from './transcript-reader.js'

/**
 * Lecture et traduction d'un transcript de session Claude Code.
 *
 * Le CLI persiste chaque session en JSONL sous
 * `$CLAUDE_CONFIG_DIR/projects/<slug-du-cwd>/<sessionId>.jsonl`. Importer une session
 * commencée hors de Solera demande de reconstruire le journal depuis ce fichier
 * (invariant I2 : le journal est la seule source d'affichage), avec la même
 * traduction que le flux vivant de `ClaudeRunner.translate`.
 *
 * Ce n'est pas une copie : le CLI relit toujours le fichier complet à la reprise,
 * Solera n'en tire que son affichage. Les `raw` conservent l'entrée de transcript,
 * dont l'`uuid` sert de point de coupe à un fork ultérieur (invariant I3).
 */

/**
 * Provenance des `raw` issus d'un transcript relu sur disque, par opposition au flux
 * vivant du SDK : mêmes formes aujourd'hui, mais deux sources qui peuvent diverger.
 */
export const TRANSCRIPT_RAW_FORMAT = 'claude-transcript@1'

/** Ce que le journal reçoit pour une entrée traduite. */
export interface TranslatedEvent {
  ts: number
  event: SoleraEvent
  raw?: unknown
}

export interface TranscriptEntry {
  type?: unknown
  subtype?: unknown
  uuid?: unknown
  timestamp?: unknown
  isSidechain?: unknown
  isMeta?: unknown
  isCompactSummary?: unknown
  message?: { id?: unknown; model?: unknown; content?: unknown }
  toolUseResult?: { type?: unknown; agentId?: unknown }
  compactMetadata?: { trigger?: unknown; preTokens?: unknown; postTokens?: unknown }
}

/**
 * Où le CLI d'une session range ses transcripts, vu de l'hôte.
 *
 * Sur l'hôte, sous `$CLAUDE_CONFIG_DIR` (ou `~/.claude`), au nom du cwd. Dans un dev
 * container, sous le dossier de configuration que Solera lui monte (`containerEnv`), au
 * nom du cwd **tel que le conteneur le voit** : `-mnt-c-…` sous Windows natif, quand
 * l'hôte dirait `C--…` (#154).
 */
export interface TranscriptHome {
  /** Le `CLAUDE_CONFIG_DIR` de la session, en chemin de l'hôte. */
  configDir: string
  /** Le cwd de l'hôte tel que le CLI le voit : c'est lui qui nomme le dossier. */
  cwdInside(hostCwd: string): string
  /**
   * Le dossier n'appartient qu'aux sessions d'un conteneur : un transcript absent du
   * dossier attendu y est cherché par son identifiant dans les autres. Un conteneur
   * réutilisé sans les montages de Solera voit le projet ailleurs qu'à `cwdInside`.
   */
  searchById?: boolean
}

/** Les transcripts du CLI de l'hôte, relus à chaque appel : les tests changent `CLAUDE_CONFIG_DIR`. */
export function hostTranscripts(): TranscriptHome {
  return { configDir: process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), cwdInside: (cwd) => cwd }
}

/**
 * Le nom du dossier d'un cwd, tel que le CLI l'écrit : chaque caractère non
 * alphanumérique devient un tiret.
 */
export function transcriptFolderName(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-')
}

/**
 * Emplacement du fichier de session, là où le CLI l'écrit pour ce cwd. Le SDK ne fournit
 * pas de lecture du transcript (seulement `listSessions`/`getSessionInfo`), d'où cette
 * résolution.
 */
export function transcriptPath(cwd: string, sessionId: string, home: TranscriptHome = hostTranscripts()): string {
  return join(home.configDir, 'projects', transcriptFolderName(home.cwdInside(cwd)), `${sessionId}.jsonl`)
}

/**
 * Le fichier de session tel qu'on le trouve : au dossier attendu, et pour un foyer qui
 * le permet, à défaut dans un autre dossier de projet. Le chemin attendu quand il n'est
 * nulle part.
 */
export async function locateTranscript(cwd: string, sessionId: string, home: TranscriptHome = hostTranscripts()): Promise<string> {
  const expected = transcriptPath(cwd, sessionId, home)
  if (!home.searchById || (await isFile(expected))) return expected
  const projects = join(home.configDir, 'projects')
  const folders = await readdir(projects).catch(() => [] as string[])
  for (const folder of folders) {
    const candidate = join(projects, folder, `${sessionId}.jsonl`)
    if (await isFile(candidate)) return candidate
  }
  return expected
}

async function isFile(path: string): Promise<boolean> {
  return stat(path).then(
    (stats) => stats.isFile(),
    () => false,
  )
}

/**
 * Le dossier d'un transcript, présenté au SDK comme un `sessionStore` : `getSessionInfo`
 * et `forkSession` ne lisent sinon que le `CLAUDE_CONFIG_DIR` du serveur, figé à leur
 * premier appel. La clé de projet qu'il calcule est ignorée : il la tirerait du cwd de
 * l'hôte, quand le dossier porte celui que le CLI a vu.
 */
function transcriptStore(folder: string): SessionStore {
  return {
    load: async ({ sessionId, subpath }) => {
      if (subpath) return null
      const entries = await readJsonl(join(folder, `${sessionId}.jsonl`))
      return entries.length > 0 ? (entries as Awaited<ReturnType<SessionStore['load']>>) : null
    },
    append: async ({ sessionId, subpath }, entries) => {
      if (subpath || entries.length === 0) return
      await mkdir(folder, { recursive: true })
      await appendFile(join(folder, `${sessionId}.jsonl`), entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''), {
        mode: 0o600,
      })
    },
  }
}

/**
 * Ce que `getSessionInfo` et `forkSession` reçoivent pour trouver la session : le cwd sur
 * l'hôte, où le SDK cherche comme le CLI ; ailleurs, le dossier du transcript.
 */
export async function sessionLookup(
  cwd: string,
  sessionId: string,
  home: TranscriptHome = hostTranscripts(),
): Promise<{ dir: string } | { sessionStore: SessionStore }> {
  if (!home.searchById) return { dir: cwd }
  return { sessionStore: transcriptStore(dirname(await locateTranscript(cwd, sessionId, home))) }
}

/**
 * Recopie une session sous le dossier d'un autre cwd, pour qu'elle y reprenne.
 *
 * Le CLI retrouverait la session par son seul identifiant (essayé le 2026-10-26 avec la
 * 2.1.302), mais il continuerait d'écrire dans l'ancien dossier, et tout ce que Solera
 * lit du transcript (resynchronisation, fork) le cherche sous le cwd courant. Copiée,
 * la session est reprise et prolongée là : le CLI préfère le fichier du cwd quand les
 * deux existent. Le dossier de même nom, qui tient les transcripts des sous-agents,
 * part avec. Une copie déjà présente n'est pas écrasée, et l'original reste où il est.
 * Elle sert aussi à passer d'un foyer à l'autre, de l'hôte au pod d'un projet (#408).
 *
 * Faux quand il n'y avait rien à copier.
 */
export async function copyTranscript(
  fromCwd: string,
  toCwd: string,
  sessionId: string,
  home: TranscriptHome = hostTranscripts(),
  /** Le foyer où la session reprend, quand elle change d'environnement ; par défaut le même. */
  toHome: TranscriptHome = home,
): Promise<boolean> {
  const from = await locateTranscript(fromCwd, sessionId, home)
  const to = transcriptPath(toCwd, sessionId, toHome)
  if (from === to) return true
  await mkdir(dirname(to), { recursive: true })
  try {
    await cp(from, to, { force: false, errorOnExist: false })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw err
  }
  await cp(from.replace(/\.jsonl$/, ''), to.replace(/\.jsonl$/, ''), {
    recursive: true,
    force: false,
    errorOnExist: false,
  }).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err
  })
  return true
}

/** Les entrées du transcript, ou une liste vide si le fichier n'existe pas. */
export async function readTranscript(
  cwd: string,
  sessionId: string,
  home: TranscriptHome = hostTranscripts(),
): Promise<TranscriptEntry[]> {
  return readJsonl(await locateTranscript(cwd, sessionId, home))
}

async function readJsonl(path: string): Promise<TranscriptEntry[]> {
  const reader = await TranscriptReader.open(path)
  if (!reader) return []
  try {
    const entries: TranscriptEntry[] = []
    for await (const { entry } of reader.lines(0, await reader.prefix(0))) if (entry) entries.push(entry)
    return entries
  } catch {
    // Comme un fichier absent, une lecture impossible ne fournit aucun historique.
    return []
  } finally {
    await reader.file.close()
  }
}

/**
 * Les fils de sous-agents de la session, indexés par l'appel qui les a lancés.
 *
 * Le CLI les écrit à part, dans `<sessionId>/subagents/agent-<agentId>.jsonl`, sans y
 * répéter l'appel d'origine : le lien passe par l'`agentId` que le transcript principal
 * joint au résultat de l'appel `Task`. Sans cette relecture, une conversation
 * resynchronisée perd tout ce que ses sous-agents ont fait.
 */
export async function readSubAgentTranscripts(
  cwd: string,
  sessionId: string,
  entries: TranscriptEntry[],
  home: TranscriptHome = hostTranscripts(),
): Promise<Map<string, TranscriptEntry[]>> {
  const dir = join((await locateTranscript(cwd, sessionId, home)).replace(/\.jsonl$/, ''), 'subagents')
  const threads = new Map<string, TranscriptEntry[]>()

  // Un sous-agent peut en lancer un autre, et l'appel ne figure alors que dans le
  // fichier du premier : la découverte repart donc de chaque fil relu, jusqu'à ce
  // qu'aucun nouveau ne se présente.
  let frontier = entries
  while (frontier.length > 0) {
    const found: TranscriptEntry[] = []
    for (const [agentId, toolCallId] of spawnedAgents(frontier)) {
      if (threads.has(toolCallId)) continue
      const parsed = await readJsonl(join(dir, `agent-${agentId}.jsonl`))
      // Un sous-agent encore en cours, ou d'une version de CLI qui n'écrivait pas ces
      // fichiers, ne laisse rien : le reste de l'import n'en dépend pas.
      if (parsed.length === 0) continue
      threads.set(toolCallId, parsed)
      found.push(...parsed)
    }
    frontier = found
  }

  return threads
}

/**
 * Les sous-agents lancés depuis ces entrées, de leur `agentId` vers l'appel qui les a
 * lancés.
 *
 * L'`agentId` est porté par l'entrée, l'identifiant d'appel par un bloc : une entrée
 * qui groupe plusieurs résultats ne permet donc pas de dire lequel est l'appel de
 * sous-agent, et rien ne vaut mieux qu'un rattachement au hasard, qui rendrait tout un
 * fil invisible sans rien signaler.
 */
export function spawnedAgents(entries: TranscriptEntry[]): Map<string, string> {
  const spawned = new Map<string, string>()
  for (const entry of entries) {
    const agentId = entry.toolUseResult?.agentId
    if (typeof agentId !== 'string') continue
    const content = entry.message?.content
    if (!Array.isArray(content)) continue

    const results = (content as Record<string, unknown>[]).filter(
      (block) => block.type === 'tool_result' && typeof block.tool_use_id === 'string',
    )
    const only = results.length === 1 ? results[0] : undefined
    if (only) spawned.set(agentId, only.tool_use_id as string)
  }
  return spawned
}

export function entryTs(entry: TranscriptEntry): number {
  const parsed = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : NaN
  return Number.isFinite(parsed) ? parsed : Date.now()
}

/**
 * Les commandes locales (`/compact`, `/model`...) sont enregistrées comme des messages
 * utilisateur balisés : ce sont des ordres au CLI, pas des choses dites à l'agent.
 */
function isLocalCommand(text: string): boolean {
  return text.startsWith('<command-') || text.startsWith('<local-command-')
}

/**
 * Marqueur écrit par le CLI quand un tour est coupé, sous les formes
 * `[Request interrupted by user]` et `[Request interrupted by user for tool use]`.
 *
 * Le transcript l'enregistre comme un message utilisateur, mais personne ne l'a écrit :
 * c'est la trace de l'interruption. Repris tel quel, il apparaissait dans le fil comme
 * une chose que l'utilisateur aurait dite, une fois de plus à chaque interruption.
 *
 * Ancré aux deux bouts : un message qui cite le marqueur pour en parler, lui, est bien
 * un message.
 */
const INTERRUPT_MARKER = /^\[Request interrupted by user[^\]]*\]$/

interface ToolUse {
  /** Le fichier que l'appel modifie, calculé au départ : l'entrée elle-même ne se garde pas. */
  path: string | null
  startedAt: number
}

/**
 * Ce que le traducteur retient entre deux entrées. Sérialisable, pour qu'une
 * synchronisation reprenne au milieu d'un transcript sans relire ce qui précède.
 */
export interface TranscriptTranslationState {
  pendingTools: [string, ToolUse][]
  model: string | null
  inTurn: boolean
  count: number
}

/**
 * Traduit les entrées d'un transcript en événements de journal.
 *
 * Miroir de `ClaudeRunner.translate`, aux différences près du format persisté : les
 * frontières de tour viennent de `system/turn_duration` (le message `result` du flux
 * n'est pas écrit dans le fichier), et les compteurs de tokens ne sont pas repris,
 * le transcript ne portant pas les totaux par tour.
 *
 * `sidechains` porte les fils de sous-agents, indexés par l'appel qui les a lancés.
 * Leurs événements sont fusionnés par horodatage : le CLI les écrit dans des fichiers
 * séparés, mais ils appartiennent au même journal que le fil principal.
 */
export function translateTranscript(
  entries: TranscriptEntry[],
  cwd: string,
  sidechains: Map<string, TranscriptEntry[]> = new Map(),
): { events: TranslatedEvent[]; model: string | null } {
  const main = translateThread(entries, cwd, null)
  if (sidechains.size === 0) return main

  const events = [...main.events]
  for (const [toolCallId, sideEntries] of sidechains) {
    events.push(...translateThread(sideEntries, cwd, toolCallId).events)
  }

  // Tri stable : deux événements de même horodatage gardent l'ordre dans lequel leur
  // fil les a produits, ce que la milliseconde du transcript ne suffit pas à départager.
  const order = new Map(events.map((event, index) => [event, index]))
  events.sort((a, b) => a.ts - b.ts || (order.get(a) ?? 0) - (order.get(b) ?? 0))

  return { events, model: main.model }
}

/**
 * Le traducteur d'un fil et d'un seul : le principal (`thread` nul) ou celui d'un
 * sous-agent. Il avance entrée par entrée, et `snapshot` rend de quoi le recréer au
 * même point.
 *
 * Les frontières de tour et les compactions n'appartiennent qu'au fil principal : un
 * sous-agent travaille *dans* un tour, il n'en ouvre pas.
 */
export function transcriptTranslator(cwd: string, thread: string | null, saved?: TranscriptTranslationState) {
  const pendingTools = new Map<string, ToolUse>(saved?.pendingTools)
  let model: string | null = saved?.model ?? null
  let inTurn = saved?.inTurn ?? false
  let count = saved?.count ?? 0

  const snapshot = (): TranscriptTranslationState => ({ pendingTools: [...pendingTools], model, inTurn, count })
  const translate = (entry: TranscriptEntry): TranslatedEvent[] => {
    const events: TranslatedEvent[] = []
    // Les versions de CLI qui écrivaient les tours de sous-agent en ligne dans le
    // fichier principal les marquent ainsi. Repris comme fil principal, le prompt du
    // sous-agent s'afficherait comme une chose que l'utilisateur aurait dite.
    if (thread === null && entry.isSidechain === true) return events
    const ts = entryTs(entry)

    if (entry.type === 'assistant') {
      const message = entry.message
      if (!message || !Array.isArray(message.content)) return events
      if (typeof message.model === 'string' && message.model !== '<synthetic>') {
        model = message.model
      }

      const blocks: ContentBlock[] = []
      for (const block of message.content as Record<string, unknown>[]) {
        if (block.type === 'text' && typeof block.text === 'string') {
          blocks.push({ type: 'text', text: block.text })
        } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
          blocks.push({ type: 'thinking', text: block.thinking })
        } else if (block.type === 'tool_use' && typeof block.id === 'string') {
          const name = typeof block.name === 'string' ? block.name : ''
          pendingTools.set(block.id, { path: editedPath(name, block.input), startedAt: ts })
          blocks.push({ type: 'tool_use', toolCallId: block.id, name, input: block.input })
          events.push({
            ts,
            event: {
              type: 'tool.started',
              toolCallId: block.id,
              name,
              input: block.input,
              parentToolCallId: thread,
            },
            raw: block,
          })
        }
      }

      if (blocks.length > 0 && typeof message.id === 'string') {
        events.push({
          ts,
          event: {
            type: 'message.completed',
            messageId: message.id,
            role: 'assistant',
            blocks,
            parentToolCallId: thread,
          },
          raw: entry,
        })
      }
      return events
    }

    if (entry.type === 'user') {
      if (entry.isMeta === true || entry.isCompactSummary === true) return events
      const content = entry.message?.content

      if (Array.isArray(content)) {
        let handled = false
        for (const block of content as Record<string, unknown>[]) {
          if (block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue
          handled = true
          const started = pendingTools.get(block.tool_use_id)
          pendingTools.delete(block.tool_use_id)

          const isError = block.is_error === true
          events.push({
            ts,
            event: {
              type: 'tool.completed',
              toolCallId: block.tool_use_id,
              output: block.content ?? null,
              isError,
              durationMs: started ? Math.max(ts - started.startedAt, 0) : 0,
            },
            raw: block,
          })

          const path = started && !isError ? started.path : null
          if (path !== null) {
            events.push({
              ts,
              event: {
                type: 'file.edited',
                toolCallId: block.tool_use_id,
                path: toWorkspacePath(cwd, path),
                // L'existence antérieure du fichier n'est plus observable après coup :
                // c'est le résultat conservé par le CLI qui dit si c'était une création.
                action: entry.toolUseResult?.type === 'create' ? 'created' : 'modified',
              },
            })
          }
        }
        if (handled) return events
      }

      const text =
        typeof content === 'string'
          ? content
          : Array.isArray(content)
            ? (content as Record<string, unknown>[])
                .filter((block) => block.type === 'text' && typeof block.text === 'string')
                .map((block) => block.text as string)
                .join('\n')
            : ''
      if (!text.trim() || isLocalCommand(text) || INTERRUPT_MARKER.test(text.trim())) return events

      // Un sous-agent n'ouvre pas de tour : il travaille dans celui de son parent,
      // et le sien ferait clignoter l'indicateur d'activité du fil principal.
      if (!inTurn && thread === null) {
        events.push({ ts, event: { type: 'turn.started' } })
        inTurn = true
      }
      events.push({
        ts,
        event: {
          type: 'message.completed',
          messageId: typeof entry.uuid === 'string' ? entry.uuid : `import-${count + events.length}`,
          role: 'user',
          blocks: [{ type: 'text', text }],
          parentToolCallId: thread,
        },
        raw: entry,
      })
      return events
    }

    if (entry.type === 'system' && thread === null) {
      // Sans condition sur `inTurn` : une resynchronisation peut reprendre au milieu
      // d'un tour dont l'ouverture est déjà au journal, et sa clôture doit passer.
      if (entry.subtype === 'turn_duration') {
        // Le transcript ne porte ni coût ni totaux de tokens par tour : les compteurs
        // repartent de zéro pour la partie importée, plutôt que d'inventer des chiffres.
        events.push({
          ts,
          event: {
            type: 'turn.completed',
            stopReason: 'imported',
            costUsd: 0,
            inputTokens: 0,
            outputTokens: 0,
            cacheCreationTokens: 0,
            cacheReadTokens: 0,
          },
        })
        inTurn = false
      } else if (entry.subtype === 'compact_boundary') {
        const meta = entry.compactMetadata
        events.push({
          ts,
          event: {
            type: 'context.compacted',
            trigger: meta?.trigger === 'manual' || meta?.trigger === 'auto' ? meta.trigger : 'unknown',
            preTokens: typeof meta?.preTokens === 'number' ? meta.preTokens : null,
            postTokens: typeof meta?.postTokens === 'number' ? meta.postTokens : null,
          },
          raw: entry,
        })
      }
    }
    // Tout le reste (mode, last-prompt, file-history-*, attachment...) est un état
    // interne du CLI sans traduction dans le fil.
    return events
  }

  return {
    snapshot,
    push(entry: TranscriptEntry): TranslatedEvent[] {
      const events = translate(entry)
      count += events.length
      return events
    },
    /**
     * Un transcript qui s'arrête en plein tour vient d'une session interrompue : sans
     * clôture, le fil rejoué garderait l'indicateur d'activité allumé.
     */
    finish(ts: number): TranslatedEvent[] {
      if (!inTurn) return []
      inTurn = false
      return [{ ts, event: { type: 'session.ended', reason: 'interrupted' } }]
    },
  }
}

function translateThread(entries: TranscriptEntry[], cwd: string, thread: string | null) {
  const translator = transcriptTranslator(cwd, thread)
  const events = entries.flatMap((entry) => translator.push(entry))
  events.push(...translator.finish(events.at(-1)?.ts ?? Date.now()))
  return { events, model: translator.snapshot().model }
}
