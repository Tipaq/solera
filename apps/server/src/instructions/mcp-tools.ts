import { eq } from 'drizzle-orm'
import { z } from 'zod4'
import { conversations, projects, users } from '@solera/db'
import { globalVariant } from '../mcp/global.js'
import { defineTool, toolText, type McpCaller, type McpToolContext } from '../mcp/tools.js'
import { readInstructions, resolveInstructionsMode, rewriteInstructions } from './store.js'

/**
 * `read_instructions`, `edit_instructions` et `write_instructions`, servis par le serveur
 * (ADR 0004). Mêmes noms, paramètres et textes que l'ancien `.mjs` ; l'écriture passe par
 * `rewriteInstructions`, la même transaction que lui.
 */

const SCOPE_DESCRIPTION =
  "`project` (par défaut) pour la partie de ce projet, `global` pour celle qui vaut dans tous les projets. Écrire dans la portée globale est réservé aux comptes administrateurs."

const FREE_THREAD_NOTE =
  " Cette conversation n'appartenant à aucun projet, seule la partie globale de SOLERA.md lui est accessible."

const freeThread = (caller: McpCaller) => caller.kind === 'session' && caller.grant.scope.projectId === null

/**
 * Ce qu'un fil libre lit de l'outil : la partie globale seule, sans `scope`, dont une
 * branche serait toujours un refus.
 */
function forFreeThread(description: string, schema: z.ZodObject) {
  return (caller: McpCaller) =>
    freeThread(caller) ? { description: `${description}${FREE_THREAD_NOTE}`, schema: schema.omit({ scope: true }) } : null
}

type Target =
  | { refusal: string }
  | { scope: 'global' | 'project'; projectId: string | null; fixMode: boolean }

/**
 * La portée visée, ou le refus à rendre tel quel. `writing` parce que lire la partie
 * globale est permis à tous, comme dans l'interface.
 */
function instructionsTarget(ctx: McpToolContext, requested: 'project' | 'global' | undefined, writing: boolean): Target {
  const { caller } = ctx
  if (caller.kind === 'global') return globalTarget(ctx, writing)
  const { projectId, conversationId } = caller.grant.scope
  if (projectId === null && requested === 'project') {
    return {
      refusal:
        "Cette conversation n'appartient à aucun projet : il n'y a pas de partie de projet à lire ni à écrire. Ici les outils SOLERA.md ne valent que pour la partie globale (`scope: global`), celle qui entre dans toutes les sessions de l'instance.",
    }
  }
  if (projectId === null || requested === 'global') {
    if (!writing) return { scope: 'global', projectId: null, fixMode: false }
    const owner = ctx.app.db
      .select({ admin: users.isAdmin })
      .from(conversations)
      .innerJoin(users, eq(users.id, conversations.userId))
      .where(eq(conversations.id, conversationId))
      .get()
    if (!owner?.admin) {
      return {
        refusal:
          "La partie globale de SOLERA.md entre dans toutes les sessions de l'instance : seul un compte administrateur peut y écrire, et cette conversation n'appartient pas à l'un d'eux. Écris dans la partie du projet (`scope: project`), ou propose à l'utilisateur de faire la modification lui-même.",
      }
    }
    return { scope: 'global', projectId: null, fixMode: false }
  }

  return projectTarget(
    ctx,
    projectId,
    "Ce projet garde ses consignes dans son dépôt, dans `AGENTS.md` ou `CLAUDE.md` : lis-les et modifie-les avec tes outils de fichiers. Les outils SOLERA.md ne servent pour lui qu'à la partie globale (`scope: global`).",
  )
}

/**
 * Mode global : le projet de l'appel, ou sans lui la partie globale, que seul un compte
 * administrateur écrit.
 */
function globalTarget(ctx: McpToolContext, writing: boolean): Target {
  const { caller, project } = ctx
  if (caller.kind !== 'global') throw new Error('Portée réservée au mode global.')
  if (!project) {
    if (writing && !caller.user.isAdmin) {
      return {
        refusal:
          "La partie globale de SOLERA.md entre dans toutes les sessions de l'instance : seul un compte administrateur peut y écrire, et celui-ci ne l'est pas. Écris dans la partie d'un projet (paramètre `project`).",
      }
    }
    return { scope: 'global', projectId: null, fixMode: false }
  }
  return projectTarget(
    ctx,
    project,
    "Ce projet garde ses consignes dans son dépôt, dans `AGENTS.md` ou `CLAUDE.md` : elles se modifient dans le dépôt, pas par ce serveur. Sans `project`, les outils SOLERA.md servent la partie globale.",
  )
}

/** La partie d'un projet, ou le refus d'un projet qui garde ses consignes dans son dépôt (`inRepo`). */
function projectTarget(ctx: McpToolContext, projectId: string, inRepo: string): Target {
  const project = ctx.app.db
    .select({ instructionsMode: projects.instructionsMode, workspacePath: projects.workspacePath })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get()
  if (!project) return { refusal: "Ce projet n'existe plus dans Solera : ses consignes n'ont plus de support." }
  if (resolveInstructionsMode(project) === 'repo') return { refusal: inRepo }
  return { scope: 'project', projectId, fixMode: project.instructionsMode === null }
}

function save(ctx: McpToolContext, requested: 'project' | 'global' | undefined, transform: (current: string) => string | { error: string }) {
  const target = instructionsTarget(ctx, requested, true)
  if ('refusal' in target) return toolText(target.refusal, true)
  const { caller } = ctx
  const result = rewriteInstructions(ctx.app.db, {
    projectId: target.projectId,
    transform,
    author:
      caller.kind === 'session'
        ? { userId: null, conversationId: caller.grant.conversationId }
        : { userId: caller.user.id, conversationId: null },
    fixMode: target.fixMode,
  })
  if ('error' in result) return toolText(result.error, true)
  return toolText(
    `SOLERA.md mis à jour (${scopeLabel(target.scope)}, ${result.content.length} caractères). Vaut pour les sessions qui démarrent ensuite, quel que soit leur CLI (OpenCode dès son prochain message) ; l'utilisateur voit la modification dans Solera.`,
  )
}

const scopeLabel = (scope: 'global' | 'project') => (scope === 'global' ? 'partie globale' : 'partie de ce projet')

const scope = z.enum(['project', 'global']).describe(SCOPE_DESCRIPTION).optional()

const READ_DESCRIPTION =
  "Lit SOLERA.md, les consignes que Solera injecte dans le prompt de chaque session, quel que soit son CLI : la partie de ce projet ou la partie globale. Ce que ton prompt en contient date du démarrage de la session ; lis la version courante avant de la modifier."

const readSchema = z.object({ scope })

export const readInstructionsTool = defineTool({
  name: 'read_instructions',
  description: READ_DESCRIPTION,
  family: 'soleraMcp',
  listedFor: forFreeThread(READ_DESCRIPTION, readSchema),
  schema: readSchema,
  handler: (args, ctx) => {
    const target = instructionsTarget(ctx, args.scope, false)
    if ('refusal' in target) return toolText(target.refusal, true)
    const content = readInstructions(ctx.app.db, target.projectId)?.content ?? ''
    if (!content.trim()) return toolText(`SOLERA.md, ${scopeLabel(target.scope)} : vide.`)
    return toolText(`SOLERA.md, ${scopeLabel(target.scope)} (${content.length} caractères) :\n\n${content}`)
  },
})

const EDIT_DESCRIPTION =
  "Modifie SOLERA.md comme l'outil d'édition de fichiers : remplace un passage exact par un autre. `old_text` doit apparaître une seule fois, sauf avec `replace_all`. Lis d'abord avec read_instructions. Sert à ajouter, corriger ou retirer une consigne quand l'utilisateur le demande, ou à retenir une consigne durable qu'il te donne (« retiens que… », « à partir de maintenant… ») ; pas pour ce qui ne vaut que pour la tâche en cours. Prend effet aux sessions qui démarrent ensuite."

const editSchema = z.object({
  old_text: z
    .string()
    .describe("Passage à remplacer, au caractère près, retours à la ligne compris. Vide pour ajouter `new_text` à la fin."),
  new_text: z.string().describe('Texte de remplacement, vide pour supprimer le passage.'),
  replace_all: z.boolean().describe('Remplacer toutes les occurrences. Faux par défaut.').optional(),
  scope,
})

export const editInstructionsTool = defineTool({
  name: 'edit_instructions',
  description: EDIT_DESCRIPTION,
  family: 'soleraMcp',
  listedFor: forFreeThread(EDIT_DESCRIPTION, editSchema),
  schema: editSchema,
  handler: (args, ctx) =>
    save(ctx, args.scope, (current) => {
      const { old_text: oldText, new_text: newText } = args
      if (oldText === '') {
        const before = current.trimEnd()
        return before ? `${before}\n${newText}` : newText
      }
      const count = current.split(oldText).length - 1
      if (count === 0) {
        return {
          error:
            "`old_text` n'apparaît pas dans SOLERA.md. Relis la version courante avec read_instructions : elle a pu changer depuis le début de la session.",
        }
      }
      if (count > 1 && args.replace_all !== true) {
        return {
          error: `\`old_text\` apparaît ${count} fois. Donne plus de contexte pour n'en désigner qu'une, ou passe \`replace_all: true\`.`,
        }
      }
      return args.replace_all === true ? current.split(oldText).join(newText) : current.replace(oldText, () => newText)
    }),
})

const WRITE_DESCRIPTION =
  "Réécrit entièrement une partie de SOLERA.md, comme on réécrit un fichier : le contenu donné remplace tout l'existant. Pour une retouche, préfère edit_instructions. Lis d'abord avec read_instructions, pour ne pas effacer ce qui y était."

const writeSchema = z.object({
  content: z.string().describe('Le nouveau contenu entier, en markdown. Vide pour tout effacer.'),
  scope,
})

export const writeInstructionsTool = defineTool({
  name: 'write_instructions',
  description: WRITE_DESCRIPTION,
  family: 'soleraMcp',
  listedFor: forFreeThread(WRITE_DESCRIPTION, writeSchema),
  schema: writeSchema,
  handler: (args, ctx) => save(ctx, args.scope, () => args.content),
})

export const INSTRUCTIONS_TOOLS = [readInstructionsTool, editInstructionsTool, writeInstructionsTool]

const GLOBAL_PART = 'Omettre pour la partie globale, celle qui vaut dans tous les projets.'
const GLOBAL_PART_WRITTEN = `${GLOBAL_PART} Écrire dans la partie globale est réservé aux comptes administrateurs.`

/** En mode global, `project` dit la même chose que `scope`, qui disparaît. */
export const INSTRUCTIONS_GLOBAL_TOOLS = [
  globalVariant(readInstructionsTool, { project: 'optional', omitted: GLOBAL_PART, drop: ['scope'] }),
  globalVariant(editInstructionsTool, { project: 'optional', omitted: GLOBAL_PART_WRITTEN, drop: ['scope'], writes: true }),
  globalVariant(writeInstructionsTool, { project: 'optional', omitted: GLOBAL_PART_WRITTEN, drop: ['scope'], writes: true }),
]
