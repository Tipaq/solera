import { z } from 'zod4'
import { DEFAULT_SCHEDULE_DURATION_MINUTES, MAX_ACTION_COMMAND_CHARS, MAX_ACTION_LABEL_CHARS } from '@solera/protocol'
import { performRequest } from '../mcp/requests.js'
import { defineTool, listedAs, projectSession, toolText } from '../mcp/tools.js'
import { MIN_AGENT_SCHEDULE_MINUTES } from '../sessions/agent-requests.js'

/**
 * Les outils MCP qui créent, retirent et lancent les actions d'un projet, servis par le
 * serveur (ADR 0004). Noms, paramètres et textes sont ceux de l'ancien `solera-mcp.mjs` ;
 * c'est le service qui valide, avec les mêmes règles que les routes (`actions.ts`).
 */

const ACTION_ID = z.string().describe("Identifiant de l'action (voir list_actions).")

const CADENCE = {
  every_minutes: { type: 'integer' },
  cron: { type: 'string' },
  at: { type: 'string' },
} as const

export const registerActionTool = defineTool({
  name: 'register_action',
  description: `Crée ou modifie une action du projet : un bouton que l'utilisateur lance d'un clic depuis Solera, dans le worktree de la conversation où il clique. Sert quand l'utilisateur le demande (« ajoute un bouton pour lancer le serveur »), ou de ta propre initiative quand tu mets en place une commande qu'il relancera souvent : serveur de dev, suite de tests, script de debug, seed de base. Pas pour une commande d'un seul usage. Deux natures : \`service\` pour ce qui tourne en continu (porté par une unité systemd solera-app-*, visible dans la page Services, qui survit à cette session) ; \`task\` pour ce qui se termine (joué dans un terminal du panneau, avec son code de sortie). Rien n'est écrit dans le dépôt. Une \`task\` peut aussi être planifiée (\`schedule\`) : elle part seule à sa cadence, sans terminal, à la racine du projet (plus son \`subdir\`), et sa sortie finit dans ses passages ; avec \`on_demand: false\`, elle n'a plus de bouton. Un \`service\` planifié démarre à sa cadence, et s'arrête à \`schedule.stop\` s'il en a un. Un \`service\` tourne là où on le lance, ou ailleurs selon \`placement\`. Une action créée, ou dont tu changes la commande, la nature, le dossier, la cadence, le placement ou l'arrêt, attend que l'utilisateur la valide avant son premier lancement, d'un clic comme à sa cadence. Avec \`id\`, modifie l'action existante (seuls les champs donnés changent).`,
  family: 'soleraMcp',
  offered: projectSession,
  schema: z.object({
    id: z.string().describe("Identifiant d'une action existante à modifier (voir list_actions). Omettre pour en créer une.").optional(),
    label: z
      .string()
      .describe(`Libellé du bouton, court (${MAX_ACTION_LABEL_CHARS} caractères au plus) : « Serveur de dev », « Tests e2e ».`)
      .optional(),
    kind: z.enum(['task', 'service']).describe('`service` pour ce qui tourne en continu, `task` pour ce qui se termine.').optional(),
    command: z
      .string()
      .describe(
        `Commande shell (${MAX_ACTION_COMMAND_CHARS} caractères au plus), jouée par \`$SHELL -lc\`. Écris-la pour qu'elle marche depuis n'importe quel worktree du projet : pas de chemin absolu vers ce worktree-ci. Un serveur doit écouter sur 127.0.0.1.`,
      )
      .optional(),
    description: z.string().describe('Une phrase qui dit ce que fait le bouton, montrée sous son libellé.').optional(),
    subdir: z
      .string()
      .describe('Sous-dossier relatif où lancer la commande (ex. `apps/web`). Omettre pour la racine du worktree.')
      .optional(),
    url: z
      .string()
      .describe(
        "Pour un `service` : l'adresse où l'ouvrir, affichée en lien quand il tourne. `{port}` y est remplacé par le port sur lequel il écoute (ex. `http://mon-hote:{port}`). Elle doit être joignable depuis le navigateur de l'utilisateur : pas `localhost` si Solera tourne sur une autre machine que la sienne ; reprends l'adresse que donnent tes consignes s'il y en a une.",
      )
      .optional(),
    placement: z
      .enum(['follow', 'root', 'branch', 'per-worktree'])
      .describe(
        "Pour un `service` seulement : où il tourne. `follow` (défaut) : là où on le lance, une seule instance qu'on bascule d'un worktree à l'autre. `root` : toujours à la racine du projet. `branch` : toujours sur la branche `branch`. `per-worktree` : une instance par worktree, chacune sur un port libre reçu dans `PORT` ; son `url` doit alors contenir `{port}`. Une `task` tourne toujours là où on la lance.",
      )
      .optional(),
    branch: z.string().describe('Avec `placement: "branch"` : la branche sur laquelle le service tourne toujours.').optional(),
    // `null` retire la planification, et le service valide la cadence avec ses propres
    // mots : le schéma annonce l'objet de l'ancien `.mjs`, le zod laisse tout passer.
    schedule: listedAs(z.unknown(), {
      type: 'object',
      description: `La planifier. Exactement une cadence, comme schedule_task : \`every_minutes\` (${MIN_AGENT_SCHEDULE_MINUTES} au moins), \`cron\` (cinq champs, heure du serveur) ou \`at\` (date ISO 8601). En plus, au besoin : \`max_duration_minutes\` (coupée au-delà, ${DEFAULT_SCHEDULE_DURATION_MINUTES} par défaut) et \`enabled\` (false met en pause ; seul, en modification, garde la cadence). Pour un \`service\`, \`stop\` : l'heure où l'arrêter, une cadence de la même forme (\`{ cron: '0 20 * * 1-5' }\`), null pour la retirer ; sans elle, il tourne jusqu'à ce qu'on l'arrête. \`null\` retire la planification.`,
      properties: {
        ...CADENCE,
        max_duration_minutes: { type: 'integer' },
        enabled: { type: 'boolean' },
        stop: { type: 'object', properties: { ...CADENCE } },
      },
    }).optional(),
    on_demand: z
      .boolean()
      .describe("Faux : la commande ne part qu'à sa cadence, sans bouton ni run_action. Vrai par défaut ; une commande non planifiée l'est toujours.")
      .optional(),
  }),
  handler: (args, ctx) => performRequest(ctx, 'register_action', args),
})

export const removeActionTool = defineTool({
  name: 'remove_action',
  description:
    "Supprime une action du projet, et arrête son service s'il tourne. Seulement à la demande de l'utilisateur, ou pour un bouton que tu as créé et qui n'a plus d'objet.",
  family: 'soleraMcp',
  offered: projectSession,
  schema: z.object({ id: ACTION_ID }),
  handler: (args, ctx) => {
    if (!args.id.trim()) return toolText('Le paramètre `id` est requis (voir list_actions).', true)
    return performRequest(ctx, 'remove_action', args)
  },
})

export const runActionTool = defineTool({
  name: 'run_action',
  description:
    "Lance une action du projet dans le worktree de cette conversation, comme le ferait un clic de l'utilisateur. Un `service` démarre son unité systemd : la réponse dit s'il tient, ses ports, et comment lire son journal. Une `task` s'ouvre dans un terminal du panneau, sous les yeux de l'utilisateur, mais tu n'en lis pas la sortie : pour exploiter un résultat, exécute plutôt la commande dans ton shell. Une exécution qui tourne encore dans ce worktree n'est pas doublée. La commande part telle quelle, sans argument ajouté.",
  family: 'soleraMcp',
  offered: projectSession,
  // Un objet ouvert, comme le payload que lisait le service : `args` y est refusé avec
  // son texte, plutôt qu'effacé par le schéma.
  schema: z.looseObject({ id: ACTION_ID }),
  handler: (args, ctx) => {
    if (!args.id.trim()) return toolText('Le paramètre `id` est requis (voir list_actions).', true)
    return performRequest(ctx, 'run_action', args)
  },
})

export const ACTION_TOOLS = [registerActionTool, removeActionTool, runActionTool]
