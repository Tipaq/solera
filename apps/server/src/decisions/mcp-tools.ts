import { z } from 'zod4'
import { performRequest } from '../mcp/requests.js'
import { defineTool, toolText } from '../mcp/tools.js'

/**
 * `request_decision`, servi par le serveur (ADR 0004). La demande reste une ligne
 * d'`agent_requests` : elle attend une personne, parfois des heures.
 */
export const requestDecisionTool = defineTool({
  name: 'request_decision',
  description:
    "Demande à l'utilisateur de trancher un choix, **sans attendre sa réponse** : la demande ne bloque pas, et la réponse t'arrivera plus tard en message dans cette conversation, ce qui te relancera si tu as fini ton tour. Sers-t'en quand tes instructions prévoient de demander, ou qu'un choix sort de ce qu'elles couvrent et engage quelque chose qu'on ne défait pas facilement ; pour le reste, décide seul : une session qui demande tout ne sert plus à rien. La demande apparaît dans « À décider » et notifie l'utilisateur. Ensuite, termine ton tour ou continue ce qui n'en dépend pas. Une seule demande en attente à la fois. Sans échéance, elle attend que l'utilisateur tranche ; avec une échéance, ton choix par défaut s'applique à son terme, ou tu apprends que personne n'a répondu.",
  family: 'decisions',
  // La réponse revient par la messagerie entre sessions, qui vit dans un projet : un fil
  // libre ne la voit pas.
  offered: (caller) => caller.kind === 'session' && caller.grant.scope.projectId !== null,
  schema: z.object({
    question: z.string().describe('La question, courte (300 caractères au plus), compréhensible sans le reste.'),
    context: z
      .string()
      .describe(
        "Ce qu'il faut savoir pour trancher, en markdown : ce que tu as trouvé, les liens (PR, issue, fichiers), les conséquences de chaque choix.",
      )
      .optional(),
    options: z
      .array(z.string())
      .describe('De 2 à 6 réponses proposées, courtes. Une réponse libre reste toujours possible.')
      .optional(),
    default: z
      .string()
      .describe(
        "Le choix appliqué si personne ne répond à temps ; il reprend exactement l'un des `options`. Il pose une échéance, celle de `expires_in_hours` ou à défaut le maximum réglé pour la session.",
      )
      .optional(),
    expires_in_hours: z
      .number()
      .describe(
        "Délai de réponse en heures, ramené au maximum que l'utilisateur a réglé pour cette session. Omis et sans `default`, la décision n'a pas d'échéance : elle attend qu'on la tranche.",
      )
      .optional(),
  }),
  handler: (args, ctx) => {
    if (!args.question.trim()) return toolText('Le paramètre `question` est requis.', true)
    return performRequest(ctx, 'request_decision', args)
  },
})
