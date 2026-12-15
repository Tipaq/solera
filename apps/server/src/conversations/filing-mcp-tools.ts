import { z } from 'zod4'
import { performRequest } from '../mcp/requests.js'
import { defineTool, toolText } from '../mcp/tools.js'

/**
 * Le rangement par l'agent, servi par le serveur (ADR 0004) : déclarer un projet, et
 * demander à y ranger une conversation. Ouverts aux fils libres, qui en ont justement
 * besoin. La demande de rangement reste une ligne d'`agent_requests`, qui attend le clic
 * de son propriétaire.
 */

export const createProjectTool = defineTool({
  name: 'create_project',
  description:
    "Déclare un nouveau projet Solera sur un dossier du disque. Sert quand l'utilisateur veut qu'un travail vive dans son propre projet, ou quand cette session n'appartient à aucun projet et qu'il faut lui en donner un. **Crée le dossier toi-même avant d'appeler** (mkdir avec tes outils) : Solera pointe sur un dossier, elle ne le possède pas et ne le crée pas. Le dossier doit être sous celui où cette instance range ses projets. Le projet est privé et vide ; enchaîne avec move_conversation pour y ranger une session. Un seul projet par heure et par session.",
  family: 'projectFiling',
  schema: z.object({
    path: z
      .string()
      .describe(
        "Chemin absolu du dossier du projet, déjà créé. Un dépôt git cloné ou un dossier neuf font l'affaire ; un AGENTS.md déjà présent met le projet en mode « consignes du dépôt ».",
      ),
    name: z.string().describe('Nom du projet dans Solera. Omettre pour le nom du dossier.').optional(),
  }),
  handler: (args, ctx) => {
    if (!args.path.trim()) return toolText('Le paramètre `path` est requis : le chemin absolu du dossier, déjà créé.', true)
    return performRequest(ctx, 'create_project', args)
  },
})

export const moveConversationTool = defineTool({
  name: 'move_conversation',
  description:
    "Demande à ranger une session dans un projet. **Ne déplace rien** : dépose une demande qui apparaît dans la session concernée et attend un clic de son propriétaire — c'est lui qui décide d'un rangement, jamais toi. Sert quand une session sans projet relève clairement d'un projet (le tien, ou un que tu viens de déclarer avec create_project), ou quand elle travaille visiblement dans le mauvais. Un seul identifiant par appel, et une seule demande en attente à la fois. Le déplacement détache le worktree et la carte, et fait perdre la reprise de la session native du CLI ; le travail non commité, lui, reste dans le projet de départ. La demande affiche ce prix, l'utilisateur tranche ; son issue t'arrive en message à ton prochain tour, sans te relancer.",
  family: 'projectFiling',
  schema: z.object({
    conversation: z
      .string()
      .describe("Identifiant de la session à ranger, tel que rendu par list_sessions ou search_history. Omettre pour celle-ci.")
      .optional(),
    project: z
      .string()
      .describe(
        "Nom ou identifiant du projet de destination (create_project rend l'identifiant). Omettre pour le projet de cette session, s'il en a un.",
      )
      .optional(),
  }),
  handler: (args, ctx) => performRequest(ctx, 'move_conversation', args),
})

export const FILING_TOOLS = [createProjectTool, moveConversationTool]
