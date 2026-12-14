import type { CardDraft, CardDraftCreated, CardDraftRef } from './card-draft.js'
import type {
  AgentQuestion,
  AgentSkillDto,
  BackgroundTask,
  CardCloseOutcome,
  CardColumn,
  CheckpointFile,
  ContentBlock,
  ContextBreakdown,
  ElicitationField,
  ElicitationValue,
  EnvironmentStep,
  EventBodyRef,
  Loop,
  McpServerStatus,
  PermissionOption,
  PlanFollowUpOption,
  SoleraEvent,
  SlashCommandDto,
  ToolPresentation,
} from './index.js'

/**
 * Fold du journal vers le modèle d'affichage (invariant I2 : le rendu est une
 * fonction pure du journal, rejouable depuis zéro).
 *
 * Aucune information affichée ne doit provenir d'ailleurs que d'ici. Si un état de
 * l'UI n'est pas dérivable de cette fonction, c'est que l'événement manque côté
 * serveur, pas qu'il faut une variable d'état supplémentaire côté client.
 *
 * Partagé entre le web et le serveur : le serveur en tient une projection par
 * conversation (`thread-projection.ts`), pour qu'ouvrir un long fil ne demande plus
 * de replier tout son journal. Le fold ne dit donc rien dans une langue : ce qui se
 * traduit garde sa clé (`NoticeItem.translation`), et le web la rend.
 */

export interface MessageItem {
  kind: 'message'
  id: string
  role: 'user' | 'assistant'
  /** Date du premier événement qui a créé le message, en millisecondes. */
  ts: number
  /** Position dans le journal, seul repère utilisable pour couper le fil (fork). */
  seq: number
  blocks: ContentBlock[]
  /** Texte en cours de réception, vidé dès que le message correspondant arrive. */
  streamingText: string
  streamingThinking: string
  /** Appel qui a lancé le sous-agent auteur du message. Null pour l'agent principal. */
  parentToolCallId: string | null
}

export interface ToolItem {
  kind: 'tool'
  id: string
  /** Date d'ouverture de l'appel : la seule base pour un chronomètre en cours. */
  ts: number
  name: string
  input: unknown
  output: unknown
  /** Intitulé humain, étiquette MCP et fichiers touchés, quand le harnais les donne. */
  presentation?: ToolPresentation
  /**
   * Taille réelle de la sortie quand `output` n'en est qu'un aperçu, sinon null. Une
   * relecture d'historique réduit les sorties volumineuses ; la carte demande le corps
   * complet à l'ouverture.
   */
  outputBytes: number | null
  /** Entrée volumineuse laissée au serveur : `input` n'en porte qu'un aperçu. */
  inputRef?: EventBodyRef
  /** Sortie laissée au serveur, demandée quand la carte s'ouvre. */
  outputRef?: EventBodyRef
  status: 'running' | 'done' | 'failed' | 'interrupted'
  durationMs: number | null
  parentToolCallId: string | null
}

export interface PermissionItem {
  kind: 'permission'
  id: string
  toolName: string
  input: unknown
  suggestions: PermissionOption[]
  status: 'pending' | 'allowed' | 'denied' | 'expired'
  /** Phrase rédigée par le CLI, qui sait pourquoi il demande. Null s'il n'en donne pas. */
  title: string | null
  description: string | null
}

/**
 * Un rangement qu'un agent demande, en attente ou déjà tranché.
 *
 * Ne bloque pas le tour, à la différence d'une permission : l'agent a continué son
 * travail après avoir déposé la demande, et c'est pourquoi `isAwaitingUser` l'ignore.
 */
export interface FilingItem {
  kind: 'filing'
  id: string
  /** Le fil déplacé : celui-ci, puisque la demande apparaît dans son journal. */
  conversationId: string
  conversationTitle: string
  projectName: string
  /** Ce que le déplacement détache, et qui reste dans le projet de départ. */
  worktree: { name: string; dirtyFiles: number } | null
  card: { number: number; title: string } | null
  resumable: boolean
  status: 'pending' | 'accepted' | 'refused' | 'impossible'
  /** Code du motif d'un `impossible`, traduit à l'affichage. Null partout ailleurs. */
  reason: string | null
  /**
   * Appliquée d'office par le réglage « Automatique » (#120) : le fil le dit, et n'offre
   * aucun bouton.
   */
  automatic?: boolean
}

/**
 * Un déplacement de cartes qu'un agent propose, en attente ou déjà tranché.
 *
 * Posé dans le fil de la conversation **qui demande** : une carte n'a pas de fil à elle.
 * C'est pourtant le propriétaire du projet qui accorde, pas celui de la conversation —
 * d'où `canDecide` calculé à part de celui des autres demandes.
 */
export interface CardFilingItem {
  kind: 'cardFiling'
  id: string
  /**
   * Les changements proposés, carte par carte : la colonne, et depuis #66 la parente,
   * l'échéance et les liens « bloque ». Chacun est facultatif, une ligne en porte au
   * moins un.
   */
  cards: Extract<SoleraEvent, { type: 'card_filing.requested' }>['cards']
  status: 'pending' | 'accepted' | 'refused' | 'impossible'
  /** Code du motif d'un `impossible`, traduit à l'affichage. Null partout ailleurs. */
  reason: string | null
  /**
   * Ce qui a réellement bougé, tel que le clic l'a écrit. Vide tant que la demande
   * attend : entre le dépôt et le clic, une carte peut avoir bougé toute seule.
   */
  moved: { number: number; fromColumn: CardColumn; toColumn: CardColumn }[]
  /**
   * Les cartes dont le clic a appliqué les changements, ou `null` : la demande attend,
   * ou date d'avant #66, où `moved` disait tout.
   */
  applied: number[] | null
  /** Ce que les clôtures accordées ont fait (#69) ; vide tant que la demande attend. */
  closed: CardCloseOutcome[]
  /**
   * Appliquée d'office par le réglage « Automatique » (#120) : le fil le dit, et n'offre
   * aucun bouton.
   */
  automatic?: boolean
}

/**
 * Un brouillon de découpage en cartes (`propose_cards`, #70), en attente ou clos.
 *
 * Le fil le montre comme un bloc éditable tant qu'il attend : la personne corrige, puis
 * crée ou refuse. Une nouvelle proposition de la même session le clôt en `superseded`.
 */
export interface CardDraftItem {
  kind: 'cardDraft'
  id: string
  draft: CardDraft
  status: 'pending' | 'created' | 'refused' | 'superseded' | 'impossible'
  /** Code du motif d'un `impossible`, traduit à l'affichage. Null partout ailleurs. */
  reason: string | null
  /** La parente des cartes créées, une fois la validation faite. */
  parent: CardDraftRef | null
  /** Les cartes créées, vides tant que rien ne l'est. */
  created: CardDraftCreated[]
  /**
   * Appliquée d'office par le réglage « Automatique » (#120) : le fil le dit, et n'offre
   * aucun bouton.
   */
  automatic?: boolean
}

/**
 * Une décision que la session a demandée (`request_decision`), en attente ou close.
 *
 * Elle ne bloque rien : l'agent a continué, ou fini son tour. Le fil la montre à sa place
 * chronologique, avec de quoi ouvrir le dialogue de réponse, puis ce qu'il en est advenu.
 */
export interface DecisionItem {
  kind: 'decision'
  id: string
  question: string
  options: string[]
  defaultOption: string | null
  /** Null sans échéance (#119). */
  expiresAt: number | null
  status: 'pending' | 'user' | 'default' | 'expired' | 'withdrawn'
  option: string | null
  text: string | null
  /**
   * Appliquée d'office par le réglage « Automatique » (#120) : le fil le dit, et n'offre
   * aucun bouton.
   */
  automatic?: boolean
}

/** Une question posée par l'agent, en attente ou déjà tranchée. */
export interface QuestionItem {
  kind: 'question'
  id: string
  questions: AgentQuestion[]
  status: 'pending' | 'answered' | 'cancelled' | 'expired'
  /** Réponses retenues, par identifiant de question. Vide tant qu'on n'a pas répondu. */
  answers: Record<string, string[]>
  blocking: boolean
}

/** Une saisie réclamée par un serveur MCP. */
export interface ElicitationItem {
  kind: 'elicitation'
  id: string
  serverName: string
  mode: 'form' | 'url'
  message: string
  url: string | null
  fields: ElicitationField[]
  title: string | null
  status: 'pending' | 'accept' | 'decline' | 'cancel' | 'expired'
  content: Record<string, ElicitationValue>
}

/** Un plan soumis à validation avant passage à l'exécution. */
export interface PlanItem {
  kind: 'plan'
  id: string
  plan: string
  status: 'pending' | 'approved' | 'rejected' | 'expired'
  /** Suites proposées par l'adaptateur ; vide sur les journaux d'avant le champ. */
  followUpOptions: PlanFollowUpOption[]
  /** L'`id` de l'option retenue, opaque pour l'UI. */
  followUpMode: string | null
}

export interface ErrorItem {
  kind: 'error'
  id: string
  code: string
  message: string
  recoverable: boolean
  /** Le compte refusé, sur un `auth_failed` : voir l'événement `error`. */
  account?: { id: string | null; label: string | null }
}

/** Repère discret dans le fil, sans contenu propre (changement de modèle, reprise). */
export interface NoticeItem {
  kind: 'notice'
  id: string
  text: string
  /** Texte à traduire au rendu, à la place de `text`, qui reste alors vide. */
  translation?:
    | { key: 'activity.modelChanged'; model: string }
    | { key: 'checkpoint.restored.notice'; written: number; deleted: number }
    | { key: 'activity.configRestartDeferred' }
    | { key: 'compaction'; pre: number | null; post: number | null }
    | { key: 'devcontainer.starting' | 'devcontainer.confined.starting'; line: string }
    | { key: 'devcontainer.ready' | 'devcontainer.confined.ready' }
  level?: 'info' | 'warning'
  details?: unknown
}

/** Une étape du démarrage d'un environnement, telle que le fil la coche (#743). */
export interface StartupStepItem {
  scope: 'project' | 'session'
  step: EnvironmentStep
  status: 'running' | 'done' | 'warning' | 'failed'
  detail?: string
  /** Date de début, celle du journal : la durée d'une étape en cours se compte de là. */
  startedAt: number
  durationMs?: number
  line?: string
  output?: string
  message?: string
}

/** Le démarrage de l'environnement d'une session : ses étapes, dans l'ordre (#743). */
export interface StartupItem {
  kind: 'startup'
  id: string
  status: 'running' | 'done' | 'failed'
  steps: StartupStepItem[]
}

export interface PlanProgressItem {
  kind: 'plan_progress'
  id: string
  items: Extract<SoleraEvent, { type: 'plan.updated' }>['items']
}

export interface DiffItem {
  kind: 'diff'
  id: string
  files: Extract<SoleraEvent, { type: 'diff.updated' }>['files']
  patch?: string
  /** Patch volumineux laissé au serveur, demandé quand la carte s'ouvre. */
  patchRef?: EventBodyRef
}

/**
 * Le compte rendu d'un travail que le fil ne suivait plus.
 *
 * Seuls les travaux devenus autonomes en ont un. Un sous-agent que le fil suit rend
 * déjà son résultat dans l'appel qui l'a lancé : le répéter ici mettrait deux fois la
 * même chose à l'écran.
 */
export interface TaskItem {
  kind: 'task'
  id: string
  description: string
  status: 'completed' | 'failed' | 'stopped'
  summary: string
  durationMs: number | null
}

/**
 * `position` : le `seq` de l'événement qui a fait naître l'élément. Il ne bouge plus
 * ensuite, et c'est lui qui ordonne et pagine les lignes de la projection.
 */
export type ChatItem = (
  | MessageItem
  | ToolItem
  | PermissionItem
  | FilingItem
  | CardFilingItem
  | CardDraftItem
  | DecisionItem
  | QuestionItem
  | ElicitationItem
  | PlanItem
  | ErrorItem
  | NoticeItem
  | TaskItem
  | PlanProgressItem
  | DiffItem
  | StartupItem
) & { position?: number }

/** Vrai si un élément attend une décision de l'utilisateur pour que le tour reprenne. */
export function isAwaitingUser(item: ChatItem): boolean {
  if (item.kind === 'question' && !item.blocking) return false
  return (
    (item.kind === 'permission' ||
      item.kind === 'question' ||
      item.kind === 'elicitation' ||
      item.kind === 'plan') &&
    item.status === 'pending'
  )
}

/**
 * Un message en attente de la fin du tour courant.
 *
 * Volontairement hors de `items` : il ne fait pas partie du fil, il s'affiche après
 * l'indicateur d'activité pour montrer que l'agent traite ce qui est au-dessus. Le
 * mettre dans `items` obligerait la réglette et le regroupement d'outils à l'ignorer.
 */
export interface QueuedMessage {
  queueId: string
  text: string
  attachmentCount: number
}

/**
 * Message d'une autre session que Solera a retenu au lieu de relancer celle-ci.
 *
 * Hors de `items` pour la même raison que la file : l'agent ne l'a pas lu. `text` est
 * l'enveloppe complète, à lire avec `parseSessionMessage`.
 */
export interface HeldSessionMessage {
  messageId: string
  text: string
  reason: 'loop' | 'rate'
}

/** Un fichier touché par l'agent pendant un tour. */
export interface EditedFile {
  path: string
  action: 'created' | 'modified' | 'deleted'
  /**
   * Appels ayant touché ce fichier pendant le tour, dans l'ordre.
   *
   * Le fichier n'apparaît qu'une fois, mais un agent le reprend souvent en plusieurs
   * passes : garder chaque appel permet de montrer chaque modification, alors que ne
   * retenir que la dernière effacerait les précédentes.
   */
  toolCallIds: string[]
}

/**
 * Modifications d'un tour, dans l'ordre où les tours ont eu lieu.
 *
 * Regroupées par message utilisateur plutôt que par `turn.started` : c'est la demande
 * qui donne son sens à une série de modifications, et l'ordre des deux événements
 * diffère selon le CLI.
 */
export interface EditTurn {
  /** Identifiant du message utilisateur qui a ouvert le tour. */
  id: string
  /** Position du tour dans le journal, pour ranger les tours d'une page à l'autre. */
  seq?: number
  ts: number
  /** Début du message, pour reconnaître le tour dans la liste. */
  label: string
  files: EditedFile[]
}

/**
 * Point de reprise d'un tour : ce que le tour a changé dans le dépôt, et de quoi y
 * revenir.
 *
 * Rattaché au message utilisateur qui a ouvert le tour, comme `EditTurn` : c'est là
 * que le fil le montre. `openerId` reste null le temps que ce message arrive, l'ordre
 * du journal étant « capture d'avant, puis message ».
 */
export interface TurnCheckpoint {
  key: string
  /** Position de la capture d'avant dans le journal : juste avant le message du tour. */
  seq: number
  openerId: string | null
  /** Texte du message qui a ouvert le tour : nomme le tour, et sert de brouillon au fork. */
  openerText: string
  status: 'pending' | 'ready' | 'failed'
  files: CheckpointFile[]
  truncated: boolean
  excluded: number
  reason: string | null
  /** Vrai une fois le workspace ramené à l'état d'avant ce tour. */
  restored: boolean
}

/** Dernier état de quota connu, tel qu'annoncé par le CLI. */
export interface RateLimitState {
  type: string
  status: 'allowed' | 'allowed_warning' | 'rejected'
  utilization: number | null
  resetsAt: number | null
}

/** Occupation de la fenêtre de contexte, telle que le CLI la rapporte. */
export interface ContextState {
  usedTokens: number
  maxTokens: number
  ratio: number
  /** Ce qui occupe la fenêtre, quand le CLI le dit. Voir `ContextBreakdown`. */
  breakdown: ContextBreakdown | null
}

export interface ChatState {
  planId: string | null
  diffId: string | null
  items: ChatItem[]
  queued: QueuedMessage[]
  heldSessionMessages: HeldSessionMessage[]
  lastSeq: number
  /** Coût API équivalent. Sur un compte par abonnement, il n'est pas facturé. */
  costUsd: number
  inputTokens: number
  outputTokens: number
  cacheCreationTokens: number
  cacheReadTokens: number
  model: string | null
  rateLimit: RateLimitState | null
  context: ContextState | null
  /** Les tours terminés, pour afficher un indicateur d'activité fiable. */
  turnRunning: boolean
  /**
   * Taille de la réflexion en cours, révélée ou non.
   *
   * Non nulle veut dire « l'agent réfléchit en ce moment » : tout autre signe de
   * progrès la remet à null, de sorte que l'indicateur n'annonce jamais une réflexion
   * pendant que du texte s'écrit ou qu'un outil tourne.
   */
  thinkingTokens: number | null
  /** Historique des modifications, tour par tour, dérivé de `file.edited`. */
  editTurns: EditTurn[]
  /** Points de reprise, un par tour capturé, dans l'ordre des tours. */
  checkpoints: TurnCheckpoint[]
  /**
   * Une compaction est en cours.
   *
   * Distinct de `turnRunning` : pendant une compaction l'agent ne répond pas, il
   * réécrit sa mémoire, et l'annoncer comme une réflexion fait attendre une réponse
   * qui ne viendra pas.
   */
  compacting: boolean
  /**
   * Les travaux que le CLI poursuit hors du tour : workflows, commandes lancées en
   * fond, sous-agents basculés en arrière-plan.
   *
   * Remplacée à chaque `background.updated` et jamais complétée : c'est un niveau, pas
   * une suite de débuts et de fins. Non vide alors que `turnRunning` est faux décrit
   * l'état que le fil ne savait pas montrer, celui où l'agent a rendu la main mais où
   * des fichiers changent encore.
   */
  background: BackgroundTask[]
  /**
   * Les boucles armées, telles que le dernier relevé de fin de tour les décrit.
   *
   * Remplacée et jamais complétée, comme `background` : le CLI ne raconte ni la
   * création ni la fin d'une boucle, il ne répond qu'à l'inventaire.
   */
  loops: Loop[]
  /**
   * Les serveurs MCP de la session, tels que le CLI les rapporte.
   *
   * Remplacée et jamais complétée, comme `background` et `loops` : le CLI publie
   * l'inventaire entier à chaque changement. Contient aussi les serveurs venus de sa
   * propre configuration, marqués `external`, que l'utilisateur subit sans les avoir
   * déclarés dans Solera et doit pouvoir voir échouer.
   */
  mcp: McpServerStatus[]
  /**
   * Les commandes en `/` reconnues par la session, déjà réduites par le serveur à ce
   * qui est proposable ici.
   *
   * Remplacée et jamais complétée, comme `mcp` : le CLI republie la liste entière.
   * Vide tant qu'aucune session n'a démarré, et pour un CLI qui ne les publie pas.
   */
  commands: SlashCommandDto[]
  /**
   * Les compétences que le CLI met à disposition, référencées en `$`.
   *
   * Remplacée et jamais complétée, comme `commands`. Publiée par Codex seul : Claude
   * expose les siennes parmi ses commandes.
   */
  skills: AgentSkillDto[]
  /**
   * Le message suivant que le CLI prédit, après le dernier tour.
   *
   * Remplacée et jamais complétée : une suggestion ne vaut que pour le tour qui vient.
   * Effacée dès qu'un tour repart, quel que soit le message qui l'ouvre, y compris un
   * autre que celui suggéré. Null aussi pour un CLI qui n'en propose pas.
   */
  suggestion: string | null
  /**
   * Les réveils observés, par consigne réinjectée : combien, et le dernier quand.
   *
   * Tenue à part de `loops` parce qu'elle doit survivre au remplacement de la liste.
   * Indexée sur la consigne faute de mieux : le CLI réinjecte le texte seul, sans dire
   * de quelle tâche il vient. Deux boucles partageant leurs 200 premiers caractères
   * mêleraient donc leurs comptes, ce qui reste préférable à ne rien compter.
   */
  loopFires: Map<string, { count: number; lastAt: number }>
  /**
   * Ce que le CLI dit de chaque travail enregistré, de son lancement à son arrêt.
   *
   * Tenue à part de `background` : la liste de niveau dit qui vit, cette table dit
   * quoi. Elle garde aussi les travaux déjà finis, dont on affiche encore le compte
   * rendu.
   */
  tasks: Map<string, TaskState>
}

/** L'avancement d'un travail, tel que les événements `task.*` le décrivent. */
export interface TaskState {
  id: string
  /** L'appel d'outil qui l'a lancé, nul quand le harnais l'a lancé de lui-même. */
  toolCallId: string | null
  kind: string
  description: string
  /** Ce qu'il fait à l'instant, nul tant qu'il n'a pas rendu compte une première fois. */
  activity: string | null
  lastTool: string | null
  toolUses: number
  totalTokens: number
  durationMs: number
  /**
   * Vrai dès que le travail a continué alors que le fil ne le suivait plus : son appel
   * d'outil était déjà rendu, ou il n'en avait aucun.
   *
   * C'est ce qui sépare un workflow d'un sous-agent ordinaire, les deux étant annoncés
   * dans la même liste. Une fois posé, l'indicateur ne retombe pas : un travail rendu
   * à lui-même le reste, et son compte rendu de fin doit arriver dans le fil même si
   * la dernière liste de niveau l'a déjà retiré.
   */
  unattended: boolean
  /** Vrai une fois son compte rendu reçu. Le travail peut alors être cru sur parole. */
  done: boolean
  /**
   * Comment il s'est terminé, nul tant qu'il tourne.
   *
   * Tenu à part de `done` parce qu'un travail détaché ne finit pas toujours de lui-même :
   * arrêté avec sa session, il est fini sans avoir abouti, et la ligne du sous-agent doit
   * le dire plutôt que d'afficher la fin normale de l'appel qui l'a lancé.
   */
  outcome: 'completed' | 'failed' | 'stopped' | null
}

export function emptyChatState(): ChatState {
  return {
    planId: null,
    diffId: null,
    items: [],
    queued: [],
    heldSessionMessages: [],
    lastSeq: 0,
    costUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    model: null,
    rateLimit: null,
    context: null,
    editTurns: [],
    checkpoints: [],
    turnRunning: false,
    thinkingTokens: null,
    compacting: false,
    background: [],
    loops: [],
    mcp: [],
    commands: [],
    skills: [],
    suggestion: null,
    loopFires: new Map(),
    tasks: new Map(),
  }
}

/**
 * Clé d'appariement entre une consigne réinjectée et la boucle qui la porte.
 *
 * Tronquée bien en deçà des 1000 caractères auxquels le CLI coupe les consignes qu'il
 * inventorie : comparer les chaînes entières ferait manquer l'appariement des longues,
 * seules celles-là étant coupées d'un côté et pas de l'autre.
 */
export function loopKey(prompt: string): string {
  return prompt.slice(0, 200)
}

/**
 * Ce qu'un tour a fait d'un fichier, quand il y touche plusieurs fois.
 *
 * Créé puis réécrit reste une création ; supprimé en dernier l'emporte sur tout, le
 * fichier n'étant plus là à la fin du tour.
 */
function mergeAction(current: EditedFile['action'], next: EditedFile['action']): EditedFile['action'] {
  if (next === 'deleted') return 'deleted'
  return current
}

/** Au-delà, l'intitulé d'un tour déborde de la colonne du panneau. */
const TURN_LABEL_MAX = 60

/**
 * Le message utilisateur qui a ouvert le tour en cours.
 *
 * Un tour peut n'en avoir aucun (une compaction, une reprise) : le repère devient
 * alors la position dans le journal, qui reste unique.
 */
function lastUserMessage(state: ChatState): { id: string; label: string } {
  for (let i = state.items.length - 1; i >= 0; i -= 1) {
    const item = state.items[i]
    if (item?.kind !== 'message' || item.role !== 'user') continue

    const text = item.blocks
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()

    return {
      id: item.id,
      label: text.length > TURN_LABEL_MAX ? `${text.slice(0, TURN_LABEL_MAX).trimEnd()}...` : text,
    }
  }

  // Libellé vide : le panneau le remplace par « tour sans message », dans sa langue.
  return { id: `seq-${state.lastSeq}`, label: '' }
}

/**
 * Blocs qui ont leur place dans la bulle.
 *
 * Les `tool_use` sont rendus comme éléments propres. Les blocs de texte et de
 * réflexion sans contenu sont écartés : Fable et Opus raisonnent côté serveur et
 * renvoient un bloc `thinking` vide, réduit à sa signature chiffrée, dont le seul
 * effet à l'écran serait un volet « Réflexion » qui ne s'ouvre sur rien.
 */
export function renderableBlocks(blocks: ContentBlock[]): ContentBlock[] {
  return blocks.filter((block) => {
    if (block.type === 'tool_use' || block.type === 'tool_result') return false
    if (block.type === 'text' || block.type === 'thinking') return block.text.trim() !== ''
    return true
  })
}

/**
 * Vrai si l'élément produit quelque chose à l'écran.
 *
 * Un message d'agent qui ne porte que des `tool_use` n'affiche rien : ses blocs sont
 * rendus à part, comme appels d'outils. Il reste pourtant dans le fil, et le compter
 * comme visible laissait une ligne vide dans la gouttière, en plus de couper une suite
 * d'outils en deux groupes sans raison apparente.
 */
export function hasVisibleContent(item: ChatItem): boolean {
  if (item.kind !== 'message') return true
  if (item.streamingText.trim() || item.streamingThinking.trim()) return true
  return renderableBlocks(item.blocks).length > 0
}

/**
 * Ajoute un élément en renouvelant le tableau.
 *
 * Le tableau doit changer d'identité à chaque modification, sinon tout `useMemo` ou
 * `useEffect` qui en dépend ne se déclenche jamais : c'est exactement ce qui rendait
 * la réglette des tours définitivement vide.
 */
function appendItem(state: ChatState, item: ChatItem): void {
  writableItems(state).push(item)
}

/**
 * Tableau du lot en cours, que `applyEvents` a déjà recopié : personne d'autre ne le
 * tient tant que le lot n'est pas rendu, on peut donc l'écrire en place. Hors lot,
 * null, et chaque écriture recopie comme avant.
 */
let batchItems: ChatItem[] | null = null
let batching = false

/**
 * Le tableau des éléments, prêt à être écrit : une copie neuve, sauf dans un lot où
 * elle a déjà été faite. Recopier le fil entier à chaque delta coûtait O(n) par token ;
 * un lot ne le recopie qu'une fois, et le tableau rendu change d'identité pareil.
 */
function writableItems(state: ChatState): ChatItem[] {
  if (batching && state.items === batchItems) return state.items
  state.items = [...state.items]
  if (batching) batchItems = state.items
  return state.items
}

/**
 * Remplace un élément par une copie modifiée, au lieu de le muter.
 *
 * C'est ce qui rend la mémoïsation des lignes possible : muter en place laisse la
 * référence inchangée, donc `React.memo` conclurait que rien n'a bougé et le message
 * en cours de frappe ne se redessinerait jamais. Les voisins, eux, gardent leur
 * identité et ne sont pas redessinés.
 */
function replaceItem<T extends ChatItem>(state: ChatState, index: number, next: T): void {
  const items = writableItems(state)
  items[index] = { ...next, position: items[index]?.position }
}

function findLastIndex(items: ChatItem[], predicate: (item: ChatItem) => boolean): number {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]
    if (item && predicate(item)) return i
  }
  return -1
}

/** Index du message, en le créant s'il n'existe pas encore. */
function messageIndex(
  state: ChatState,
  id: string,
  role: 'user' | 'assistant',
  ts: number,
  seq: number,
  parentToolCallId: string | null,
): number {
  const existing = findLastIndex(state.items, (item) => item.kind === 'message' && item.id === id)
  if (existing !== -1) return existing

  appendItem(state, {
    kind: 'message',
    id,
    role,
    // Date et position du premier fragment reçu : un message livré en plusieurs
    // morceaux garde l'heure à laquelle il a commencé, pas celle de son dernier bloc.
    ts,
    seq,
    blocks: [],
    streamingText: '',
    streamingThinking: '',
    parentToolCallId,
  })
  return state.items.length - 1
}

function updateMessage(
  state: ChatState,
  id: string,
  role: 'user' | 'assistant',
  ts: number,
  seq: number,
  parentToolCallId: string | null,
  update: (message: MessageItem) => MessageItem,
): void {
  const index = messageIndex(state, id, role, ts, seq, parentToolCallId)
  const current = state.items[index] as MessageItem
  // Un même message peut arriver en morceaux de provenances mêlées : des deltas
  // journalisés avant l'ajout du champ (parent absent), puis un `message.completed`
  // qui le porte. Le premier événement qui nomme un parent fait foi ; on n'oublie
  // jamais un parent connu, une resynchronisation de transcript émettant null.
  const parent = current.parentToolCallId ?? parentToolCallId
  replaceItem(state, index, { ...update(current), parentToolCallId: parent })
}

/**
 * Clôt les appels restés ouverts à la fin d'un tour ou d'une session.
 *
 * Un CLI interrompu n'envoie pas le résultat des appels en vol : sans ce filet ils
 * restent « en cours » pour toujours, y compris après rechargement, et un `Task`
 * abandonné annonce alors un sous-agent qui travaille encore, chronomètre à l'appui.
 *
 * Un `tool.completed` en retard reprend la main : il réécrit le statut sans condition.
 */
/**
 * Remplace un travail dans la table. La table entière est recopiée, pour la même
 * raison que les éléments du fil : muter en place laisserait la référence inchangée,
 * et les vues mémoïsées sur elle ne se redessineraient pas.
 */
function putTask(state: ChatState, task: TaskState): void {
  const tasks = new Map(state.tasks)
  tasks.set(task.id, task)
  state.tasks = tasks
}

/** L'état d'un appel d'outil du fil, ou null s'il n'y en a pas trace. */
function toolStatus(state: ChatState, toolCallId: string): ToolItem['status'] | null {
  const index = findLastIndex(state.items, (item) => item.kind === 'tool' && item.id === toolCallId)
  const item = index === -1 ? null : state.items[index]
  return item && item.kind === 'tool' ? item.status : null
}

function closeRunningTools(state: ChatState): void {
  state.items.forEach((item, index) => {
    if (item.kind === 'tool' && item.status === 'running') {
      replaceItem(state, index, { ...item, status: 'interrupted' as const })
    }
  })
}

/**
 * Le pendant de `closeRunningTools` pour les travaux, à la fin d'une session.
 *
 * Un sous-agent passé en arrière-plan a son appel d'outil déjà rendu : `closeRunningTools`
 * ne le voit donc pas, et c'est son travail, resté sans compte rendu, qui le maintenait
 * affiché comme actif. Sans cette clôture il l'était pour toujours, y compris au
 * rechargement, puisque plus rien n'allait être écrit à son sujet.
 */
function closePendingTasks(state: ChatState): void {
  const tasks = new Map(state.tasks)
  for (const [id, task] of tasks) {
    if (!task.done) tasks.set(id, { ...task, activity: null, done: true, outcome: 'stopped' })
  }
  state.tasks = tasks
}

/**
 * Ce qui prouve qu'une réflexion est finie.
 *
 * Liste explicite plutôt que « tout sauf `thinking.progress` » : un relevé d'usage ou
 * un rapport de sous-agent arrive au milieu d'une réflexion sans rien y mettre fin, et
 * éteindrait le compteur le temps d'un battement.
 *
 * `thinking.delta` en est absent, et c'est tout l'enjeu : les deux alternent frame par
 * frame quand la pensée est révélée. L'y mettre effaçait chaque valeur avant qu'elle
 * soit rendue, et le compteur ne s'affichait jamais.
 */
const THINKING_ENDED_BY = new Set<SoleraEvent['type']>([
  'message.started',
  'message.delta',
  'message.completed',
  'tool.started',
  'tool.completed',
  'turn.started',
  'turn.completed',
  'session.ended',
  'context.compaction_started',
])

/**
 * Applique un événement. L'état est muté puis renvoyé dans un nouvel objet : les
 * conversations longues rendent une copie profonde par événement trop coûteuse sur
 * un téléphone, et seule la référence racine sert à déclencher le rendu React.
 *
 * `ts` vient du journal : c'est la date d'écriture côté serveur, la seule qui ait un
 * sens partagé. Une date posée par le client varierait d'un appareil à l'autre pour un
 * même message.
 */
export function applyEvent(
  state: ChatState,
  seq: number,
  ts: number,
  event: SoleraEvent,
): ChatState {
  // Un tour se reconnaît à ce qu'il produit, pas seulement à son marqueur d'ouverture.
  //
  // `turn.started` n'est émis que quand Solera envoie un message, alors que
  // `turn.completed` l'est à chaque `result` du CLI : un redémarrage de session laisse
  // donc des complétions orphelines, et le fil se croyait au repos pendant que l'agent
  // travaillait, sans bouton Stop ni indicateur d'activité. Du texte qui arrive ou un
  // outil qui démarre prouvent le contraire, et `turn.completed` refermera de toute
  // façon.
  if (event.type === 'message.delta' || event.type === 'tool.started') {
    state.turnRunning = true
  }

  // La réflexion muette n'a pas de fin annoncée : c'est ce qui la suit qui la referme.
  // Sans cette remise à zéro, le compteur resterait affiché pendant la rédaction ou
  // l'exécution d'un outil, et annoncerait une réflexion déjà terminée.
  const previousLength = state.items.length
  if (THINKING_ENDED_BY.has(event.type)) state.thinkingTokens = null

  switch (event.type) {
    case 'session.started': {
      // Le CLI ré-émet son init quand le modèle change en cours de session : c'est
      // le seul signal fiable pour marquer la bascule dans le fil.
      if (state.model && state.model !== event.model && state.items.length > 0) {
        appendItem(state, {
          kind: 'notice',
          id: `model-${seq}`,
          text: '',
          translation: { key: 'activity.modelChanged', model: event.model },
        })
      }
      state.model = event.model
      break
    }

    case 'turn.started': {
      state.turnRunning = true
      state.planId = null
      state.diffId = null
      // Le tour qui s'ouvre est la réponse à la suggestion, ou à autre chose : dans
      // les deux cas elle ne vaut plus rien.
      state.suggestion = null
      break
    }

    case 'turn.completed': {
      state.turnRunning = false
      state.planId = null
      state.diffId = null
      closeRunningTools(state)
      // Filet : une compaction qui se termine sans frontière ni erreur laisserait
      // sinon l'indicateur allumé jusqu'au rechargement.
      state.compacting = false
      state.costUsd += event.costUsd
      state.inputTokens += event.inputTokens
      state.outputTokens += event.outputTokens
      state.cacheCreationTokens += event.cacheCreationTokens
      state.cacheReadTokens += event.cacheReadTokens
      break
    }

    case 'session.ended': {
      state.turnRunning = false
      state.compacting = false
      // Le travail de fond appartient au process du CLI : il s'arrête avec lui, sans
      // que rien ne vienne l'annoncer. Les boucles aussi, une tâche planifiée ne tirant
      // que pendant que le CLI tourne. Les réveils déjà comptés restent, eux : ce sont
      // des faits du journal, pas un état de process.
      state.background = []
      state.loops = []
      closeRunningTools(state)
      closePendingTasks(state)
      break
    }

    case 'message.delta': {
      updateMessage(state, event.messageId, 'assistant', ts, seq, event.parentToolCallId, (message) => ({
        ...message,
        streamingText: message.streamingText + event.text,
      }))
      break
    }

    case 'thinking.progress': {
      // Un tour reprise de session n'a pas de `turn.started` : réfléchir suffit à
      // prouver qu'il tourne, comme le fait déjà un delta de texte plus haut.
      state.turnRunning = true
      state.thinkingTokens = event.estimatedTokens
      break
    }

    case 'thinking.delta': {
      updateMessage(state, event.messageId, 'assistant', ts, seq, event.parentToolCallId, (message) => ({
        ...message,
        streamingThinking: message.streamingThinking + event.text,
      }))
      break
    }

    case 'message.completed': {
      // Le message qui suit une capture d'avant est celui qui ouvre le tour capturé.
      if (event.role === 'user' && !event.parentToolCallId) {
        const index = state.checkpoints.findIndex((checkpoint) => checkpoint.openerId === null)
        if (index !== -1) {
          const text = event.blocks
            .filter((block) => block.type === 'text')
            .map((block) => block.text)
            .join('\n\n')
          state.checkpoints = state.checkpoints.map((checkpoint, i) =>
            i === index ? { ...checkpoint, openerId: event.messageId, openerText: text } : checkpoint,
          )
        }
      }
      updateMessage(state, event.messageId, event.role, ts, seq, event.parentToolCallId, (message) => ({
        ...message,
        // Un message arrive en plusieurs morceaux sous le même identifiant : les
        // blocs s'ajoutent, ils ne remplacent pas. Le contenu reçu en flux est
        // maintenant porté par ces blocs, donc les tampons sont vidés.
        blocks: [...message.blocks, ...event.blocks],
        streamingText: '',
        streamingThinking: '',
      }))
      break
    }

    case 'file.edited': {
      const opener = lastUserMessage(state)
      const current = state.editTurns.at(-1)
      const turn =
        current && current.id === opener.id
          ? current
          : { id: opener.id, seq, ts, label: opener.label, files: [] }

      const existing = turn.files.find((file) => file.path === event.path)
      const files = existing
        ? turn.files.map((file) =>
            file.path === event.path
              ? {
                  ...file,
                  action: mergeAction(file.action, event.action),
                  toolCallIds: [...file.toolCallIds, event.toolCallId],
                }
              : file,
          )
        : [...turn.files, { path: event.path, action: event.action, toolCallIds: [event.toolCallId] }]

      // Remplacé plutôt que muté : le fil se re-rend par comparaison de références.
      state.editTurns =
        turn === current
          ? [...state.editTurns.slice(0, -1), { ...turn, files }]
          : [...state.editTurns, { ...turn, files }]
      break
    }

    case 'tool.started': {
      appendItem(state, {
        kind: 'tool',
        id: event.toolCallId,
        ts,
        name: event.name,
        presentation: event.presentation,
        input: event.input,
        inputRef: event.inputRef,
        output: null,
        outputBytes: null,
        status: 'running',
        durationMs: null,
        parentToolCallId: event.parentToolCallId,
      })
      break
    }

    case 'tool.input_updated': {
      const index = findLastIndex(state.items, (item) => item.kind === 'tool' && item.id === event.toolCallId)
      if (index !== -1) {
        // Une mise à jour sans nom ni présentation (Claude, OpenCode) garde ceux du départ.
        const previous = state.items[index] as ToolItem
        replaceItem(state, index, {
          ...previous,
          name: event.name ?? previous.name,
          presentation: event.presentation ?? previous.presentation,
          input: event.input,
          inputRef: event.inputRef,
        })
      }
      break
    }

    case 'tool.output_delta': {
      const index = findLastIndex(state.items, (item) => item.kind === 'tool' && item.id === event.toolCallId)
      if (index !== -1) {
        const tool = state.items[index] as ToolItem
        if (tool.status !== 'running') break
        const output = (typeof tool.output === 'string' ? tool.output : '') + event.chunk
        // La sortie définitive reste dans le journal ; le tampon live reste borné.
        replaceItem(state, index, { ...tool, output: output.length > 100_000 ? `…\n${output.slice(-100_000)}` : output })
      }
      break
    }

    case 'tool.completed': {
      const index = findLastIndex(
        state.items,
        (item) => item.kind === 'tool' && item.id === event.toolCallId,
      )
      if (index !== -1) {
        replaceItem(state, index, {
          ...(state.items[index] as ToolItem),
          output: event.output,
          outputBytes: event.outputBytes ?? null,
          outputRef: event.outputRef,
          status: event.isError ? 'failed' : 'done',
          durationMs: event.durationMs,
        })
      }
      // L'appel est rendu alors que le travail qu'il a lancé vit encore : personne ne
      // le suit plus. La liste de niveau pose la même marque de son côté, parce que
      // rien ne garantit lequel des deux événements arrive en premier.
      for (const task of state.tasks.values()) {
        if (task.toolCallId !== event.toolCallId || task.unattended) continue
        if (state.background.some((live) => live.id === task.id)) {
          putTask(state, { ...task, unattended: true })
        }
      }
      break
    }

    case 'permission.requested': {
      appendItem(state, {
        kind: 'permission',
        id: event.requestId,
        toolName: event.toolName,
        input: event.input,
        suggestions: event.suggestions,
        status: 'pending',
        title: event.title ?? null,
        description: event.description ?? null,
      })
      break
    }

    case 'permission.resolved': {
      const index = findLastIndex(
        state.items,
        (item) => item.kind === 'permission' && item.id === event.requestId,
      )
      if (index !== -1) {
        replaceItem(state, index, {
          ...(state.items[index] as PermissionItem),
          status: event.decision === 'allowed' ? 'allowed' : event.decision,
        })
      }
      break
    }

    case 'filing.requested': {
      appendItem(state, {
        kind: 'filing',
        id: event.requestId,
        conversationId: event.conversationId,
        conversationTitle: event.conversationTitle,
        projectName: event.projectName,
        worktree: event.worktree,
        card: event.card,
        resumable: event.resumable,
        status: 'pending',
        reason: null,
        automatic: event.automatic === true,
      })
      break
    }

    case 'filing.resolved': {
      const index = findLastIndex(
        state.items,
        (item) => item.kind === 'filing' && item.id === event.requestId,
      )
      if (index !== -1) {
        replaceItem(state, index, {
          ...(state.items[index] as FilingItem),
          status: event.decision,
          reason: event.reason ?? null,
          automatic: (state.items[index] as FilingItem).automatic || event.automatic === true,
        })
      }
      break
    }

    case 'card_filing.requested': {
      appendItem(state, {
        kind: 'cardFiling',
        id: event.requestId,
        cards: event.cards,
        status: 'pending',
        reason: null,
        moved: [],
        applied: null,
        closed: [],
        automatic: false,
      })
      break
    }

    case 'card_filing.resolved': {
      const index = findLastIndex(
        state.items,
        (item) => item.kind === 'cardFiling' && item.id === event.requestId,
      )
      if (index !== -1) {
        replaceItem(state, index, {
          ...(state.items[index] as CardFilingItem),
          status: event.decision,
          reason: event.reason ?? null,
          moved: event.moved,
          applied: event.applied ?? null,
          closed: event.closed ?? [],
          automatic: event.automatic === true,
        })
      }
      break
    }

    case 'card_draft.proposed': {
      appendItem(state, {
        kind: 'cardDraft',
        id: event.requestId,
        draft: event.draft,
        status: 'pending',
        reason: null,
        parent: null,
        created: [],
        automatic: false,
      })
      break
    }

    case 'card_draft.resolved': {
      const index = findLastIndex(state.items, (item) => item.kind === 'cardDraft' && item.id === event.requestId)
      if (index !== -1) {
        replaceItem(state, index, {
          ...(state.items[index] as CardDraftItem),
          ...(event.draft ? { draft: event.draft } : {}),
          status: event.decision,
          reason: event.reason ?? null,
          parent: event.parent,
          created: event.created,
          automatic: event.automatic === true,
        })
      }
      break
    }

    case 'decision.requested': {
      appendItem(state, {
        kind: 'decision',
        id: event.requestId,
        question: event.question,
        options: event.options,
        defaultOption: event.defaultOption,
        expiresAt: event.expiresAt,
        status: 'pending',
        option: null,
        text: null,
        automatic: false,
      })
      break
    }

    case 'decision.resolved': {
      const index = findLastIndex(
        state.items,
        (item) => item.kind === 'decision' && item.id === event.requestId,
      )
      if (index !== -1) {
        replaceItem(state, index, {
          ...(state.items[index] as DecisionItem),
          status: event.by,
          option: event.option,
          text: event.text,
          automatic: event.automatic === true,
        })
      }
      break
    }

    case 'question.requested': {
      appendItem(state, {
        kind: 'question',
        id: event.requestId,
        questions: event.questions,
        blocking: event.blocking !== false,
        status: 'pending',
        answers: {},
      })
      break
    }

    case 'question.resolved': {
      const index = findLastIndex(
        state.items,
        (item) => item.kind === 'question' && item.id === event.requestId,
      )
      if (index !== -1) {
        replaceItem(state, index, {
          ...(state.items[index] as QuestionItem),
          status: event.status,
          answers: event.answers,
        })
      }
      break
    }

    case 'context.compaction_started': {
      state.compacting = true
      break
    }

    case 'checkpoint.started': {
      state.checkpoints = [
        ...state.checkpoints,
        {
          key: event.key,
          seq,
          openerId: null,
          openerText: '',
          status: 'pending',
          files: [],
          truncated: false,
          excluded: 0,
          reason: null,
          restored: false,
        },
      ]
      break
    }

    case 'checkpoint.completed': {
      state.checkpoints = state.checkpoints.map((checkpoint) =>
        checkpoint.key === event.key
          ? {
              ...checkpoint,
              status: event.status,
              files: event.files,
              truncated: event.truncated,
              excluded: event.excluded,
              reason: event.reason,
            }
          : checkpoint,
      )
      break
    }

    case 'checkpoint.restored': {
      state.checkpoints = state.checkpoints.map((checkpoint) =>
        checkpoint.key === event.key ? { ...checkpoint, restored: true } : checkpoint,
      )
      // Repère dans le fil : l'agent, lui, ne sait pas que ses fichiers sont repartis.
      appendItem(state, {
        kind: 'notice',
        id: `restore-${seq}`,
        text: '',
        translation: { key: 'checkpoint.restored.notice', written: event.written, deleted: event.deleted },
      })
      break
    }

    case 'context.compacted': {
      state.compacting = false
      // Repère discret : le fil ne perd rien à l'écran, mais tout ce qui précède n'est
      // plus dans la mémoire de l'agent sous sa forme d'origine.
      appendItem(state, {
        kind: 'notice',
        id: `compact-${seq}`,
        text: '',
        translation: { key: 'compaction', pre: event.preTokens, post: event.postTokens },
      })
      // La jauge doit repartir de ce que le CLI annoncera au prochain tour : garder
      // l'ancienne valeur afficherait un contexte plein juste après l'avoir vidé.
      state.context = null
      break
    }

    case 'message.queued': {
      state.queued = [
        ...state.queued,
        { queueId: event.queueId, text: event.text, attachmentCount: event.attachmentCount },
      ]
      break
    }

    case 'message.dequeued': {
      state.queued = state.queued.filter((entry) => entry.queueId !== event.queueId)
      break
    }

    case 'session_message.held': {
      state.heldSessionMessages = [
        ...state.heldSessionMessages,
        { messageId: event.messageId, text: event.text, reason: event.reason },
      ]
      break
    }

    case 'session_message.released': {
      state.heldSessionMessages = state.heldSessionMessages.filter(
        (entry) => entry.messageId !== event.messageId,
      )
      break
    }

    case 'elicitation.requested': {
      appendItem(state, {
        kind: 'elicitation',
        id: event.requestId,
        serverName: event.serverName,
        mode: event.mode,
        message: event.message,
        url: event.url,
        fields: event.fields,
        title: event.title,
        status: 'pending',
        content: {},
      })
      break
    }

    case 'elicitation.resolved': {
      const index = findLastIndex(
        state.items,
        (item) => item.kind === 'elicitation' && item.id === event.requestId,
      )
      if (index !== -1) {
        replaceItem(state, index, {
          ...(state.items[index] as ElicitationItem),
          status: event.status,
          content: event.content,
        })
      }
      break
    }

    case 'plan.review_requested': {
      appendItem(state, {
        kind: 'plan',
        id: event.requestId,
        plan: event.plan,
        status: 'pending',
        followUpOptions: event.followUpOptions,
        followUpMode: null,
      })
      break
    }

    case 'plan.review_resolved': {
      const index = findLastIndex(
        state.items,
        (item) => item.kind === 'plan' && item.id === event.requestId,
      )
      if (index !== -1) {
        replaceItem(state, index, {
          ...(state.items[index] as PlanItem),
          status: event.decision,
          followUpMode: event.followUpMode,
        })
      }
      break
    }

    case 'agent.notice': {
      const id = event.id ?? `notice-${seq}`
      const index = findLastIndex(state.items, (item) => item.kind === 'notice' && item.id === id)
      // Le démarrage d'un dev container (#140), ou du conteneur d'une session confinée
      // (#145) : la phrase est traduite, la ligne du journal de `devcontainer up` reste
      // telle que le CLI l'a écrite.
      const translation: NoticeItem['translation'] =
        event.code === 'devcontainer_starting'
          ? { key: 'devcontainer.starting', line: event.message }
          : event.code === 'devcontainer_confined_starting'
            ? { key: 'devcontainer.confined.starting', line: event.message }
          : event.code === 'devcontainer_ready'
            ? { key: 'devcontainer.ready' }
          : event.code === 'devcontainer_confined_ready'
            ? { key: 'devcontainer.confined.ready' }
            : undefined
      const item: NoticeItem = {
        kind: 'notice', id, text: translation ? '' : event.message,
        level: event.level, details: event.details,
        ...(translation ? { translation } : {}),
      }
      if (index === -1) appendItem(state, item)
      else replaceItem(state, index, item)
      break
    }

    case 'environment.step': {
      const index = findLastIndex(state.items, (item) => item.kind === 'startup' && item.id === event.startupId)
      const previous = index === -1 ? null : (state.items[index] as StartupItem)
      const steps = [...(previous?.steps ?? [])]
      const at = steps.findIndex((step) => step.scope === event.scope && step.step === event.step)
      const known = at === -1 ? null : steps[at]!
      const step: StartupStepItem = {
        scope: event.scope,
        step: event.step,
        status: event.status,
        // Le temps qu'elle a déjà pris le dit mieux que la date du premier événement : une
        // étape reprise, ou révélée tard, n'a pas commencé à cette date-là.
        startedAt: event.durationMs !== undefined ? ts - event.durationMs : (known?.startedAt ?? ts),
        ...((event.detail ?? known?.detail) !== undefined ? { detail: event.detail ?? known?.detail } : {}),
        // En cours, la durée n'est que le temps passé au moment de l'événement : le rendu
        // la compte lui-même depuis `startedAt`.
        ...(event.status !== 'running' && event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
        ...(event.status === 'running' && (event.line ?? known?.line) !== undefined ? { line: event.line ?? known?.line } : {}),
        ...(event.output !== undefined ? { output: event.output } : {}),
        ...(event.message !== undefined ? { message: event.message } : {}),
      }
      if (at === -1) steps.push(step)
      else steps[at] = step
      // Une étape en échec arrête le démarrage, sauf après le lancement de l'agent (les
      // services du pod, qu'il n'attend pas) : elle seule le dit. Il dure tant qu'une étape dure.
      const launched = steps.some((candidate) => candidate.step === 'agent' && candidate.status === 'done')
      const status: StartupItem['status'] = !launched && steps.some((candidate) => candidate.status === 'failed')
        ? 'failed'
        : steps.some((candidate) => candidate.status === 'running') ? 'running' : 'done'
      const item: StartupItem = { kind: 'startup', id: event.startupId, status, steps }
      if (index === -1) appendItem(state, item)
      else replaceItem(state, index, item)
      break
    }

    case 'suggestion.updated': {
      // Arrive après le `result` du tour : seule la dernière compte, et elle ne vaut
      // que tant qu'aucun tour n'a repris depuis.
      state.suggestion = event.text
      break
    }

    case 'error': {
      state.compacting = false
      // Un réglage qui attend la fin du tour n'est pas une panne : le tour continue et
      // le choix est déjà enregistré. Un bandeau d'alerte le ferait passer pour un échec.
      if (event.code === 'config_restart_deferred') {
        appendItem(state, {
          kind: 'notice',
          id: `config-deferred-${seq}`,
          text: '',
          translation: { key: 'activity.configRestartDeferred' },
        })
        break
      }
      appendItem(state, {
        kind: 'error',
        id: `error-${seq}`,
        code: event.code,
        message: event.message,
        recoverable: event.recoverable,
        ...(event.account ? { account: event.account } : {}),
      })
      // Une panne sans retour possible a emporté la session, et avec elle les travaux
      // de fond qui vivaient dans le process du CLI : même conclusion que `session.ended`,
      // que le serveur journalise juste après. Mais cette fin passe par la même base que
      // l'erreur et peut manquer à l'appel, et sans elle le tour resterait ouvert pour
      // toujours. Refermer ici aussi.
      if (!event.recoverable) {
        state.turnRunning = false
        state.background = []
        state.loops = []
        closeRunningTools(state)
        closePendingTasks(state)
      }
      break
    }

    case 'usage.updated': {
      if (event.rateLimit) state.rateLimit = event.rateLimit
      if (event.context) state.context = event.context
      break
    }

    case 'background.updated': {
      // Remplacement et non fusion : l'événement porte la liste entière, et c'est ce
      // qui rend l'indicateur increvable. Un événement perdu se rattrape au suivant
      // au lieu de laisser un travail allumé pour toujours.
      state.background = event.tasks
      // Un travail encore vivant alors que son appel d'outil est rendu n'est plus
      // suivi par personne. C'est le seul moment où la question se pose : la liste
      // est justement ce qui dit qu'il vit encore.
      for (const task of event.tasks) {
        const known = state.tasks.get(task.id)
        if (!known || known.unattended) continue
        if (known.toolCallId === null || toolStatus(state, known.toolCallId) !== 'running') {
          putTask(state, { ...known, unattended: true })
        }
      }
      break
    }

    case 'loops.updated': {
      state.loops = event.loops
      break
    }

    case 'mcp.updated': {
      state.mcp = event.servers
      break
    }

    case 'commands.updated': {
      state.commands = event.commands
      break
    }

    case 'skills.updated': {
      state.skills = event.skills
      break
    }

    case 'prompt.injected': {
      const key = loopKey(event.text)
      const seen = state.loopFires.get(key)
      // Recopiée comme la table des travaux : une vue mémoïsée sur les compteurs doit
      // voir la référence changer quand une boucle tire.
      const loopFires = new Map(state.loopFires)
      loopFires.set(key, { count: (seen?.count ?? 0) + 1, lastAt: ts })
      state.loopFires = loopFires
      break
    }

    case 'task.started': {
      putTask(state, {
        id: event.taskId,
        toolCallId: event.toolCallId,
        kind: event.kind,
        description: event.description,
        activity: null,
        lastTool: null,
        toolUses: 0,
        totalTokens: 0,
        durationMs: 0,
        unattended: false,
        done: false,
        outcome: null,
      })
      break
    }

    case 'task.progress': {
      const known = state.tasks.get(event.taskId)
      // Un avancement sans lancement connu vient d'un journal tronqué par la
      // rétention : il n'y a rien à quoi le rattacher, et l'inventer donnerait un
      // travail sans nom ni origine.
      if (!known) break
      putTask(state, {
        ...known,
        activity: event.activity,
        lastTool: event.lastTool,
        toolUses: event.toolUses,
        totalTokens: event.totalTokens,
        durationMs: event.durationMs,
      })
      break
    }

    case 'task.completed': {
      const known = state.tasks.get(event.taskId)
      if (known) {
        putTask(state, {
          ...known,
          activity: null,
          durationMs: event.durationMs ?? known.durationMs,
          done: true,
          outcome: event.status,
        })
      }
      // La liste de niveau est remplacée, jamais amendée, et le CLI la republie en
      // effet juste après. Mais s'il meurt entre les deux, sa dernière liste garde le
      // travail allumé pour toujours : une fin annoncée vaut retrait.
      state.background = state.background.filter((live) => live.id !== event.taskId)
      if (known?.unattended && !event.ambient) {
        appendItem(state, {
          kind: 'task',
          id: `task-${event.taskId}`,
          description: known.description,
          status: event.status,
          summary: event.summary,
          durationMs: event.durationMs,
        })
      }
      break
    }

    case 'plan.updated': {
      const id = state.planId ?? `plan-progress-${seq}`
      const index = findLastIndex(state.items, (item) => item.id === id)
      const item: PlanProgressItem = { kind: 'plan_progress', id, items: event.items }
      if (index === -1) appendItem(state, item)
      else replaceItem(state, index, item)
      state.planId = id
      break
    }
    case 'diff.updated': {
      const id = state.diffId ?? `diff-${seq}`
      const index = findLastIndex(state.items, (item) => item.id === id)
      const item: DiffItem = { kind: 'diff', id, files: event.files, patch: event.patch, patchRef: event.patchRef }
      if (index === -1) appendItem(state, item)
      else replaceItem(state, index, item)
      state.diffId = id
      break
    }
    case 'message.started':
      break
  }

  for (let i = previousLength; i < state.items.length; i++) {
    state.items[i] = { ...state.items[i]!, position: seq }
  }
  state.lastSeq = Math.max(state.lastSeq, seq)
  return { ...state }
}

/**
 * Applique un lot d'événements, dans l'ordre, au même résultat qu'autant d'appels à
 * `applyEvent` — mais le tableau des éléments n'est recopié qu'une fois pour tout le
 * lot. `skip` écarte un événement sans l'appliquer (le garde d'idempotence du direct).
 */
export function applyEvents(
  state: ChatState,
  entries: Iterable<{ seq: number; ts: number; event: SoleraEvent }>,
  skip?: (seq: number) => boolean,
): ChatState {
  batching = true
  batchItems = null
  try {
    for (const { seq, ts, event } of entries) {
      if (skip?.(seq)) continue
      state = applyEvent(state, seq, ts, event)
    }
  } finally {
    batching = false
    batchItems = null
  }
  return state
}

/** Forme JSON de l'état, pour le transport et pour la projection SQLite. */
export type SerializedChatState = Omit<ChatState, 'tasks' | 'loopFires'> & {
  tasks: [string, TaskState][]
  loopFires: [string, { count: number; lastAt: number }][]
}

export function serializeChatState(state: ChatState): SerializedChatState {
  return { ...state, tasks: [...state.tasks], loopFires: [...state.loopFires] }
}

export function deserializeChatState(state: SerializedChatState): ChatState {
  return { ...state, tasks: new Map(state.tasks), loopFires: new Map(state.loopFires) }
}

/**
 * Une page du fil projeté : les tours récents d'abord, les plus anciens à la demande.
 * `building` tant que la projection rattrape le journal.
 */
export type ThreadPage =
  | { building: true; cursor: number; target: number; unavailable?: boolean }
  | {
      building: false
      state: SerializedChatState
      cursor: number
      before: number
      hasMore: boolean
      reset: boolean
    }
