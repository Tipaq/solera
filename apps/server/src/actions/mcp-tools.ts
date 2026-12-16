import { and, asc, eq } from 'drizzle-orm'
import { z } from 'zod4'
import { actions, asAgentAction, asCommandAction, type AgentActionRow, type CommandActionRow } from '@solera/db'
import { DEFAULT_SCHEDULE_DURATION_MINUTES, MAX_ACTION_COMMAND_CHARS, MAX_ACTION_LABEL_CHARS } from '@solera/protocol'
import { performRequest } from '../mcp/requests.js'
import { defineTool, listedAs, projectScope, projectSession, toolText, type McpToolResult } from '../mcp/tools.js'
import { scheduleTaskTool } from '../scheduler/mcp-tools.js'
import { MIN_AGENT_SCHEDULE_MINUTES } from '../sessions/agent-requests.js'

/**
 * Les outils MCP qui créent, retirent et lancent les actions d'un projet, servis par le
 * serveur (ADR 0004). `register_action` retire aussi (#366). C'est le service qui valide,
 * avec les mêmes règles que les routes (`actions.ts`).
 */

const ACTION_ID = z.string().describe("Identifiant de l'action (voir manage_actions, type `list`).")

const CADENCE = {
  every_minutes: { type: 'integer' },
  cron: { type: 'string' },
  at: { type: 'string' },
} as const

export const registerActionTool = defineTool({
  name: 'register_action',
  description: `Crée ou modifie une action du projet : un bouton que l'utilisateur lance d'un clic depuis Solera, dans le worktree de la session où il clique. Sert quand l'utilisateur le demande (« ajoute un bouton pour lancer le serveur »), ou de ta propre initiative quand tu mets en place une commande qu'il relancera souvent : serveur de dev, suite de tests, script de debug, seed de base. Pas pour une commande d'un seul usage. Deux natures : \`service\` pour ce qui tourne en continu (porté par une unité systemd solera-app-*, visible dans la page Services, qui survit à cette session) ; \`task\` pour ce qui se termine (joué dans un terminal du panneau, avec son code de sortie). Une \`task\` peut aussi être planifiée (\`schedule\`) : elle part seule à sa cadence, sans terminal, à la racine du projet (plus son \`subdir\`), et sa sortie finit dans ses passages ; avec \`on_demand: false\`, elle n'a plus de bouton. Un \`service\` planifié démarre à sa cadence, et s'arrête à \`schedule.stop\` s'il en a un. Un \`service\` tourne là où on le lance, ou ailleurs selon \`placement\`. Une action créée, ou dont tu changes la commande, la nature, le dossier, la cadence, le placement ou l'arrêt, attend que l'utilisateur la valide avant son premier lancement, d'un clic comme à sa cadence. Avec \`id\`, modifie l'action existante (seuls les champs donnés changent) ; avec \`id\` et \`remove: true\`, la supprime et arrête son service s'il tourne, seulement à la demande de l'utilisateur ou pour un bouton que tu as créé et qui n'a plus d'objet.`,
  family: 'soleraMcp',
  offered: projectSession,
  schema: z.object({
    id: z.string().describe("Identifiant d'une action existante à modifier (voir manage_actions, type `list`). Omettre pour en créer une.").optional(),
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
    // Annoncé fermé, et refusé par le service avec ses propres mots.
    placement: listedAs(
      z
        .string()
        .describe(
          "Pour un `service` seulement : où il tourne. `follow` (défaut) : là où on le lance, une seule instance qu'on bascule d'un worktree à l'autre. `root` : toujours à la racine du projet. `branch` : toujours sur la branche `branch`. `per-worktree` : une instance par worktree, chacune sur un port libre reçu dans `PORT` ; son `url` doit alors contenir `{port}`. Une `task` tourne toujours là où on la lance.",
        ),
      { type: 'string', enum: ['follow', 'root', 'branch', 'per-worktree'] },
    ).optional(),
    branch: z.string().describe('Avec `placement: "branch"` : la branche sur laquelle le service tourne toujours.').optional(),
    // `null` retire la planification, et le service valide la cadence avec ses propres
    // mots : le schéma annonce l'objet, le zod laisse tout passer.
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
    remove: z.boolean().describe('Vrai, avec `id` et rien d’autre, pour supprimer l’action au lieu de la modifier.').optional(),
  }),
  handler: (args, ctx) => {
    const { remove, ...fields } = args
    if (remove !== true) return performRequest(ctx, 'register_action', fields)
    const id = fields.id?.trim()
    if (!id) return toolText('Le paramètre `id` est requis pour supprimer une action (voir manage_actions, type `list`).', true)
    if (Object.values(fields).filter((value) => value !== undefined).length > 1) {
      return toolText('Pour supprimer une action, donne seulement `id` et `remove: true`.', true)
    }
    return performRequest(ctx, 'remove_action', { id })
  },
})

export const runActionTool = defineTool({
  name: 'run_action',
  description:
    "Lance une action du projet dans le worktree de cette session, comme le ferait un clic de l'utilisateur. Un `service` démarre son unité systemd : la réponse dit s'il tient, ses ports, et comment lire son journal. Une `task` s'ouvre dans un terminal du panneau, sous les yeux de l'utilisateur, mais tu n'en lis pas la sortie : pour exploiter un résultat, exécute plutôt la commande dans ton shell. Une exécution qui tourne encore dans ce worktree n'est pas doublée. La commande part telle quelle, sans argument ajouté.",
  family: 'soleraMcp',
  offered: projectSession,
  // Un objet ouvert, comme le payload que lisait le service : `args` y est refusé avec
  // son texte, plutôt qu'effacé par le schéma.
  schema: z.looseObject({ id: ACTION_ID }),
  handler: (args, ctx) => {
    if (!args.id.trim()) return toolText('Le paramètre `id` est requis (voir manage_actions, type `list`).', true)
    return performRequest(ctx, 'run_action', args)
  },
})

/** Plafond de `list_actions`, bien au-delà des boutons d'un projet. */
const ACTION_LIMIT = 100

/** Une cadence lue en base, dite comme `schedule_task` la dit ; null si illisible. */
function describeCadenceText(raw: string): string | null {
  let cadence: { kind?: string; minutes?: number; expression?: string; at?: number }
  try {
    cadence = JSON.parse(raw) as typeof cadence
  } catch {
    return null
  }
  return cadence.kind === 'interval'
    ? `toutes les ${cadence.minutes} minutes`
    : cadence.kind === 'cron'
      ? `motif cron \`${cadence.expression}\``
      : `une seule fois, le ${new Date(cadence.at!).toLocaleString('fr-FR')}`
}

/** La cadence d'une commande planifiée, et l'arrêt d'un service planifié. */
function describeActionSchedule(action: CommandActionRow): string {
  const rule = describeCadenceText(action.cadence!)
  if (rule === null) return 'planifiée (cadence illisible)'
  const next = action.scheduleEnabled
    ? action.nextRunAt
      ? `, prochain tir ${new Date(action.nextRunAt).toLocaleString('fr-FR')}`
      : ''
    : ', en pause'
  const stop = action.stopCadence ? describeCadenceText(action.stopCadence) : null
  return `planifiée : ${rule}${next}${action.onDemand ? '' : ', sans bouton (à sa cadence seulement)'}${stop ? `, arrêtée ${stop}` : ''}`
}

/** Où tourne un service qui ne suit pas, dit comme `register_action` le règle. */
function describeActionPlacement(action: CommandActionRow): string {
  if (action.placement === 'root') return 'placement `root` : toujours à la racine du projet'
  if (action.placement === 'branch') return `placement \`branch\` : toujours sur \`${action.pinnedBranch}\``
  return 'placement `per-worktree` : une instance par worktree, chacune sur son port'
}

function renderActions(actions: CommandActionRow[]): string {
  if (actions.length === 0) {
    return "Aucune action dans ce projet. manage_actions (type `command`) en crée une : un bouton que l'utilisateur lance d'un clic."
  }
  return actions
    .map((action) => {
      const status = action.approvedAt ? 'validée' : "en attente de validation par l'utilisateur"
      const where = action.subdir ? ` — dans \`${action.subdir}\`` : ''
      const about = action.description ? `\n  ${action.description}` : ''
      const link = action.url ? `\n  ouvre ${action.url}` : ''
      const when = action.cadence ? `\n  ${describeActionSchedule(action)}` : ''
      const placed = action.kind === 'service' && action.placement !== 'follow' ? `\n  ${describeActionPlacement(action)}` : ''
      return `- « ${action.label} » (${action.kind}, ${status}, id \`${action.id}\`)${where}${about}${link}${when}${placed}\n  \`${action.command.replace(/\n/g, ' ⏎ ')}\``
    })
    .join('\n')
}

export const listActionsTool = defineTool({
  name: 'list_actions',
  description:
    "Liste les actions de ce projet : les boutons de l'onglet Actions du panneau Solera, qui lancent une commande d'un clic (serveur de dev, tests, seed…). Rend pour chacune son identifiant, sa nature, sa commande et si l'utilisateur l'a validée. Appelle-le avant register_action, pour modifier un bouton existant plutôt que d'en créer un doublon.",
  family: 'soleraMcp',
  offered: projectSession,
  schema: z.object({}),
  handler: (_args, ctx) => {
    const { projectId } = projectScope(ctx)
    const rows = ctx.app.db
      .select()
      .from(actions)
      .where(and(eq(actions.projectId, projectId), eq(actions.type, 'command')))
      .orderBy(asc(actions.createdAt))
      .limit(ACTION_LIMIT)
      .all()
      .map(asCommandAction)
    return toolText(renderActions(rows))
  },
})

/** Les tâches planifiées du projet, dites comme les commandes : id, cadence, prochain tir. */
function renderAgentTasks(tasks: AgentActionRow[]): string {
  return tasks
    .map((task) => {
      const cadence = task.cadence ? describeCadenceText(task.cadence) : null
      const rule = cadence ?? 'sans cadence, à la demande seulement'
      const state = !task.scheduleEnabled
        ? ', en pause'
        : task.nextRunAt
          ? `, prochain tir ${new Date(task.nextRunAt).toLocaleString('fr-FR')}`
          : ''
      const prompt = task.prompt.length > 200 ? `${task.prompt.slice(0, 200)}…` : task.prompt
      return `- « ${task.label} » (tâche planifiée, ${task.agent}, id \`${task.id}\`) : ${rule}${state}\n  ${prompt.replace(/\n/g, ' ⏎ ')}`
    })
    .join('\n')
}

/** `list` de `manage_actions` : les commandes, puis les tâches planifiées du projet. */
function listAll(ctx: Parameters<typeof listActionsTool.handler>[1]): McpToolResult {
  const { projectId } = projectScope(ctx)
  const tasks = ctx.app.db
    .select()
    .from(actions)
    .where(and(eq(actions.projectId, projectId), eq(actions.type, 'agent')))
    .orderBy(asc(actions.createdAt))
    .limit(ACTION_LIMIT)
    .all()
    .map(asAgentAction)
  const commands = listActionsTool.handler({}, ctx) as McpToolResult
  if (tasks.length === 0) return commands
  const head = resultText(commands)
  const none = head.startsWith('Aucune action')
  return toolText(`${none ? '' : `${head}\n`}${renderAgentTasks(tasks)}`)
}

/**
 * `manage_actions` (#771) : un seul outil de gestion pour ce que Solera lance, commande
 * (un bouton, un service, une commande planifiée) ou session d'agent (une tâche planifiée).
 * Chaque changement passe par le geste qui existait, avec ses validations et sa relecture
 * par l'utilisateur ; la cadence se juge au même endroit (`parseAgentCadence`). Les
 * anciens outils restent appelables, sans être annoncés.
 */
const MAX_ACTION_CHANGES = 10

const changeSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('list') }).describe('Liste les actions et les tâches planifiées du projet, avec leur identifiant.'),
  z
    .object({ type: z.literal('command'), ...registerActionTool.schema.omit({ remove: true }).shape })
    .describe('Crée ou modifie (avec `id`) une commande : un bouton, un service, ou une commande planifiée.'),
  z
    .object({
      type: z.literal('agent'),
      ...scheduleTaskTool.schema.shape,
      name: scheduleTaskTool.schema.shape.name.optional(),
      prompt: scheduleTaskTool.schema.shape.prompt.optional(),
      id: z.string().describe("Identifiant d'une tâche existante à modifier (voir `list`) : seuls les champs donnés changent. Omettre pour en créer une.").optional(),
      enabled: z.boolean().describe('Avec `id` : faux met la tâche en pause, vrai la reprend.').optional(),
    })
    .describe("Crée une tâche planifiée (`name` et `prompt` requis), ou modifie (avec `id`) une tâche d'agent existante."),
  z.object({ type: z.literal('remove'), id: ACTION_ID }).describe('Supprime une commande (et arrête son service).'),
])

const resultText = (result: McpToolResult) => result.content.map((part) => (part.type === 'text' ? part.text : '')).join('')

export const manageActionsTool = defineTool({
  name: 'manage_actions',
  description:
    "Gère ce que Solera lance pour le projet, en une liste de changements typés (`type`) : `list` donne les actions et leur identifiant ; `command` crée ou modifie (avec `id`) une commande, bouton, service ou commande planifiée ; `agent` crée ou modifie (avec `id`) une tâche planifiée, une session d'agent rejouée à une cadence ; `remove` supprime une commande. Une commande créée ou changée attend la validation de l'utilisateur avant son premier lancement. Liste d'abord, pour modifier plutôt que doubler. `run_action` lance une commande.",
  family: 'soleraMcp',
  offered: projectSession,
  schema: z.object({
    changes: z.array(changeSchema).describe(`Les changements, de 1 à ${MAX_ACTION_CHANGES}, appliqués dans l'ordre.`),
  }),
  handler: async ({ changes }, ctx) => {
    if (changes.length === 0) return toolText('Le paramètre `changes` est requis : au moins un changement, avec son `type`.', true)
    if (changes.length > MAX_ACTION_CHANGES) {
      return toolText(`Trop de changements à la fois (${changes.length}, ${MAX_ACTION_CHANGES} au plus).`, true)
    }
    const lines: string[] = []
    let failed = false
    for (const [index, change] of changes.entries()) {
      const { type, ...args } = change
      let result: McpToolResult
      if (type === 'list') result = listAll(ctx)
      else if (type === 'agent') {
        const task = args as { id?: string; name?: string; prompt?: string }
        result = task.id
          ? await performRequest(ctx, 'schedule_task', task)
          : await scheduleTaskTool.handler({ ...args, name: task.name ?? '', prompt: task.prompt ?? '' } as never, ctx)
      }
      else if (type === 'remove') result = await registerActionTool.handler({ ...args, remove: true } as never, ctx)
      else result = await registerActionTool.handler(args as never, ctx)
      lines.push(`${index + 1}. ${type} : ${resultText(result)}`)
      if (result.isError) {
        failed = true
        if (index < changes.length - 1) lines.push('Les changements suivants n’ont pas été appliqués.')
        break
      }
    }
    return toolText(lines.join('\n'), failed)
  },
})

export const ACTION_TOOLS = [manageActionsTool, runActionTool]
