import { z } from 'zod'
import type { ModeKind } from '@solera/codex-bindings'
import type { AskForApproval, SandboxMode } from '@solera/codex-bindings/v2'

/**
 * Réglages d'une conversation, par CLI.
 *
 * Volontairement non unifiés : le mode de permission de Claude et le couple
 * approbation/sandbox de Codex sont des concepts différents. L'UI affiche le
 * vocabulaire natif de chaque CLI plutôt que d'inventer une abstraction qui mentirait.
 */

export const claudePermissionModeSchema = z.enum([
  'manual',
  'auto',
  'acceptEdits',
  'plan',
  'dontAsk',
  'bypassPermissions',
])
export type ClaudePermissionMode = z.infer<typeof claudePermissionModeSchema>

export const claudeEffortSchema = z.enum(['low', 'medium', 'high', 'xhigh', 'max'])

/**
 * Ce que Solera fait d'une demande de l'agent (#120, Q12) : la refuser d'office, attendre
 * l'accord d'une personne, ou l'appliquer tout de suite.
 *
 * - `deny` : l'outil disparaît du serveur MCP, et le daemon refuse s'il est appelé quand
 *   même ;
 * - `ask` : la demande attend un clic, dans le fil et dans la section des demandes ;
 * - `auto` : la demande s'applique dès son dépôt, au nom de la personne qui a réglé
 *   « Automatique », et seule une ligne dans le fil le dit. Elle ne passe pas par la
 *   section. Pour une décision, l'option par défaut de l'agent est retenue sans notifier
 *   personne.
 *
 * Les configurations d'avant portaient un booléen : vrai voulait dire « l'agent peut
 * demander », c'est-à-dire `ask`, et faux `deny`. Ils se relisent ainsi, à la lecture
 * comme dans l'API publique, sans migration.
 */
export const agentRequestPolicySchema = z.preprocess(
  (value) => (value === true ? 'ask' : value === false ? 'deny' : value),
  z.enum(['deny', 'ask', 'auto']),
)
export type AgentRequestPolicy = 'deny' | 'ask' | 'auto'

/** L'agent peut-il faire cette demande du tout ? */
export function allowsRequest(policy: AgentRequestPolicy): boolean {
  return policy !== 'deny'
}

/**
 * ## Les familles d'autorisation du serveur MCP de Solera, et le critère d'ouverture
 *
 * Les réglages qui suivent découpent les outils du serveur intégré en familles. Il y en
 * a cinq, et la question « faut-il une sixième ? » se tranche par ce critère, écrit
 * ici une fois pour ne pas rouvrir le débat à chaque carte :
 *
 * > **Une famille existe quand son pouvoir n'est pas de la même nature que le socle —
 * > l'outil agit au-dessus du projet, ou il défait un choix qu'une personne a posé, ou
 * > il écrit hors de la base ce qui orientera les sessions suivantes.**
 *
 * **Le nombre d'outils n'entre pas dans le critère.** `soleraMcp` en porte une vingtaine
 * et `cardFiling` un seul ; ce n'est pas une anomalie, c'est ce que le critère dit. Un
 * découpage par volume redonnerait la matrice outil × portée que la carte #24 a écartée.
 *
 * Ce que le critère retient aujourd'hui, et pourquoi :
 *
 * - `soleraMcp` — le socle : lire, coordonner, écrire en ajout. C'est le terme de
 *   comparaison, pas une famille au sens du critère.
 * - `agentMemory` — écrit hors de la base ce qui orientera les sessions suivantes, sans
 *   que personne ne l'ait relu.
 * - `projectFiling` — agit au-dessus du projet où la session travaille.
 * - `cardFiling` — défait un choix qu'une personne a posé (la colonne, la parente,
 *   l'échéance ou les blocages d'une carte).
 * - `decisions` — n'agit pas sur la base mais sur quelqu'un : il notifie une personne et
 *   lui demande de trancher, ce qui est le contraire du socle, où l'agent se débrouille.
 *
 * Ce que le critère écarte, pour fixer les idées : `add_card_note` écrit, mais en ajout
 * et dans la base ; `update_cards` déplace sans clic, mais seulement la carte de la
 * session et entre « à faire », « à préciser », « en cours » et « à vérifier », qui
 * disent où en est le travail et non ce qu'il vaut — les verdicts, terminé et abandonné,
 * restent à `cardFiling`, qui décide si l'outil peut en déposer la demande ; il écrit
 * aussi sur la description de sa carte, en fin, ou la réécrit tant qu'elle est « à
 * préciser » en gardant l'ancien texte dans une note, et passe en terminé une étape de sa
 * carte que personne d'autre ne traite (#451) ; `create_card` pose parente, échéance et blocages, mais sur une carte qui
 * n'était encore le choix de personne ; `relate_cards` relie n'importe quelles cartes,
 * mais par un lien « liée à » ou « doublon de » qui ne change ni l'ordre ni la colonne,
 * et ne remplace pas une originale déjà posée ; `set_project_image` remplace, mais n'est le jugement de personne et se
 * reprend d'un clic ; `rename_session` de même, borné à la session qui l'appelle, et le
 * titre qu'une personne a donné l'emporte toujours sur le sien ; `start_session` coûte cher, mais ne sort pas du projet. Le
 * `check_script` de `schedule_task` fait tourner du code hors de toute session, mais il
 * ne tourne pas tant qu'une personne n'a pas validé ce texte précis : comme pour
 * la demande de `update_cards`, l'agent propose et c'est le clic qui agit, et toute réécriture
 * par un agent le remet en attente. La garde est donc sur le script et non sur l'outil.
 * Les actions de projet (`register_action`, `run_action`) suivent ce précédent : un clic
 * de l'utilisateur ne lance une action qu'il ne l'ait relue, et un agent qui en change
 * la commande, la nature, le dossier ou l'URL la remet en attente. `run_action` reste
 * permis sur une action non relue, l'agent pouvant jouer la même commande dans son
 * shell : la relecture protège le clic, pas l'agent de lui-même.
 *
 * **Quatre étages d'héritage**, les mêmes pour toutes les familles : conversation →
 * projet (`projects.default_config`) → compte → `config.toml`. Les trois premiers se
 * fusionnent champ par champ (`config-layers.ts`, #120), le dernier seul est un plafond
 * (`&&`), et c'est lui qui fait *disparaître* l'entrée de l'interface. Toutes les
 * couches intérieures veulent donc dire la même chose, ce qui est la condition pour que
 * la valeur affichée se lise ; un étage qui plafonnerait parfois et proposerait parfois
 * la rendrait illisible.
 *
 * **Le prix d'une famille neuve est de quatre endroits** — les trois schémas de CLI
 * ci-dessous et `apps/server/src/config.ts` — **plus deux catalogues i18n.** C'est cet
 * argument, et non le critère, qui a tenu le nombre à quatre. `decisions`, la cinquième,
 * les paie aussi ; son plafond d'instance est seulement allumé par défaut (voir son
 * schéma).
 *
 * Le `offered` d'un outil (`apps/server/src/mcp/tools.ts`, `projectSession` le plus souvent)
 * n'est **pas** une famille et n'a rien à faire dans un écran de réglages : c'est lui qui
 * dit si l'outil a encore un objet quand il n'y a pas de projet.
 */

/**
 * Monte le serveur MCP de Solera, qui ouvre à l'agent l'historique du projet.
 *
 * Vrai par défaut : c'est ce que la plateforme apporte de plus qu'un lancement direct du
 * CLI. Décochable par conversation pour le sujet où cette mémoire n'aide pas, et
 * coupable pour l'instance entière dans `config.toml`. Commun aux deux CLI, le serveur
 * ne devant rien à l'un ni à l'autre.
 *
 * C'est le socle, et les trois familles ci-dessous se découpent *dedans* : les couper
 * toutes laisse le socle, couper celui-ci les emporte avec lui.
 */
const soleraMcpSchema = z.boolean().default(true)

/**
 * Prête aux agents la mémoire de Solera : les trois outils `*_memory`, l'index injecté à
 * Codex et à opencode, et le dossier que Claude reçoit en `autoMemoryDirectory`.
 *
 * **Vrai par défaut** : une session qui ne retient rien est le comportement d'avant
 * Solera, et c'est la famille dont le critère dit qu'elle écrit hors de la base. On la
 * retire pour le sujet qu'on ne veut pas voir orienter les suivants, pas l'inverse.
 *
 * À faux, la mémoire est **éteinte** et non seulement démontée, et c'est vrai des trois
 * CLI : Claude reçoit `autoMemoryEnabled: false`, qui lui retire le dossier sans l'en
 * renvoyer à celui qu'il tient d'habitude (sondé sur Claude Code 2.1.291 : plus aucun
 * chemin de mémoire dans sa session, et aucun repli vers `~/.claude/projects/…`). C'est
 * ce qui permet à la case de s'appeler simplement « Mémoire » : si couper avait laissé
 * Claude écrire dans son dossier à lui, invisible et non partagé, il aurait fallu dire
 * « Mémoire partagée » et expliquer l'effet CLI par CLI.
 *
 * Trois chemins à couper ensemble, et le troisième est le plus facile à oublier : les
 * outils, le `autoMemoryDirectory` de Claude, **et l'index que `memoryAppendixForCodex`
 * injecte en début de session**. Sans lui, la mémoire rentrerait par la fenêtre, en
 * lecture, chez les deux CLI qui n'ont pas de mémoire native.
 */
const agentMemorySchema = z.boolean().default(true)

/**
 * Livre la bibliothèque de skills de Solera, globale et du projet, à la session.
 *
 * Un seul interrupteur, pas un par skill : un skill qu'on n'invoque pas ne coûte que sa
 * description dans le contexte. Coupable pour l'instance dans `config.toml`. Côté
 * Claude, le changer relance la session, les plugins n'étant que des options de
 * lancement ; Codex l'applique à chaud.
 */
const skillLibrarySchema = z.boolean().default(true)

/**
 * Ouvre à l'agent les deux outils de rangement : déclarer un projet, et demander le
 * déplacement d'une conversation.
 *
 * Trois états depuis #120 (`agentRequestPolicySchema`), « Demande mon accord » par
 * défaut (Q12) : le déplacement attend un clic, et c'est ce clic qui accorde une portée
 * au-dessus du projet. En « Automatique », il est accordé au dépôt et a lieu à la fin du
 * tour ; `create_project`, qui n'a jamais attendu de clic, ne distingue pas les deux.
 * Vetoable pour l'instance entière dans `config.toml`, où `[mcp] project_filing = false`
 * fait aussi disparaître l'entrée de l'interface.
 *
 * Un seul réglage de conversation suffit à tenir un agent, alors que les niveaux héritent
 * champ par champ et non en `&&` : aucun des outils du serveur MCP ne touche à une
 * configuration, donc personne d'autre que l'utilisateur ne peut le rouvrir. C'est
 * l'argument qui vaut pour toutes les familles.
 */
const projectFilingSchema = agentRequestPolicySchema.default('ask')

/**
 * Laisse `update_cards` proposer de changer une ou plusieurs cartes du board — leur
 * colonne, leur parente, leur échéance, leurs liens « bloque » —, en disant pourquoi.
 * Fermée, l'outil n'applique que ce que l'agent fait seul sur sa carte.
 *
 * Le critère la retient parce que ces champs sont un choix qu'une personne a posé, et
 * qu'un agent qui les défait se donnerait un satisfecit. La famille ne porte pas d'outil
 * à elle, mais la moitié d'un geste (#366), et ce n'est pas un argument — voir le critère
 * plus haut. Vetoable pour l'instance dans
 * `config.toml`, où `[mcp] card_filing = false` fait aussi disparaître l'entrée de
 * l'interface.
 *
 * **« Demande mon accord » par défaut** (ouvert depuis #66) : l'outil **ne change
 * rien**, il dépose une demande que le propriétaire du projet accorde d'un clic, et c'est
 * le clic qui écrit au nom de la personne. En « Automatique » (#120), l'accord est donné
 * au dépôt, au nom du propriétaire, et seulement quand c'est lui qui l'a réglé. Une proposition ne coûte qu'une lecture, et la
 * clôture d'une carte finie (#69) en a besoin dans toutes les sessions. C'est aussi ce
 * qui permet d'autoriser toutes les colonnes, `abandoned` comprise : le tabou visait
 * l'acte, pas la proposition.
 *
 * Ce qu'un agent fait seul sur **sa** carte n'est pas de cette famille mais du socle
 * (#86, #66) : `update_cards` entre à faire, à préciser, en cours et à vérifier, et les
 * ajouts à sa description et à ses sous-tâches. Ce qui reste ici est exactement ce
 * qu'ils refusent.
 */
const cardFilingSchema = agentRequestPolicySchema.default('ask')

/**
 * `propose_cards` : déposer un brouillon de découpage en cartes (#70), que la personne
 * corrige puis crée d'un clic. Sans réglage jusqu'à #120, ce qui revenait à `ask` ; en
 * `auto`, le brouillon de l'agent est créé tel quel dès son dépôt.
 *
 * Dans le socle et non une famille au sens du critère plus haut : rien ne s'écrit sans
 * l'accord réglé ici, et une carte qu'un agent crée seul (`create_card`) est déjà du
 * socle. Le réglage existe pour le troisième état, pas pour garder l'outil.
 */
const proposeCardsSchema = agentRequestPolicySchema.default('ask')

/** Plafond de `decisionMaxHours` : une semaine, au-delà la question ne parle plus du présent. */
export const MAX_DECISION_HOURS = 168
export const DEFAULT_DECISION_HOURS = 24

/**
 * Ouvre à l'agent `request_decision` : demander à une personne de trancher, sans se
 * bloquer en attendant. La réponse lui revient en message, et le relance.
 *
 * **« Interdit » par défaut** (Q4 du grilling de #120) : c'est une portée qu'on accorde.
 * En « Automatique », personne n'est sollicité : l'option par défaut de l'agent est
 * retenue au dépôt, et le fil le dit. Le critère la
 * retient parce que l'outil n'agit pas sur la base mais sur quelqu'un — il notifie une
 * personne et lui demande un choix — et qu'un agent qui demande tout ne sert plus à rien.
 * Pensé d'abord pour les sessions que personne ne regarde (une tâche planifiée la reçoit
 * par son `config`), mais ouvert à toute session qui l'a : une session interactive qu'on
 * quitte pour la nuit en a le même usage.
 *
 * Vetoable pour l'instance dans `config.toml`, où `[mcp] decisions = false` fait aussi
 * disparaître l'entrée. Ce plafond-là est **allumé par défaut**, à la différence des
 * autres : rien ne s'applique sans une personne, et l'outil ne sort pas du projet.
 */
const decisionsSchema = agentRequestPolicySchema.default('deny')

/**
 * Délai maximal d'une décision, en heures : celui que l'agent demande y est ramené, et
 * c'est celui qui s'applique quand il n'en demande pas. Sans effet tant que `decisions`
 * est faux.
 */
const decisionMaxHoursSchema = z.number().int().min(1).max(MAX_DECISION_HOURS).default(DEFAULT_DECISION_HOURS)

/**
 * Fait attendre la fin du tour aux messages envoyés pendant qu'il tourne, au lieu de
 * les y pousser.
 *
 * Faux par défaut : infléchir est le comportement ordinaire de l'envoi, et son pire
 * cas — un message qui arrive trop tard pour le tour en cours — est exactement ce que
 * la file produit de toute façon. Le réglage existe pour qui préfère écrire la suite
 * sans risquer de couper l'agent, et c'est le seul cas où le composer montre à la fois
 * le carré d'arrêt et la flèche.
 *
 * Réglage d'interface : le serveur le transporte et le conserve, aucun runner ne le
 * lit. Il vit dans la configuration de la conversation parce que c'est là que se
 * règle tout ce qui vaut pour une conversation et pas pour l'instance.
 */
const queueMessagesSchema = z.boolean().default(false)

export const claudeConfigSchema = z.object({
  agent: z.literal('claude'),
  model: z.string(),
  effort: claudeEffortSchema,
  permissionMode: claudePermissionModeSchema,
  additionalDirectories: z.array(z.string()).default([]),
  /** Identifiants de serveurs du registre MCP actifs sur cette conversation. */
  mcpServers: z.array(z.string()).default([]),
  soleraMcp: soleraMcpSchema,
  agentMemory: agentMemorySchema,
  projectFiling: projectFilingSchema,
  cardFiling: cardFilingSchema,
  proposeCards: proposeCardsSchema,
  decisions: decisionsSchema,
  decisionMaxHours: decisionMaxHoursSchema,
  skillLibrary: skillLibrarySchema,
  queueMessages: queueMessagesSchema,
  /**
   * Ignore les serveurs déclarés sur le disque du CLI (`~/.claude.json`, `.mcp.json`,
   * connecteurs claude.ai) pour ne garder que ceux de Solera.
   *
   * Faux par défaut : activer l'isolation d'office ferait disparaître sans prévenir des
   * serveurs que l'utilisateur a déclarés lui-même. Propre à Claude, Codex n'ayant pas
   * d'équivalent : son `config.toml` et son `codex_apps` intégré restent de toute façon.
   */
  strictMcp: z.boolean().default(false),
  /**
   * Mode rapide de Claude Code : même modèle, réponses plus rapides, facturées à part.
   *
   * Sur un abonnement, l'usage part en crédits d'usage, hors quota du forfait, et le
   * premier tour en mode rapide repaie le contexte entier à ce tarif, une fois par
   * conversation : c'est un réglage à poser au départ plutôt qu'à bascule. Seuls
   * certains modèles le gèrent (`supportsFastMode` dans le catalogue) ; l'activer sur
   * un autre fait basculer le CLI sur Opus. C'est le SDK qui doit opter : un `/fast`
   * tapé dans une session headless répond « non disponible », relevé à la sonde.
   */
  fastMode: z.boolean().default(false),
  /**
   * Ultracode de Claude Code : orchestration par workflows multi-agents sur chaque
   * tâche de fond, le coût en tokens n'étant plus une contrainte. Le mot-clé
   * « ultracode » dans un message n'en ouvre qu'un tour ; ce réglage le tient pour
   * toute la session. Propre à la session, jamais écrit dans les fichiers du CLI.
   * Depuis Claude Code 2.1.284, il n'impose plus l'effort `xhigh` et tient à tout
   * niveau, mais le CLI ne l'ouvre toujours qu'aux modèles qui gèrent `xhigh` (sondé
   * sur 2.1.296 : ouvert à Haiku 5.5, refusé à Haiku 4.5 et Sonnet 4.6).
   */
  ultracode: z.boolean().default(false),
  /**
   * Style de sortie du CLI (`Concise`, `Explanatory`…), parmi ceux que le catalogue
   * annonce. Vide pour laisser le style par défaut.
   */
  outputStyle: z.string().default(''),
  /**
   * Modèle conseiller (`/advisor`), que le modèle principal peut consulter en cours de
   * tâche. Vide pour ne pas en donner : chaque consultation est un appel de plus.
   */
  advisorModel: z.string().default(''),
  /**
   * Garde-fous d'une session que personne ne regarde, pensés pour l'API de tâches :
   * coût cumulé en dollars et nombre d'appels de modèle au-delà desquels le CLI
   * referme le tour en erreur (`error_max_budget_usd`, `error_max_turns`). Comptés par
   * process : une session relancée pour un réglage repart de zéro. `null` ne plafonne
   * rien, ce qui est le défaut d'une conversation humaine ; le composer ne les montre
   * pas.
   */
  maxBudgetUsd: z.number().positive().nullable().default(null),
  maxTurns: z.number().int().positive().nullable().default(null),
  /**
   * Compte Claude de Solera dont le jeton est passé à la session, `null` pour la
   * connexion du CLI (`/login`). Un identifiant et non le jeton : la configuration
   * voyage jusqu'au navigateur, le jeton reste chiffré en base. Le changer relance la
   * session, le CLI ne lisant son jeton qu'au lancement.
   */
  account: z.string().nullable().default(null),
})
export type ClaudeConfig = z.infer<typeof claudeConfigSchema>

/**
 * Les valeurs Codex ci-dessous ne sont pas choisies par Solera : elles doivent
 * refléter `@solera/codex-bindings`, généré par le binaire installé. Les
 * assertions de type en fin de fichier échouent à la compilation si elles divergent,
 * ce qui rend impossible une recopie approximative comme celle qui traînait ici.
 */

/** Variante objet de `AskForApproval`, qui règle chaque garde-fou séparément. */
export const codexGranularApprovalSchema = z.object({
  granular: z.object({
    sandbox_approval: z.boolean(),
    rules: z.boolean(),
    skill_approval: z.boolean(),
    request_permissions: z.boolean(),
    mcp_elicitations: z.boolean(),
  }),
})

export const codexApprovalNameSchema = z.enum(['untrusted', 'on-request', 'never'])

export type CodexApprovalName = z.infer<typeof codexApprovalNameSchema>

/**
 * Fidèle au protocole : c'est ce schéma que l'assertion de dérive compare à
 * `AskForApproval` généré. Il ne doit accepter que ce que Codex accepte.
 */
export const codexApprovalSchema = z.union([
  codexApprovalNameSchema,
  codexGranularApprovalSchema,
])

/**
 * Ce que Solera accepte dans une configuration de conversation : le protocole, plus
 * la sentinelle `CLI_DEFAULT`.
 *
 * `thread/start` et `turn/start` déclarent `approvalPolicy` nullable, et un null y
 * signifie « applique la politique configurée dans le CLI ». La sentinelle exprime
 * exactement cet état, au même titre que pour le modèle et l'effort.
 *
 * `on-failure`, déprécié de longue date, a disparu du protocole avec Codex 0.146. Les
 * conversations écrites avant le retrait le portent encore en base : elles se relisent
 * sur `on-request`, le plus proche, plutôt que de devenir illisibles.
 */
export const codexApprovalConfigSchema = z.preprocess(
  (value) => (value === 'on-failure' ? 'on-request' : value),
  z.union([z.literal(''), codexApprovalNameSchema, codexGranularApprovalSchema]),
)

export const codexSandboxSchema = z.enum([
  'read-only',
  'workspace-write',
  'danger-full-access',
])

/**
 * `ReasoningEffort` est une chaîne libre dans le protocole : les niveaux réellement
 * acceptés dépendent du modèle et sont annoncés par `model/list`
 * (`supportedReasoningEfforts`). Toute énumération figée ici serait une invention.
 */
export const codexEffortSchema = z.string()

/**
 * Mode de collaboration Codex, l'équivalent du mode Plan de Claude.
 *
 * Ce n'est pas une invention de Solera : le mode est porté par `turn/start`, derrière
 * la capacité `experimentalApi`, et c'est lui qui décide des outils accessibles au
 * modèle. En `default`, `request_user_input` est refusé par le routeur du CLI, donc
 * l'agent ne peut pas poser de question à choix : il se rabat sur une liste écrite
 * dans sa réponse.
 */
export const codexModeSchema = z.enum(['plan', 'default'])
export type CodexMode = z.infer<typeof codexModeSchema>

export const codexConfigSchema = z.object({
  agent: z.literal('codex'),
  /** Vide signifie « modèle par défaut du CLI », résolu à la création. */
  model: z.string(),
  reasoningEffort: codexEffortSchema,
  collaborationMode: codexModeSchema.default('default'),
  askForApproval: codexApprovalConfigSchema,
  sandbox: codexSandboxSchema,
  webSearch: z.boolean().default(false),
  profile: z.string().nullable().default(null),
  additionalDirectories: z.array(z.string()).default([]),
  /** Identifiants de serveurs du registre MCP actifs sur cette conversation. */
  mcpServers: z.array(z.string()).default([]),
  soleraMcp: soleraMcpSchema,
  agentMemory: agentMemorySchema,
  projectFiling: projectFilingSchema,
  cardFiling: cardFilingSchema,
  proposeCards: proposeCardsSchema,
  decisions: decisionsSchema,
  decisionMaxHours: decisionMaxHoursSchema,
  skillLibrary: skillLibrarySchema,
  queueMessages: queueMessagesSchema,
  /**
   * Compte Codex de Solera dont le home est donné à la session (`CODEX_HOME`), `null`
   * pour la connexion du CLI. Même raison d'être que `ClaudeConfig.account` ; le
   * changer relance l'app-server, qui ne lit son home qu'au lancement.
   */
  account: z.string().nullable().default(null),
})
export type CodexConfig = z.infer<typeof codexConfigSchema>

/**
 * Règle d'opencode pour une famille d'outils : demander, laisser faire, refuser.
 *
 * La chaîne vide est la sentinelle `CLI_DEFAULT` : Solera ne pose alors aucune règle
 * et celle de l'`opencode.json` de l'utilisateur s'applique (à défaut, opencode laisse
 * faire). Les valeurs sont celles de `PermissionActionConfig` dans l'OpenAPI.
 */
export const opencodePermissionSchema = z.enum(['', 'ask', 'allow', 'deny'])
export type OpencodePermission = z.infer<typeof opencodePermissionSchema>

/**
 * Les familles d'outils que Solera règle. opencode en connaît d'autres (`read`,
 * `task`, `skill`…) : elles gardent la règle du CLI, les exposer toutes ferait un écran
 * de réglages que personne ne lit.
 */
export const opencodePermissionsSchema = z.object({
  edit: opencodePermissionSchema.default('ask'),
  bash: opencodePermissionSchema.default('ask'),
  webfetch: opencodePermissionSchema.default(''),
})
export type OpencodePermissions = z.infer<typeof opencodePermissionsSchema>

export const opencodeConfigSchema = z.object({
  agent: z.literal('opencode'),
  /** `fournisseur/modèle`, tel qu'opencode l'écrit. Vide : le défaut du CLI. */
  model: z.string(),
  /**
   * Variante du modèle (`low`, `high`, `max`…), l'équivalent de l'effort chez les deux
   * autres. Chaîne libre : chaque modèle annonce les siennes dans le catalogue.
   */
  variant: z.string().default(''),
  /**
   * Agent primaire d'opencode qui mène le tour : `build`, `plan`, ou un agent déclaré
   * par l'utilisateur. C'est le pendant du `collaborationMode` de Codex, à ceci près
   * que la liste est ouverte. Nommé ainsi parce que `agent` est déjà le discriminant.
   */
  primaryAgent: z.string().default('build'),
  permissions: opencodePermissionsSchema.default({}),
  additionalDirectories: z.array(z.string()).default([]),
  /** Identifiants de serveurs du registre MCP actifs sur cette conversation. */
  mcpServers: z.array(z.string()).default([]),
  soleraMcp: soleraMcpSchema,
  agentMemory: agentMemorySchema,
  projectFiling: projectFilingSchema,
  cardFiling: cardFilingSchema,
  proposeCards: proposeCardsSchema,
  decisions: decisionsSchema,
  decisionMaxHours: decisionMaxHoursSchema,
  skillLibrary: skillLibrarySchema,
  queueMessages: queueMessagesSchema,
})
export type OpencodeConfig = z.infer<typeof opencodeConfigSchema>

/**
 * Modes de Grok Build, tels que son ACP les connaît (sondé sur 1.0.62) : `default`
 * demande avant d'écrire ou d'exécuter, `auto` laisse un classifieur trancher,
 * `bypassPermissions` est son `yoloMode`, `plan` son mode de session qui interdit
 * d'écrire jusqu'à la validation du plan. Le `--permission-mode` du TUI en connaît
 * d'autres (`acceptEdits`, `dontAsk`), que l'ACP ne relaie pas.
 */
export const grokPermissionModeSchema = z.enum(['default', 'auto', 'plan', 'bypassPermissions'])
export type GrokPermissionMode = z.infer<typeof grokPermissionModeSchema>

export const grokConfigSchema = z.object({
  agent: z.literal('grok'),
  /** Identifiant du catalogue de Grok (`grok-4.6`…). Vide : le défaut du CLI. */
  model: z.string(),
  /**
   * Effort de raisonnement, parmi ceux que le modèle annonce (`low` → `xhigh` sur
   * grok-4.6, sans `xhigh` sur grok-4.5). Chaîne libre pour la même raison que chez
   * Codex : la liste dépend du modèle.
   */
  reasoningEffort: z.string().default(''),
  permissionMode: grokPermissionModeSchema.default('default'),
  /** Recherche web et lecture de pages, que Grok ouvre d'office (`--disable-web-search`). */
  webSearch: z.boolean().default(true),
  additionalDirectories: z.array(z.string()).default([]),
  /** Identifiants de serveurs du registre MCP actifs sur cette conversation. */
  mcpServers: z.array(z.string()).default([]),
  soleraMcp: soleraMcpSchema,
  agentMemory: agentMemorySchema,
  projectFiling: projectFilingSchema,
  cardFiling: cardFilingSchema,
  proposeCards: proposeCardsSchema,
  decisions: decisionsSchema,
  decisionMaxHours: decisionMaxHoursSchema,
  skillLibrary: skillLibrarySchema,
  /**
   * Compte Grok de Solera dont le home est donné à la session (`GROK_HOME`), `null` pour
   * la connexion du CLI. Le changer relance le process, qui ne lit son home qu'au lancement.
   */
  account: z.string().nullable().default(null),
  queueMessages: queueMessagesSchema,
})
export type GrokConfig = z.infer<typeof grokConfigSchema>

export const agentConfigSchema = z.discriminatedUnion('agent', [
  claudeConfigSchema,
  codexConfigSchema,
  opencodeConfigSchema,
  grokConfigSchema,
])
export type AgentConfig = z.infer<typeof agentConfigSchema>

/**
 * Chaîne vide = « laisser le CLI décider ». Le serveur la remplace par le modèle et
 * l'effort réellement annoncés par le CLI au moment de créer la conversation.
 *
 * Écrire ici un identifiant au jugé (`gpt-5-codex`, qui n'existe pas) donne une
 * conversation qui échoue au lancement, des mois après la faute.
 */
export const CLI_DEFAULT = ''

export const DEFAULT_CLAUDE_CONFIG: ClaudeConfig = {
  agent: 'claude',
  model: CLI_DEFAULT,
  effort: 'medium',
  permissionMode: 'manual',
  additionalDirectories: [],
  mcpServers: [],
  soleraMcp: true,
  agentMemory: true,
  projectFiling: 'ask',
  cardFiling: 'ask',
  proposeCards: 'ask',
  decisions: 'deny',
  decisionMaxHours: DEFAULT_DECISION_HOURS,
  skillLibrary: true,
  queueMessages: false,
  strictMcp: false,
  fastMode: false,
  ultracode: false,
  outputStyle: CLI_DEFAULT,
  advisorModel: CLI_DEFAULT,
  maxBudgetUsd: null,
  maxTurns: null,
  account: null,
}

export const DEFAULT_CODEX_CONFIG: CodexConfig = {
  agent: 'codex',
  model: CLI_DEFAULT,
  reasoningEffort: CLI_DEFAULT,
  askForApproval: 'on-request',
  collaborationMode: 'default',
  sandbox: 'workspace-write',
  webSearch: false,
  profile: null,
  additionalDirectories: [],
  mcpServers: [],
  soleraMcp: true,
  agentMemory: true,
  projectFiling: 'ask',
  cardFiling: 'ask',
  proposeCards: 'ask',
  decisions: 'deny',
  decisionMaxHours: DEFAULT_DECISION_HOURS,
  skillLibrary: true,
  queueMessages: false,
  account: null,
}

export const DEFAULT_OPENCODE_CONFIG: OpencodeConfig = {
  agent: 'opencode',
  model: CLI_DEFAULT,
  variant: CLI_DEFAULT,
  primaryAgent: 'build',
  // opencode laisse tout faire par défaut. Solera part de « demander » pour ce qui
  // écrit ou exécute, comme le mode manuel de Claude et le `on-request` de Codex.
  permissions: { edit: 'ask', bash: 'ask', webfetch: CLI_DEFAULT },
  additionalDirectories: [],
  mcpServers: [],
  soleraMcp: true,
  agentMemory: true,
  projectFiling: 'ask',
  cardFiling: 'ask',
  proposeCards: 'ask',
  decisions: 'deny',
  decisionMaxHours: DEFAULT_DECISION_HOURS,
  skillLibrary: true,
  queueMessages: false,
}

export const DEFAULT_GROK_CONFIG: GrokConfig = {
  agent: 'grok',
  model: CLI_DEFAULT,
  reasoningEffort: CLI_DEFAULT,
  // Le mode qui demande avant d'écrire ou d'exécuter, comme les défauts des trois autres.
  permissionMode: 'default',
  webSearch: true,
  additionalDirectories: [],
  mcpServers: [],
  soleraMcp: true,
  agentMemory: true,
  projectFiling: 'ask',
  cardFiling: 'ask',
  proposeCards: 'ask',
  decisions: 'deny',
  decisionMaxHours: DEFAULT_DECISION_HOURS,
  skillLibrary: true,
  account: null,
  queueMessages: false,
}

/**
 * Garde-fou de compilation : si `pnpm codex:types` fait apparaître une nouvelle
 * variante d'approbation ou de sandbox, ces alias deviennent `never` et le typecheck
 * échoue. C'est ce qui empêche les schémas Zod ci-dessus de mentir sur le protocole.
 */
type Exactly<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false

/**
 * `false` et non `never` : `never extends true` est vrai, donc une assertion bâtie
 * sur `never` passerait toujours et ne servirait à rien.
 */
type AssertTrue<T extends true> = T

export type ApprovalMatchesProtocol = AssertTrue<
  Exactly<z.infer<typeof codexApprovalSchema>, AskForApproval>
>
export type SandboxMatchesProtocol = AssertTrue<
  Exactly<z.infer<typeof codexSandboxSchema>, SandboxMode>
>
export type ModeMatchesProtocol = AssertTrue<Exactly<z.infer<typeof codexModeSchema>, ModeKind>>

/**
 * Relit une configuration stockée en base.
 *
 * Passer par le schéma plutôt que par un cast : ses valeurs par défaut rattrapent les
 * conversations écrites avant l'ajout d'un réglage. Sans ça, le champ manquant partait
 * `undefined` au CLI, qui rejetait le tour, longtemps après la mise à jour qui l'a
 * introduit.
 */
export function parseAgentConfig(stored: string): AgentConfig {
  return agentConfigSchema.parse(JSON.parse(stored))
}

/**
 * Table plutôt que ternaire : un CLI ajouté à l'enum sans sa ligne ici ne compile
 * pas, là où le ternaire binaire lui aurait attribué les défauts Codex en silence.
 */
export const DEFAULT_CONFIGS: Record<AgentConfig['agent'], AgentConfig> = {
  claude: DEFAULT_CLAUDE_CONFIG,
  codex: DEFAULT_CODEX_CONFIG,
  opencode: DEFAULT_OPENCODE_CONFIG,
  grok: DEFAULT_GROK_CONFIG,
}

export function defaultConfigFor(agent: AgentConfig['agent']): AgentConfig {
  return DEFAULT_CONFIGS[agent]
}


/**
 * La configuration d'une session confinée laissée seule (D15, #425) : le confinement est
 * son garde-fou, et une demande y attendrait quelqu'un pour rien. Claude et Grok passent
 * en auto mode, où un classifieur tranche chaque appel, jamais en bypass. Codex n'a pas
 * d'auto mode : `never`, et son propre bac à sable lâché, puisque celui de Solera
 * l'enferme déjà (ce que recommande OpenAI dans un environnement isolé). opencode n'a pas
 * de session confinée : il reste tel quel. Le reste de la configuration ne bouge pas.
 */
export function confinedConfig(config: AgentConfig): AgentConfig {
  switch (config.agent) {
    case 'claude':
      return { ...config, permissionMode: 'auto' }
    case 'codex':
      return { ...config, askForApproval: 'never', sandbox: 'danger-full-access' }
    case 'grok':
      return { ...config, permissionMode: 'auto' }
    case 'opencode':
      return config
  }
}

/**
 * Qui lance une session autonome (D15, #425) : une tâche planifiée, ou une session qui en
 * délègue une autre (pilotage d'une carte mère, `start_session`, relecture). Une tâche
 * est confinée sauf choix contraire et garde le mode de permission qu'on lui a choisi ;
 * une session déléguée tourne dans l'environnement du projet, en auto mode, tant que le
 * broker de push ne suffit pas à ses livraisons.
 */
export type AutonomousLaunch = 'task' | 'delegated'

/**
 * La configuration d'une session autonome, quel que soit ce qu'on a demandé : jamais de
 * bypass, ni `never` sans bac à sable hors d'un confinement. Confinée, celle de
 * `confinedConfig`. Dans l'environnement du projet (`open`), Claude et Grok passent du
 * bypass à l'auto mode, et une session déléguée y passe toujours, personne n'étant là
 * pour répondre. Codex garde son bac à sable s'il ne demande rien, et opencode, qui n'a
 * pas d'auto mode, demande pour chaque modification et chaque commande qu'il ne refuse pas.
 */
export function autonomousConfig(config: AgentConfig, confined: boolean, launch: AutonomousLaunch): AgentConfig {
  if (confined) return confinedConfig(config)
  switch (config.agent) {
    case 'claude':
      return config.permissionMode === 'bypassPermissions' || launch === 'delegated' ? { ...config, permissionMode: 'auto' } : config
    case 'grok':
      return config.permissionMode === 'bypassPermissions' || launch === 'delegated' ? { ...config, permissionMode: 'auto' } : config
    case 'codex':
      return config.askForApproval === 'never' && config.sandbox === 'danger-full-access' ? { ...config, sandbox: 'workspace-write' } : config
    case 'opencode': {
      const ask = (value: OpencodePermission): OpencodePermission => (value === 'deny' ? 'deny' : 'ask')
      return { ...config, permissions: { ...config.permissions, edit: ask(config.permissions.edit), bash: ask(config.permissions.bash) } }
    }
  }
}

/**
 * Un CLI peut-il tourner seul dans ce profil (D15) : opencode, qui n'a ni auto mode ni
 * compte isolé, ne tourne seul qu'hors confinement, en demandant.
 */
export function runsUnattended(agent: AgentConfig['agent'], confined: boolean): boolean {
  return !(confined && agent === 'opencode')
}

/**
 * Ce qu'une session autonome dans l'environnement du projet ne peut pas recevoir (D15) :
 * le bypass de Claude ou de Grok, ou Codex sans bac à sable ni demande. Sert à refuser une
 * tâche qui le demande, plutôt que de le corriger sans le dire.
 */
export function isBypassConfig(config: AgentConfig): boolean {
  switch (config.agent) {
    case 'claude':
    case 'grok':
      return config.permissionMode === 'bypassPermissions'
    case 'codex':
      return config.askForApproval === 'never' && config.sandbox === 'danger-full-access'
    case 'opencode':
      return false
  }
}

/**
 * Sauter les demandes de permission exige `sealed` (D10, #633) : hors d'une session
 * scellée, le bypass de Claude et de Grok devient l'auto mode, où un classifieur tranche
 * chaque appel. Codex garde `never` et `danger-full-access` dans un confinement, où srt
 * l'enferme (D15) ; hors confinement, il retrouve son bac à sable. Appliqué à chaque
 * calcul de la configuration d'un fil : un niveau hérité passé en bypass n'y échappe pas.
 */
export function permissionsForProfile(config: AgentConfig, profile: 'open' | 'workspace' | 'sealed'): AgentConfig {
  if (profile === 'sealed' || !isBypassConfig(config)) return config
  switch (config.agent) {
    case 'claude':
    case 'grok':
      return { ...config, permissionMode: 'auto' }
    case 'codex':
      return profile === 'workspace' ? config : { ...config, sandbox: 'workspace-write' }
    case 'opencode':
      return config
  }
}

/** Un mode qui saute les demandes est-il proposé dans ce profil (#633) ? */
export function allowsBypass(profile: 'open' | 'workspace' | 'sealed'): boolean {
  return profile === 'sealed'
}

/**
 * Les garde-fous de `from` (mode, approbation, bac à sable) posés sur `config` : ce que
 * reprend un brouillon qui quitte un environnement confiné, pour ne pas garder le mode
 * sans autorisation hors du confinement.
 */
export function withPermissionsOf(config: AgentConfig, from: AgentConfig): AgentConfig {
  if (config.agent === 'claude' && from.agent === 'claude') return { ...config, permissionMode: from.permissionMode }
  if (config.agent === 'grok' && from.agent === 'grok') return { ...config, permissionMode: from.permissionMode }
  if (config.agent === 'codex' && from.agent === 'codex') {
    return { ...config, askForApproval: from.askForApproval, sandbox: from.sandbox }
  }
  return config
}
