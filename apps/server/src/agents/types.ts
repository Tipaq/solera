import type {
  AgentConfig,
  ConversationStatus,
  ElicitationAction,
  ElicitationValue,
  SoleraEvent,
  TaskGrantRule,
} from '@solera/protocol'
import type { EnvironmentProvider } from '../environments/provider.js'
import type { TranscriptHome } from './claude/transcript.js'
import type { ResolvedMcpServers } from './mcp-registry.js'

/**
 * Ce que l'utilisateur a répondu à une demande de permission.
 *
 * `scope` n'a que deux valeurs, et chaque runner s'en sert en testant `once` : voir
 * `permissionScopeSchema` dans `packages/protocol/src/events.ts` pour la raison.
 */
export interface PermissionDecision {
  decision: 'allowed' | 'denied'
  scope: 'once' | 'session'
  decidedBy: string | null
}

/** Réponse de l'utilisateur à une question posée par l'agent. */
export interface QuestionAnswer {
  status: 'answered' | 'cancelled'
  /** Valeurs retenues par identifiant de question. */
  answers: Record<string, string[]>
  decidedBy: string | null
}

/** Réponse de l'utilisateur à une élicitation MCP. */
export interface ElicitationAnswer {
  action: ElicitationAction
  /** Valeurs saisies, vides sur un refus ou une annulation. */
  content: Record<string, ElicitationValue>
  decidedBy: string | null
}

/** Verdict de l'utilisateur sur un plan proposé par l'agent. */
export interface PlanReview {
  decision: 'approved' | 'rejected'
  /**
   * Suite retenue quand le plan est accepté : l'`id` d'une option que l'adaptateur a
   * proposées dans `plan.review_requested`. Opaque ici, validé par l'adaptateur.
   */
  followUpMode: string | null
  decidedBy: string | null
}

/** Ce que le gestionnaire de sessions fournit à un runner pour qu'il s'exprime. */
export interface RunnerContext {
  conversationId: string
  cwd: string
  config: AgentConfig
  /**
   * Exécutable du CLI, déjà résolu en chemin absolu quand il a pu l'être.
   *
   * Ne jamais le re-résoudre ni réécrire en dur le nom du binaire dans un runner : sous
   * systemd le PATH est minimal, et la résolution tient compte du préfixe où Solera
   * installe les CLI qu'il gère, que `spawn` ne connaît pas. Reste le nom configuré
   * quand rien n'a été trouvé, pour que l'échec porte le nom demandé.
   */
  binary: string
  /**
   * L'environnement où tourne la session, figé à sa création : le runner y lance son
   * CLI, et jamais directement. `binary` y a été résolu.
   */
  environment: EnvironmentProvider
  /** Racine de stockage des pièces jointes, à autoriser en lecture pour l'agent. */
  attachmentsRoot: string
  /**
   * Le dossier où l'agent écrit ses prototypes, quand le projet lie un design system :
   * hors du workspace, donc à autoriser en écriture. Null sans DS (carte #63).
   */
  prototypesDir: string | null
  /**
   * Où le CLI de Claude range les transcripts de la session, vu de l'hôte : pas
   * forcément sous le `CLAUDE_CONFIG_DIR` du serveur (#154).
   * Absent : ceux de l'hôte.
   */
  transcripts?: TranscriptHome
  /** Origine héritée par les services lancés depuis cette conversation. */
  processEnv?: Record<string, string>
  /**
   * Résout la configuration d'une conversation en serveurs MCP : les identifiants du
   * registre qu'elle active, moins les désactivés et les disparus, plus le serveur que
   * Solera monte lui-même.
   *
   * Prend la configuration entière et non la seule liste d'identifiants, parce que le
   * serveur de Solera n'en a pas : il dépend de `soleraMcp` et de `strictMcp`, qui
   * changent à chaud comme le reste.
   *
   * Fonction et non tableau figé : Codex doit rejouer la liste à chaque reprise de
   * thread, et Claude peut la remplacer à chaud. Un instantané pris au lancement
   * mentirait dans les deux cas.
   */
  resolveMcpServers(config: AgentConfig): ResolvedMcpServers
  /**
   * Ce qui se passe sur le projet, à injecter au démarrage de la session. Null quand il
   * n'y a rien à dire, ou que l'utilisateur a coupé les apports de Solera.
   *
   * Le seul élément de contexte qui arrive sans que l'agent l'ait demandé : les outils
   * du serveur MCP répondent quand on les interroge, encore faut-il y penser.
   */
  projectOverview(config: AgentConfig): string | null
  /**
   * Ce que Solera dit des sessions qu'un message cite (`session:<id>`), à joindre au
   * texte envoyé au modèle. Null quand il n'en cite aucune.
   */
  sessionReferenceContext?(text: string, config: AgentConfig): string | null
  /**
   * Dossiers dont les `CLAUDE.md` et `AGENTS.md` sont à masquer au CLI, parce que le
   * projet garde ses consignes dans Solera (SOLERA.md) et qu'elles arrivent déjà par
   * `projectOverview`. Vide quand le projet les garde dans son dépôt.
   *
   * Lu au lancement seulement : changer de mode vaut pour les sessions suivantes.
   */
  maskedInstructionRoots(): string[]
  /**
   * Dossier de mémoire du projet, que Claude reçoit en `autoMemoryDirectory` à la place
   * du sien. Créé au retour ; null pour les sondes, qui gardent la mémoire du poste.
   * Codex le reçoit par `projectOverview`.
   *
   * Null aussi quand la famille `agentMemory` est refusée, et le runner Claude doit
   * alors poser `autoMemoryEnabled: false` : omettre le dossier le renverrait au sien,
   * invisible et non partagé, là où la case promet une mémoire éteinte. Prend la
   * configuration pour la même raison que `resolveMcpServers` et `skillRoots` :
   * l'interrupteur change à chaud, sous un runner déjà lancé.
   */
  memoryDir(config: AgentConfig): string | null
  /**
   * Racines de plugin de la bibliothèque de skills à livrer : la globale, puis celle du
   * projet. Vide quand la bibliothèque est coupée pour l'instance ou pour la
   * conversation.
   *
   * Les dossiers existent au retour, même vides : un plugin lancé sans eux ne verrait
   * jamais un skill ajouté ensuite. Fonction pour la même raison que `resolveMcpServers` :
   * l'interrupteur change à chaud.
   */
  skillRoots(config: AgentConfig): string[]
  /**
   * Worktrees où la session travaille hors de son cwd (voir `worktrees/linked.ts`), à
   * ouvrir en écriture. Facultatif : un runner de test n'en a pas.
   */
  workTrees?(): string[]
  /** Identifiant de session natif à reprendre, null pour une nouvelle session. */
  resumeSessionId: string | null
  /**
   * Une session sans personne devant l'écran (D15, #425) : un mode que le CLI n'accorde
   * pas y arrête la session, au lieu de la laisser attendre une réponse. Absent : non.
   */
  autonomous?: boolean
  /**
   * Les accords durables de la tâche dont la session est un tir (#689), relus à chaque
   * demande de permission : une demande qu'ils couvrent est accordée sans être posée.
   * Absent ou vide hors d'un tir.
   */
  taskGrants?(): TaskGrantRule[]
  /** Écrit dans le journal puis diffuse. `raw` conserve le message natif du CLI. */
  emit(event: SoleraEvent, raw?: unknown): void
  setStatus(status: ConversationStatus): void
  /** Mémorise l'identifiant natif dès que le CLI l'annonce, pour pouvoir reprendre. */
  setAgentSessionId(sessionId: string): void
  /**
   * Persiste une configuration que la session vient de changer d'elle-même (mode de
   * permission adopté à l'approbation d'un plan, par exemple). Sans cette écriture,
   * l'UI de réglages et la prochaine reprise repartiraient de l'ancienne valeur.
   */
  updateConfig(config: AgentConfig): void
  /**
   * Enregistre une demande de permission en attente et retourne son identifiant.
   * `requestId` vient d'un hôte de runner, qui l'a choisi lui-même (ADR 0006).
   */
  openPermissionRequest(toolName: string, input: unknown, requestId?: string): string
  closePermissionRequest(requestId: string, decision: PermissionDecision): void
}

/** Une pièce jointe telle que le runner doit la transmettre au CLI. */
export interface OutgoingAttachment {
  id: string
  filename: string
  mimeType: string
  sizeBytes: number
  /** Chemin absolu sur le disque du serveur. */
  path: string
  /** Image d'un format que le modèle accepte en ligne. Sinon, seul le chemin part. */
  inlineImage: boolean
}

/**
 * Un fichier mentionné avec `@`, résolu par le serveur.
 *
 * Les deux CLI l'injectent différemment : Claude développe lui-même le `@chemin`
 * resté dans le texte, Codex attend un élément d'entrée `mention` à part. C'est cette
 * divergence qui justifie de faire voyager la mention à côté du texte plutôt que de
 * la laisser au seul soin de l'un des deux.
 */
export interface OutgoingMention {
  /** Chemin relatif au répertoire de travail, tel qu'écrit dans le message. */
  relativePath: string
  /** Chemin absolu sur le disque du serveur. */
  path: string
  name: string
}

/**
 * Contrat commun aux CLI (invariant I3). Le reste du serveur ne connaît que cette
 * interface : ajouter un CLI, c'est écrire une implémentation, sans toucher aux
 * routes, au journal, ni au frontend.
 */
export interface AgentRunner {
  readonly conversationId: string
  /**
   * La configuration sous laquelle la session tourne réellement, qui n'est pas toujours
   * celle enregistrée en base.
   *
   * Un réglage que le CLI refuse de changer à chaud reste celui du lancement jusqu'au
   * redémarrage, alors que la valeur demandée est déjà persistée et affichée. Sans cet
   * accès, rien ne permet de dire à l'utilisateur sous quel régime son tour se déroule.
   */
  readonly appliedConfig: AgentConfig
  /**
   * Le CLI ne prend pas d'image en ligne quand il infléchit un tour : elle part par son
   * chemin, que le serveur doit alors rendre lisible comme celui d'un fichier joint.
   */
  readonly steersImagesByPath?: boolean
  /** Démarre le process et commence à traduire son flux vers le journal. */
  start(): Promise<void>
  /**
   * Les compétences arrivent par leur nom seul, là où les mentions arrivent résolues.
   * L'asymétrie est voulue : une mention se résout sur le disque, qu'on connaît ici,
   * une compétence sur l'inventaire que le CLI a publié, que lui seul connaît. Un nom
   * qu'il ne reconnaît pas est ignoré.
   */
  send(
    text: string,
    attachments: OutgoingAttachment[],
    mentions: OutgoingMention[],
    skills: string[],
  ): Promise<void>
  /**
   * Applique une nouvelle configuration à la session en cours, sans la redémarrer.
   * Retourne false si le CLI ne sait pas changer ce réglage à chaud : l'appelant doit
   * alors arrêter le runner, qui repartira en reprise avec la nouvelle valeur.
   */
  applyConfig(config: AgentConfig): Promise<boolean>
  /**
   * Fait relire la bibliothèque de skills après une écriture, sans relancer la session.
   *
   * Claude relit ses skills sur demande ; Codex relit quand on lui repose ses racines.
   * D'où une méthode, plutôt qu'un appel que le gestionnaire ferait sans savoir à quel
   * CLI il parle.
   */
  reloadSkillLibrary(): Promise<void>
  /**
   * Titre que le CLI a dérivé de la conversation, ou null s'il n'en propose pas.
   * Sert de titre par défaut à la place d'un « Nouvelle conversation » sans valeur.
   */
  suggestedTitle(): Promise<string | null>
  interrupt(): Promise<void>
  /**
   * Répond à une demande de permission en attente. false si elle n'existe plus.
   * Asynchrone pour un runner qui tourne dans un hôte de runner (ADR 0006), comme les
   * trois réponses suivantes.
   */
  resolvePermission(requestId: string, decision: PermissionDecision): boolean | Promise<boolean>
  /** Répond à une question posée par l'agent. false si elle n'est plus en attente. */
  answerQuestion(requestId: string, answer: QuestionAnswer): boolean | Promise<boolean>
  /** Répond à une élicitation MCP. false si elle n'est plus en attente. */
  resolveElicitation(requestId: string, answer: ElicitationAnswer): boolean | Promise<boolean>
  /**
   * Infléchit le tour en cours : le message est pris en compte immédiatement, sans
   * interrompre ni ouvrir un nouveau tour.
   *
   * Retourne false quand le CLI ne sait pas le faire, ou qu'aucun tour n'est en cours.
   */
  steer(
    text: string,
    attachments: OutgoingAttachment[],
    mentions: OutgoingMention[],
    skills: string[],
  ): Promise<boolean>
  /**
   * Compacte le contexte : l'agent résume la conversation pour libérer de la place.
   *
   * Retourne false si le CLI ne sait pas le faire. Les deux CLI y arrivent, mais par
   * des chemins différents, d'où la présence de cette méthode plutôt qu'un appel direct.
   */
  compact(): Promise<boolean>
  /**
   * Statue sur un plan proposé par l'agent. false si la demande n'est plus en attente,
   * ou si le CLI ne connaît pas cette étape.
   */
  reviewPlan(requestId: string, review: PlanReview): boolean | Promise<boolean>
  /**
   * Arrête un travail de fond par l'identifiant que `background.updated` a annoncé.
   *
   * Retourne false si le CLI ne sait pas le faire (capacité `stopBackgroundTask`),
   * ou si la session n'est pas chargée. La clôture n'est pas confirmée ici : elle
   * revient par le flux, dans le `background.updated` suivant.
   */
  stopBackgroundTask(taskId: string): Promise<boolean>
  stop(): Promise<void>
}
