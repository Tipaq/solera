import { and, eq, inArray, isNull } from 'drizzle-orm'
import { conversations, projects, type ConversationRow, type Db } from '@solera/db'
import type { Paths } from '../../config.js'
import { copyTranscript, hostTranscripts } from '../../agents/claude/transcript.js'
import { claudeTranscripts } from '../../agents/claude/transcript-home.js'

/** Ce que la migration a déplacé, pour le journal du serveur. */
export interface LeftHost {
  projects: number
  conversations: number
  transcripts: number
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
 * Les fils d'une tâche Savoir ou Instance restent sur la machine : leur lieu n'est pas
 * monté dans le pod des fils, et le résolveur les refuse en disant pourquoi.
 *
 * Sans effet une fois faite : aucune ligne ne revient sur la machine dans un cluster.
 */
export async function leaveTheHost(db: Db, paths: Paths, cwdOf: (conversation: ConversationRow) => string | null): Promise<LeftHost> {
  const moving = db
    .select()
    .from(conversations)
    .where(and(eq(conversations.toolchain, 'machine'), isNull(conversations.place)))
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
  return { projects: movedProjects, conversations: ids.length, transcripts }
}
