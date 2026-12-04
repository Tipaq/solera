import { z } from 'zod4'
import { performRequest } from '../mcp/requests.js'
import { globalVariant } from '../mcp/global.js'
import { defineTool, projectSession, toolText } from '../mcp/tools.js'

/**
 * Les outils MCP des worktrees d'un projet, servis par le serveur (ADR 0004). Noms,
 * paramètres et textes sont ceux de l'ancien serveur MCP. Le `git` qu'ils lancent
 * est asynchrone, dans `createWorktree` et `WorktreeStatusService`.
 */

export const createWorktreeTool = defineTool({
  name: 'create_worktree',
  description:
    "Crée un worktree git de ce projet, par Solera, et y rattache ta session : l'utilisateur retrouve l'arbre, son état et ta session dans la vue Chantiers du projet, d'où il le nettoie une fois fusionné. C'est la façon de travailler à l'écart de l'arbre principal : n'utilise pas `git worktree add` toi-même, Solera ne saurait ni que l'arbre existe ni que tu y travailles. Ton répertoire de travail ne change pas : tu travailles dans l'arbre par chemins absolus, que la réponse te donne. Appelle list_worktrees avant, pour reprendre un arbre qui existe plutôt que d'en créer un second. Pour confier un travail à une nouvelle session dans un arbre à part, préfère start_session avec `worktree`.",
  family: 'soleraMcp',
  offered: projectSession,
  schema: z.object({
    // Absente, elle reçoit le refus du handler plutôt que celui de zod.
    branch: z
      .string()
      .catch('')
      .describe(
        "Nom de la branche, qui nomme aussi l'arbre : lettres, chiffres, . _ - /, par exemple `fix/titre-tronque`. Une branche existante est reprise telle quelle ; un worktree Solera du même nom est rendu sans être recréé.",
      ),
    base: z
      .string()
      .describe("D'où part une branche neuve. Omettre pour la branche par défaut du projet (celle que désigne origin/HEAD, sinon main).")
      .optional(),
  }),
  handler: (args, ctx) => {
    if (!args.branch.trim()) return toolText('Le paramètre `branch` est requis, par exemple `fix/titre-tronque`.', true)
    return performRequest(ctx, 'create_worktree', args)
  },
})

export const listWorktreesTool = defineTool({
  name: 'list_worktrees',
  description:
    "Liste les worktrees de ce projet, y compris ceux créés hors de Solera, avec leur état par rapport à la branche par défaut (non commité, à fusionner, fusionné, sans travail encore, introuvable, illisible) et les sessions qui y travaillent. Sert avant create_worktree, pour reprendre un arbre existant, et pour savoir si un chantier est déjà fusionné.",
  family: 'soleraMcp',
  offered: projectSession,
  schema: z.object({}),
  handler: (_args, ctx) => performRequest(ctx, 'list_worktrees', {}),
})

export const WORKTREE_TOOLS = [createWorktreeTool, listWorktreesTool]

export const listWorktreesGlobalTool = globalVariant(listWorktreesTool, { project: 'required' })
