import { z } from 'zod4'
import { MAX_SESSION_TITLE_CHARS } from '@solera/protocol'
import { loadTaskForToken } from '../http/v1/access.js'
import { globalVariant } from '../mcp/global.js'
import { originOf, performRequest } from '../mcp/requests.js'
import { defineTool, listedAs, projectSession, toolText, type McpToolContext } from '../mcp/tools.js'
import { MAX_LAUNCH_PROMPT_CHARS } from './agent-requests.js'

/**
 * Les outils MCP qui lancent, nomment et pilotent des sessions, servis par le serveur
 * (ADR 0004). Noms, paramètres et textes sont ceux de l'ancien serveur MCP.
 */

const AGENTS = ['claude', 'codex', 'opencode', 'grok'] as const

export const startSessionTool = defineTool({
  name: 'start_session',
  description:
    "Lance une nouvelle session Solera dans ce projet, que l'utilisateur suit et reprend comme les autres. Sert quand l'utilisateur te demande de confier un travail à une autre session (« lance ça dans une autre session », « lance une session Codex en effort max pour… ») ou de traiter une carte du projet à part, et pour donner sa session à une étape de ta carte (une carte enfant) qui la mérite, avec `card`. Pas pour ce que tu découvres seul sans qu'on te l'ait demandé : crée plutôt une carte avec create_card. Pas non plus pour un travail qui sert ta propre tâche : tes sous-agents sont faits pour ça. La nouvelle session ne connaît rien de celle-ci : `prompt` doit se suffire. Elle démarre avec les paramètres par défaut du projet pour ce CLI (permissions comprises), modèle et effort en plus si tu les donnes. Rend son identifiant : enchaîne avec notify_when_done si tu dois reprendre quand elle aura fini.",
  family: 'soleraMcp',
  offered: projectSession,
  schema: z.object({
    prompt: z
      .string()
      .describe(
        `La mission, en markdown, ${MAX_LAUNCH_PROMPT_CHARS} caractères au plus. Elle doit se comprendre seule : contexte, fichiers en cause, ce qui est attendu, comment vérifier, et ce qu'il ne faut pas toucher. Ne cite pas « ce dont on parlait » : la session n'a pas ton historique.`,
      ),
    title: z.string().describe('Titre de la session dans Solera. Omettre pour le laisser venir de la mission.').optional(),
    agent: z.enum(AGENTS).describe('CLI de la session. Omettre pour le même que le tien.').optional(),
    model: z
      .string()
      .describe(
        "Modèle, par sa valeur ou son nom affiché tel que l'utilisateur le dit (« opus », « Astra »). Omettre pour le défaut du projet. list_models donne ce qui existe.",
      )
      .optional(),
    effort: z
      .string()
      .describe(
        "Niveau d'effort (`low`, `medium`, `high`…, selon le modèle). `max` désigne le niveau de ce nom, ou à défaut le plus haut que le modèle accepte. Omettre pour le défaut du projet.",
      )
      .optional(),
    worktree: z
      .string()
      .describe(
        "Où elle travaille. Omettre pour le même arbre que toi. `@root` pour la racine du projet. Sinon le nom d'un worktree existant, ou d'une branche à créer en worktree depuis HEAD (par exemple `fix/titre-tronque`) : à préférer pour un travail sans rapport avec le tien, pour que vos modifications ne se mêlent pas.",
      )
      .optional(),
    card: z
      .number()
      .int()
      .describe('Numéro de la carte que la session traite. Elle y est rattachée et passe « en cours » si elle était « à faire ».')
      .optional(),
    confined: z
      .boolean()
      .describe(
        "La confiner : elle n'écrit que dans son arbre, ne voit ni les identifiants de l'hôte ni les autres dépôts, et tourne en auto mode. Elle pousse et ouvre sa PR par `push_branch` et `open_pr`. Omettre ou `false` pour l'environnement du projet tel qu'il est réglé, en auto mode aussi : une session lancée ainsi ne tourne jamais en bypass. Une session confinée ne lance que des sessions confinées.",
      )
      .optional(),
  }),
  handler: (args, ctx) => {
    const prompt = args.prompt.trim()
    if (!prompt) return toolText('Le paramètre `prompt` est requis.', true)
    if (prompt.length > MAX_LAUNCH_PROMPT_CHARS) {
      return toolText(
        `Mission trop longue (${prompt.length} caractères, ${MAX_LAUNCH_PROMPT_CHARS} au plus). Mets le détail dans un fichier et cite-le.`,
        true,
      )
    }
    return performRequest(ctx, 'start_session', args)
  },
})

export const listModelsTool = defineTool({
  name: 'list_models',
  description:
    "Liste les modèles que chaque CLI propose, avec leurs niveaux d'effort, et les paramètres par défaut d'une session lancée dans ce projet. Appelle cet outil quand l'utilisateur nomme un modèle pour start_session et que tu n'es pas sûr de sa valeur.",
  family: 'soleraMcp',
  offered: projectSession,
  schema: z.object({
    agent: z.enum(AGENTS).describe('Ne rendre que ce CLI. Omettre pour tous.').optional(),
  }),
  handler: (args, ctx) => performRequest(ctx, 'list_models', args),
})

export const renameSessionTool = defineTool({
  name: 'rename_session',
  description:
    "Donne un titre court et parlant à ta propre session, celui qui la fait retrouver dans la sidebar de Solera. Fais-le dès que tu as compris la demande, sans demander de confirmation : 3 à 6 mots dans la langue de l'utilisateur, qui nomment le sujet concret (« Refonte de la sidebar », « Corriger la connexion ») plutôt que de recopier sa phrase ou d'annoncer où en est le travail. Ne le change ensuite que si le sujet principal change. Un titre choisi par l'utilisateur l'emporte : si Solera le conserve, ne réessaie pas. Cet outil ne renomme aucune autre session.",
  family: 'soleraMcp',
  schema: z.object({
    // Les bornes sont annoncées, et refusées par le handler après le `trim`, avec son texte.
    title: listedAs(z.string().describe(`Le titre, sur une ligne, ${MAX_SESSION_TITLE_CHARS} caractères au plus.`), {
      minLength: 1,
      maxLength: MAX_SESSION_TITLE_CHARS,
    }),
  }),
  handler: (args, ctx) => {
    // Revalidé par le service ; ici, pour que le modèle lise tout de suite quoi corriger.
    const title = args.title.trim()
    if (!title || title.length > MAX_SESSION_TITLE_CHARS || /[\u0000-\u001f\u007f]/u.test(title)) {
      return toolText(`Le paramètre \`title\` est un titre sur une ligne, de 1 à ${MAX_SESSION_TITLE_CHARS} caractères.`, true)
    }
    return performRequest(ctx, 'rename_session', { title })
  },
})

// --- Mode global : les gestes d'un compte sur une de ses sessions ---------------------

const SESSION_ID_DESCRIPTION = 'Identifiant de la session, tel que list_sessions, search_history ou start_session le rendent.'

/**
 * La session visée, si elle est au compte et que le jeton l'atteint : sinon le refus, dans
 * les mots de l'ancien serveur MCP. Le service revérifie le propriétaire.
 */
function ownSession(ctx: McpToolContext, id: string) {
  const { caller } = ctx
  if (caller.kind !== 'global') return null
  const wanted = id.trim()
  if (!wanted) return null
  try {
    return loadTaskForToken(ctx.app, caller.token, caller.user.id, wanted)
  } catch {
    return null
  }
}

/** La session d'un geste, ou le texte qui la refuse. */
function gestureTarget(ctx: McpToolContext, id: string) {
  const target = ownSession(ctx, id)
  if (!target) return { refusal: toolText(`Aucune session « ${id} » à toi. list_sessions donne celles qui existent.`, true) }
  if (target.archivedAt !== null) {
    return { refusal: toolText(`La session « ${target.title} » est archivée : désarchive-la dans Solera pour lui écrire.`, true) }
  }
  return { target }
}

export const sendSessionMessageGlobalTool = defineTool({
  name: 'send_session_message',
  mode: 'global',
  description:
    "Écrit à une de tes sessions, comme si tu le tapais dans Solera : glissé dans son tour si elle travaille et que son CLI le permet, mis en file pour la fin du tour sinon ; une session au repos reprend avec son contexte. Pour une mission neuve, préfère start_session. Enchaîne avec read_conversation et `wait_seconds` pour lire sa réponse.",
  family: 'soleraMcp',
  schema: z.object({
    to: z.string().describe(SESSION_ID_DESCRIPTION),
    body: z.string().describe(`Le message, en markdown, ${MAX_LAUNCH_PROMPT_CHARS} caractères au plus.`),
  }),
  handler: (args, ctx) => {
    const { target, refusal } = gestureTarget(ctx, args.to)
    if (!target) return refusal
    const body = args.body.trim()
    if (!body) return toolText('Le paramètre `body` est requis.', true)
    if (body.length > MAX_LAUNCH_PROMPT_CHARS) {
      return toolText(`Message trop long (${body.length} caractères, ${MAX_LAUNCH_PROMPT_CHARS} au plus).`, true)
    }
    return performRequest(ctx, 'message_session', { session: target.id, body }, originOf(ctx.caller, target.projectId))
  },
})

export const interruptSessionTool = defineTool({
  name: 'interrupt_session',
  mode: 'global',
  description:
    "Arrête le tour en cours d'une de tes sessions, comme le bouton Arrêter de Solera. Elle garde son contexte : send_session_message la fait reprendre. Pour une session qui part dans la mauvaise direction et qu'un message glissé dans son tour ne suffirait pas à ramener.",
  family: 'soleraMcp',
  schema: z.object({ session: z.string().describe(SESSION_ID_DESCRIPTION) }),
  handler: (args, ctx) => {
    const { target, refusal } = gestureTarget(ctx, args.session)
    if (!target) return refusal
    return performRequest(ctx, 'interrupt_session', { session: target.id }, originOf(ctx.caller, target.projectId))
  },
})

export const replySessionTool = defineTool({
  name: 'reply_session',
  mode: 'global',
  description:
    "Répond à ce qu'une de tes sessions attend, tel que read_conversation le décrit en tête : une permission prend `decision` (allowed ou denied) et `scope` (once ou session) ; une question prend `answers`, un objet { id de question: [réponses] }, ou `status: cancelled` ; un plan prend `decision` (approved ou rejected) et `followUpMode` facultatif ; une saisie prend `action` (accept, decline ou cancel) et `content`. Sans `request_id`, répond à la sollicitation ouverte s'il n'y en a qu'une.",
  family: 'soleraMcp',
  schema: z.object({
    session: z.string().describe(SESSION_ID_DESCRIPTION),
    request_id: z.string().describe('Identifiant de la sollicitation, que read_conversation donne.').optional(),
    decision: z.string().describe('Permission : allowed ou denied. Plan : approved ou rejected.').optional(),
    scope: z.enum(['once', 'session']).describe("Permission : portée de l'accord, once par défaut.").optional(),
    answers: z
      .record(z.string(), z.unknown())
      .describe('Question : { "<id>": ["réponse"] }, plusieurs réponses si la question le permet.')
      .optional(),
    status: z.enum(['answered', 'cancelled']).describe('Question : cancelled pour ne pas répondre.').optional(),
    followUpMode: z.string().describe("Plan accepté : l'identifiant d'une suite que read_conversation propose.").optional(),
    action: z.enum(['accept', 'decline', 'cancel']).describe('Saisie : accepter avec `content`, ou refuser.').optional(),
    content: z.record(z.string(), z.unknown()).describe('Saisie : les valeurs demandées.').optional(),
  }),
  handler: (args, ctx) => {
    const { target, refusal } = gestureTarget(ctx, args.session)
    if (!target) return refusal
    return performRequest(ctx, 'reply_session', { ...args, session: target.id }, originOf(ctx.caller, target.projectId))
  },
})

export const SESSION_TOOLS = [startSessionTool, listModelsTool, renameSessionTool]

/**
 * La session lancée appartient au compte et reçoit la mission nue, à la racine du projet
 * et sous Claude si `worktree` et `agent` sont omis (`AgentRequests.handleGlobal`).
 */
export const startSessionGlobalTool = globalVariant(startSessionTool, {
  project: 'required',
  description:
    "Lance une nouvelle session Solera dans un projet, que l'utilisateur suit et reprend comme les autres. La session ne connaît rien de ce qui précède : `prompt` doit se suffire. Elle démarre avec les paramètres par défaut du projet pour ce CLI (permissions comprises), modèle et effort en plus si tu les donnes. Rend son identifiant : enchaîne avec read_conversation et `wait_seconds` pour lire sa réponse.",
})

export const listModelsGlobalTool = globalVariant(listModelsTool, { project: 'required' })
