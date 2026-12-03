import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { and, eq, isNull } from 'drizzle-orm'
import { conversations, instructions, projects, users, writeTransaction, type Db, type InstructionsRow } from '@solera/db'
import {
  MAX_INSTRUCTIONS_CHARS,
  REPO_INSTRUCTION_FILES,
  type InstructionsAuthorDto,
  type InstructionsMode,
  type RepoInstructionFile,
  type RepoInstructionFileDto,
} from '@solera/protocol'

/**
 * SOLERA.md : lecture, écriture, et ce qu'on en injecte aux CLI.
 *
 * Le contenu vit en base, une ligne `global` et une par projet. Les outils MCP y écrivent
 * par `rewriteInstructions` (`instructions/mcp-tools.ts`) ; le `.mjs` le lit encore pour
 * `read_instructions`, et doit rester d'accord sur la résolution du mode.
 */

export const GLOBAL_INSTRUCTIONS_ID = 'global'

/** Les fichiers de consignes présents à la racine d'un dossier, dans l'ordre de préférence. */
export function repoInstructionFiles(workspacePath: string): RepoInstructionFile[] {
  return REPO_INSTRUCTION_FILES.filter((name) => existsSync(join(workspacePath, name)))
}

export async function readRepoInstructionFiles(
  workspacePath: string,
): Promise<RepoInstructionFileDto[]> {
  const found = await Promise.all(
    REPO_INSTRUCTION_FILES.map(async (path) => {
      const content = await readFile(join(workspacePath, path), 'utf8').catch(() => null)
      return content === null ? null : { path, content }
    }),
  )
  return found.filter((file) => file !== null)
}

/**
 * Le mode en vigueur pour un projet.
 *
 * Un projet d'avant le réglage n'en a pas : il garde ce qu'il faisait, c'est-à-dire les
 * fichiers du dépôt quand il en a. Sans fichier, Solera ne change rien non plus, la
 * partie projet étant vide ; c'est la première écriture qui fixe alors le mode.
 */
export function resolveInstructionsMode(project: {
  instructionsMode: InstructionsMode | null
  workspacePath: string
}): InstructionsMode {
  if (project.instructionsMode) return project.instructionsMode
  return repoInstructionFiles(project.workspacePath).length > 0 ? 'repo' : 'solera'
}

export function readInstructions(db: Db, projectId: string | null): InstructionsRow | undefined {
  return db
    .select()
    .from(instructions)
    .where(eq(instructions.id, projectId ?? GLOBAL_INSTRUCTIONS_ID))
    .get()
}

export function writeInstructions(
  db: Db,
  projectId: string | null,
  content: string,
  userId: string,
): InstructionsRow {
  const row: InstructionsRow = {
    id: projectId ?? GLOBAL_INSTRUCTIONS_ID,
    projectId,
    content,
    updatedAt: Date.now(),
    updatedByUserId: userId,
    updatedByConversationId: null,
  }
  db.insert(instructions)
    .values(row)
    .onConflictDoUpdate({
      target: instructions.id,
      set: {
        content: row.content,
        updatedAt: row.updatedAt,
        updatedByUserId: row.updatedByUserId,
        updatedByConversationId: null,
      },
    })
    .run()
  return row
}

/**
 * Réécrit une partie de SOLERA.md d'après sa version courante, dans une transaction : une
 * édition calculée sur un contenu qu'une autre session vient de changer ne doit pas
 * effacer ce changement. `transform` rend le nouveau contenu, ou `{ error }`.
 *
 * `fixMode` fixe à `solera` le mode d'un projet d'avant le réglage, comme le fait la
 * route : un `AGENTS.md` apparu plus tard ferait sinon taire ce qui vient d'être écrit.
 */
export function rewriteInstructions(
  db: Db,
  input: {
    projectId: string | null
    transform: (current: string) => string | { error: string }
    author: { userId: string | null; conversationId: string | null }
    fixMode: boolean
  },
): { content: string } | { error: string } {
  return writeTransaction(db, (tx) => {
    const id = input.projectId ?? GLOBAL_INSTRUCTIONS_ID
    const current = tx.select({ content: instructions.content }).from(instructions).where(eq(instructions.id, id)).get()
    const result = input.transform(current?.content ?? '')
    if (typeof result !== 'string') return result
    if (result.length > MAX_INSTRUCTIONS_CHARS) {
      return {
        error: `SOLERA.md dépasserait ${MAX_INSTRUCTIONS_CHARS} caractères dans cette portée (${result.length}). Elle entre dans le contexte de chaque session : resserre-la.`,
      }
    }
    const written = {
      content: result,
      updatedAt: Date.now(),
      updatedByUserId: input.author.userId,
      updatedByConversationId: input.author.conversationId,
    }
    tx.insert(instructions)
      .values({ id, projectId: input.projectId, ...written })
      .onConflictDoUpdate({ target: instructions.id, set: written })
      .run()
    if (input.fixMode && input.projectId) {
      tx.update(projects)
        .set({ instructionsMode: 'solera' })
        .where(and(eq(projects.id, input.projectId), isNull(projects.instructionsMode)))
        .run()
    }
    return { content: result }
  })
}

export function instructionsAuthor(
  db: Db,
  row: InstructionsRow | undefined,
): InstructionsAuthorDto | null {
  if (!row) return null
  if (row.updatedByConversationId) {
    const conversation = db
      .select({ title: conversations.title, projectId: conversations.projectId })
      .from(conversations)
      .where(eq(conversations.id, row.updatedByConversationId))
      .get()
    return {
      kind: 'session',
      conversationId: row.updatedByConversationId,
      projectId: conversation?.projectId ?? null,
      title: conversation?.title ?? null,
    }
  }
  if (row.updatedByUserId) {
    const user = db
      .select({ name: users.displayName })
      .from(users)
      .where(eq(users.id, row.updatedByUserId))
      .get()
    if (user) return { kind: 'user', name: user.name }
  }
  return null
}

interface AppendixInput {
  /** Null pour un fil libre : seules les consignes globales le concernent. */
  projectId: string | null
  mode: InstructionsMode
  /** L'agent a-t-il les outils SOLERA.md du serveur MCP sous la main. */
  soleraMcp: boolean
}

/**
 * Le bloc à ajouter au prompt système : la consigne de langue, puis SOLERA.md.
 *
 * La consigne de langue part toujours, avec ou sans serveur MCP et consignes écrites :
 * nos prompts internes et les messages des outils sont en français, et sans elle un agent
 * s'y aligne au lieu de suivre la langue de la personne. Le rappel des outils part même quand les deux parties sont vides : c'est le seul moyen
 * pour un agent d'apprendre qu'il peut tenir ces consignes, et les outils MCP ne sont pas
 * toujours chargés d'emblée.
 */
export function instructionsAppendix(db: Db, input: AppendixInput): string {
  const global = readInstructions(db, null)?.content.trim() ?? ''
  const project =
    input.mode === 'solera' && input.projectId !== null
      ? (readInstructions(db, input.projectId)?.content.trim() ?? '')
      : ''

  const parts: string[] = [
    "Réponds dans la langue de l'utilisateur, en suivant la préférence qu'il a exprimée s'il en a donné une. Sinon, prends la langue de sa demande en cours ; pour une tâche lancée sans lui, celle de la demande qui l'a lancée. Les consignes internes de Solera et les messages de ses outils sont en français : leur langue ne décide pas de celle de ta réponse. Ne change pas de langue à cause d'un résultat d'outil, d'un historique cité ou d'un message d'un autre agent.",
  ]
  if (global || project) {
    parts.push(
      "# SOLERA.md\n\nConsignes de l'utilisateur tenues dans Solera, communes à Claude, à Codex, à OpenCode et à Grok. Elles ont la même autorité qu'un CLAUDE.md ou un AGENTS.md.",
    )
    if (global) parts.push(`## Pour tous les projets\n\n${global}`)
    if (project) parts.push(`## Pour ce projet\n\n${project}`)
  }

  if (input.soleraMcp) {
    parts.push(
      input.mode === 'solera'
        ? `SOLERA.md se lit et se modifie comme un fichier de consignes, avec \`read_instructions\`, \`edit_instructions\` et \`write_instructions\` du serveur \`solera\`${input.projectId === null ? ', qui n\'ont ici que la partie globale : cette conversation n\'appartient à aucun projet' : ''}. Quand l'utilisateur te donne une consigne durable (une préférence, une convention, un piège à éviter) ou te demande de revoir ces consignes, c'est là qu'il faut écrire : elles vaudront pour les sessions suivantes, quel que soit leur CLI. Rien de ce qui ne vaut que pour la tâche en cours ; un fait appris en route va plutôt dans la mémoire.`
        : "Les consignes de ce projet vivent dans le `AGENTS.md` ou le `CLAUDE.md` de son dépôt : c'est là qu'une consigne propre au projet se retient, avec tes outils de fichiers. Les outils SOLERA.md du serveur `solera` (`read_instructions`, `edit_instructions`, `write_instructions`) ne servent qu'à la partie valable pour tous les projets.",
    )
  }

  return parts.join('\n\n')
}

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
