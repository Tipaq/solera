import { z } from 'zod4'
import {
  CHECK_SKIP_EXIT_CODE,
  DEFAULT_CHECK_TIMEOUT_SECONDS,
  DEFAULT_SCHEDULE_DURATION_MINUTES,
  DEFAULT_REPLY_TIMEOUT_MINUTES,
  MAX_CHECK_SCRIPT_CHARS,
  MAX_SCHEDULE_PROMPT_CHARS,
} from '@solera/protocol'
import { performRequest } from '../mcp/requests.js'
import { globalVariant } from '../mcp/global.js'
import { defineTool, projectSession, toolText } from '../mcp/tools.js'
import { MIN_AGENT_SCHEDULE_MINUTES } from '../sessions/agent-requests.js'

/**
 * `schedule_task`, servi par le serveur (ADR 0004) : la tâche planifiée qu'une session
 * crée comme le ferait le formulaire de l'interface. Nom, paramètres et textes sont ceux
 * de l'ancien serveur MCP, mode global compris, avec son paramètre `project`.
 */

export const scheduleTaskTool = defineTool({
  name: 'schedule_task',
  description:
    "Crée une tâche planifiée dans ce projet : Solera rejouera `prompt` à la cadence donnée, chaque fois dans une session neuve, même quand aucune session n'est ouverte et après un redémarrage. C'est le planificateur durable, commun à tous les CLI ; les boucles propres à une session (`/loop`, `CronCreate`) meurent avec elle. Sert quand l'utilisateur demande un travail récurrent ou différé (« vérifie ça tous les lundis », « relance l'audit demain à 9 h »). Pas de ta propre initiative : une tâche consomme du quota à chaque tir. Les tirs tournent sans personne au clavier, à la racine du projet ou dans un worktree neuf (`worktree_mode`), avec les permissions par défaut du projet pour ce CLI ; ils n'encombrent pas la liste des sessions, l'utilisateur les retrouve sous la tâche et la gère dans la vue Planification. Donne au plus une cadence parmi `every_minutes`, `cron` et `at` ; sans cadence, la tâche ne part qu'à la demande, d'un clic dans l'interface.",
  family: 'soleraMcp',
  offered: projectSession,
  schema: z.object({
    name: z.string().describe("Nom court de la tâche, tel qu'il apparaîtra dans la sidebar : « Veille des CLI », « Audit des dépendances »."),
    prompt: z
      .string()
      .describe(
        `La consigne rejouée à chaque tir, en markdown, ${MAX_SCHEDULE_PROMPT_CHARS} caractères au plus. Elle doit se comprendre seule, la session ne connaissant rien de la tienne : quoi vérifier, où, quoi faire d'une trouvaille (ouvrir une carte, écrire un rapport), et quoi ne pas toucher. Solera y ajoute la date du tir, la date et le lien du tir précédent et sa dernière réponse ; \`{{date}}\`, \`{{previous_run_date}}\`, \`{{previous_run_url}}\` et \`{{previous_run_summary}}\` les placent où tu veux.`,
      ),
    every_minutes: z
      .number()
      .int()
      .describe(`Intervalle entre deux tirs, en minutes, ${MIN_AGENT_SCHEDULE_MINUTES} au moins. Le premier tir part un intervalle après la création.`)
      .optional(),
    cron: z
      .string()
      .describe("Motif cron à cinq champs (minute heure jour mois jour-de-semaine), lu à l'heure du serveur : `0 9 * * 1` pour chaque lundi à 9 h.")
      .optional(),
    at: z.string().describe("Date et heure d'un tir unique, ISO 8601 avec fuseau : `2026-10-12T09:00:00+02:00`.").optional(),
    on_demand: z
      .boolean()
      .describe("La tâche se lance aussi d'un clic, en plus de sa cadence. Vrai par défaut ; `false` exige une cadence.")
      .optional(),
    worktree_mode: z
      .enum(['root', 'new'])
      .describe(
        "Où s'ouvre chaque tir : `root` à la racine du projet (défaut), `new` dans un worktree neuf, sur une branche nommée d'après la tâche et l'heure, partie de la branche par défaut. `new` pour un tir qui modifie du code : il ne touche pas l'arbre où l'on travaille.",
      )
      .optional(),
    agent: z.enum(['claude', 'codex', 'opencode', 'grok']).describe('CLI des tirs. Omettre pour le même que le tien.').optional(),
    model: z
      .string()
      .describe('Modèle, par sa valeur ou son nom affiché. Omettre pour le défaut du projet. list_models donne ce qui existe.')
      .optional(),
    effort: z.string().describe("Niveau d'effort, comme pour start_session. Omettre pour le défaut du projet.").optional(),
    max_duration_minutes: z
      .number()
      .int()
      .describe(`Durée au-delà de laquelle un tir est interrompu. ${DEFAULT_SCHEDULE_DURATION_MINUTES} par défaut.`)
      .optional(),
    reply_timeout_minutes: z
      .number()
      .int()
      .describe(`Délai au-delà duquel une demande de permission ou une question restée sans réponse est refusée, et le tir arrêté. ${DEFAULT_REPLY_TIMEOUT_MINUTES} par défaut, jamais plus que max_duration_minutes.`)
      .optional(),
    overlap: z
      .enum(['skip', 'wait'])
      .describe(
        'Quand un tir arrive alors que le précédent tourne encore : `skip` le saute (défaut), `wait` le fait partir dès que le précédent a fini.',
      )
      .optional(),
    check_script: z
      .string()
      .describe(
        `Script de vérification joué par Solera avant chaque tour, pour ne réveiller le LLM que quand il y a quelque chose à faire (une version publiée, un fichier changé, un test qui casse). Shell par défaut, ou tout langage avec un shebang ; ${MAX_CHECK_SCRIPT_CHARS} caractères au plus. Il tourne à la racine du projet. Code de sortie : 0 lance le tour, ${CHECK_SKIP_EXIT_CODE} l'écarte sans session (la première ligne de sa sortie sert de raison), tout autre code est une erreur et rien n'est lancé. Sa sortie standard est transmise au tour (\`{{check_output}}\` la place dans le prompt). Variables : SOLERA_STATE_DIR (dossier conservé d'un tir à l'autre, pour comparer avec la dernière fois), SOLERA_FIRED_AT, SOLERA_TRIGGER, SOLERA_PREVIOUS_RUN_AT, SOLERA_PROJECT_DIR. Le script ne tournera qu'une fois validé par l'utilisateur : dis-le-lui.`,
      )
      .optional(),
    check_timeout_seconds: z
      .number()
      .int()
      .describe(`Délai du script de vérification, en secondes. ${DEFAULT_CHECK_TIMEOUT_SECONDS} par défaut.`)
      .optional(),
  }),
  handler: (args, ctx) => {
    if (!args.name.trim()) return toolText('Le paramètre `name` est requis.', true)
    const prompt = args.prompt.trim()
    if (!prompt) return toolText('Le paramètre `prompt` est requis.', true)
    if (prompt.length > MAX_SCHEDULE_PROMPT_CHARS) {
      return toolText(
        `Consigne trop longue (${prompt.length} caractères, ${MAX_SCHEDULE_PROMPT_CHARS} au plus). Mets le détail dans un fichier et cite-le.`,
        true,
      )
    }
    if (args.check_script !== undefined && args.check_script.length > MAX_CHECK_SCRIPT_CHARS) {
      return toolText(`Script de vérification trop long (${MAX_CHECK_SCRIPT_CHARS} caractères au plus).`, true)
    }
    return performRequest(ctx, 'schedule_task', args)
  },
})

export const scheduleTaskGlobalTool = globalVariant(scheduleTaskTool, { project: 'required' })
