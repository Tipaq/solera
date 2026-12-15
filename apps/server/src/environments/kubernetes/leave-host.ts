import { and, eq, inArray, isNull, ne, or } from 'drizzle-orm'
import { conversations, projects, type ConversationRow, type Db } from '@solera/db'
import type { Paths } from '../../config.js'
import { copyTranscript, hostTranscripts } from '../../agents/claude/transcript.js'
import { claudeTranscripts } from '../../agents/claude/transcript-home.js'

/** Ce que la migration a déplacé, pour le journal du serveur. */
export interface LeftHost {
  projects: number
  conversations: number
  transcripts: number
  /**
   * Les sessions Claude non archivées passées au dev container sans compte Claude de
   * Solera : elles tournaient sur la connexion du HOME de Solera, que le pod n'a pas, et
   * seront refusées (`devcontainer_claude_account`) tant qu'on ne leur en choisit pas un.
   */
  withoutClaudeAccount: string[]
}

/**
 * Dans un cluster, plus rien ne tourne dans le pod de Solera (#408) : les projets et les
 * sessions restés sur la machine passent au dev container, au même profil. Un projet
 * sans `devcontainer.json` aura son pod sur l'image par défaut, un fil sans projet celui
 * des fils.
 *
 * Une session Claude ouverte reprenait son transcript dans le HOME de Solera ; dans le
 * pod, le CLI le cherche dans le dossier de Claude de l'utilisateur, sur le volume de
 * données : il y est copié, l'original laissé en place. Une session confinée avait
 * déjà son pod, et ses transcripts au même endroit.
 *
 * Les fils d'une tâche Instance restent sur la machine : le dossier de l'instance n'est
 * monté dans aucun pod, et le résolveur les refuse en disant pourquoi. Ceux d'une tâche
 * Savoir passent au pod des fils, qui monte le vault (#729).
 *
 * Une session Claude sans compte de Solera n'en reçoit pas d'office : la migration la
 * signale, et son refus dira d'en choisir un.
 *
 * Sans effet une fois faite : aucune ligne ne revient sur la machine dans un cluster.
 */
export async function leaveTheHost(db: Db, paths: Paths, cwdOf: (conversation: ConversationRow) => string | null): Promise<LeftHost> {
  const moving = db
    .select()
    .from(conversations)
    .where(and(eq(conversations.toolchain, 'machine'), or(isNull(conversations.place), ne(conversations.place, 'instance'))))
    .all()
  let transcripts = 0
  for (const conversation of moving) {
    if (conversation.agent !== 'claude' || conversation.profile !== 'open' || !conversation.agentSessionId) continue
    const cwd = cwdOf(conversation)
    if (cwd === null) continue
    const into = claudeTranscripts(paths, { ...conversation, toolchain: 'devcontainer' })
    // Un transcript manquant ou illisible coûte la mémoire du CLI, pas la session : Solera garde son journal.
    const copied = await copyTranscript(cwd, cwd, conversation.agentSessionId, hostTranscripts(), into).catch((err: unknown) => {
      console.warn(`[environments] transcript de ${conversation.id} non copié dans le pod :`, err)
      return false
    })
    if (copied) transcripts++
  }
  const movedProjects = db.update(projects).set({ toolchain: 'devcontainer' }).where(eq(projects.toolchain, 'machine')).run().changes
  const ids = moving.map((conversation) => conversation.id)
  for (let start = 0; start < ids.length; start += 500) {
    db.update(conversations)
      .set({ toolchain: 'devcontainer' })
      .where(inArray(conversations.id, ids.slice(start, start + 500)))
      .run()
  }
  const withoutClaudeAccount = moving
    .filter((conversation) => conversation.agent === 'claude' && conversation.archivedAt === null && !accountOf(conversation.config))
    .map((conversation) => conversation.id)
  return { projects: movedProjects, conversations: ids.length, transcripts, withoutClaudeAccount }
}

/** Le compte Claude que la configuration d'une session désigne ; null sans lui, ou illisible. */
function accountOf(config: string): string | null {
  try {
    const account = (JSON.parse(config) as { account?: unknown }).account
    return typeof account === 'string' && account !== '' ? account : null
  } catch {
    return null
  }
}
