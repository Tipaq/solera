import { BUILTIN_MCP_SERVER_NAME, type AgentConfig, type McpServer } from '@solera/protocol'

/**
 * Le serveur MCP de Solera, monté d'office dans chaque conversation.
 *
 * Ce n'est pas une ligne de `mcp_servers` : personne ne l'a déclaré, il n'a ni adresse
 * à saisir ni secret à garder (son jeton naît et meurt avec le runner), et son nom est réservé pour qu'aucune entrée du registre
 * ne vienne l'écraser. Il emprunte quand même la forme `McpServer`, ce qui lui fait
 * traverser les deux adaptateurs de CLI et l'inventaire sans qu'aucun d'eux ait à
 * connaître son existence.
 *
 * Activé par défaut, désactivable à trois niveaux : la conversation, pour le temps d'un
 * sujet ; le défaut des nouvelles conversations, dans les réglages ; l'instance entière,
 * dans `config.toml`, pour qui ne veut de Solera qu'une interface aux CLI.
 *
 * Les familles d'autorisation se découpent *dans* ce serveur et arrivent ici en portées
 * — un dossier de mémoire vide, un drapeau de rangement — jamais en liste d'outils :
 * c'est le catalogue du serveur (`mcp/catalog.ts`) qui les traduit en outils. Le critère d'ouverture d'une famille est
 * écrit en tête de `packages/protocol/src/agent-config.ts`.
 *
 * Le CLI le joint par HTTP, jamais en le lançant lui-même (ADR 0001) : c'est le serveur
 * de Solera qui répond, sous `http/v1/mcp.ts`, avec la portée que désigne le jeton de
 * la session (ADR 0004). Les quatre CLI savent faire du MCP en HTTP streamable, il n'y
 * a donc aucune passerelle stdio.
 */

/** Identifiant distinct de ceux du registre, qui sont des UUID. */
export const BUILTIN_MCP_SERVER_ID = 'builtin:solera'

/**
 * Ce qu'une session a le droit de demander au serveur MCP. Calculée au lancement du
 * runner, elle est attachée à son jeton et ne lui est jamais confiée.
 */
export interface McpSessionScope {
  /**
   * Projet de la conversation, ou null pour un fil libre — et le serveur part quand
   * même, en n'exposant que les outils qui ne parlent pas d'un projet : la mémoire du
   * compte et la partie globale de SOLERA.md. C'est le catalogue qui tient cette liste,
   * pas ce module : lui ne fait que transmettre la portée, et une portée vide en est
   * une.
   */
  projectId: string | null
  /** La conversation que le serveur sert : ses outils de session parlent d'elle. */
  conversationId: string
  /**
   * Dossier de mémoire, du projet ou du compte, où `write_memory` écrit pour Codex.
   *
   * **Vide quand la famille `agentMemory` est refusée**, et c'est ce vide qui coupe :
   * le serveur retire alors les trois outils `*_memory` de son catalogue, comme il
   * retire ceux du rangement. Un seul signal pour les deux moitiés de l'interrupteur —
   * la liste des outils et le dossier où ils écriraient — plutôt qu'un booléen de plus
   * à tenir d'accord avec un chemin.
   */
  memoryDir: string
  /**
   * Ouvre les deux outils de rangement (`create_project`, `move_conversation`).
   *
   * Portée dédiée et non capacité par défaut : ces deux outils agissent au-dessus du
   * projet où la session travaille. Le daemon revérifie de son côté, la base étant la
   * seule autorité ; ici, c'est ce qui décide si les outils apparaissent du tout.
   */
  projectFiling: boolean
  /**
   * Laisse `update_cards` proposer de changer une carte du board — sa colonne, sa
   * parente, son échéance ou ses blocages —, au-delà de ce que l'agent fait seul sur la sienne.
   *
   * Sa propre portée et non une part de `projectFiling`, parce que les deux ne parlent
   * pas de la même chose : l'un agit au-dessus du projet, l'autre défait un choix qu'une
   * personne a posé dedans. Voir le critère en tête de `agent-config.ts`.
   */
  cardFiling: boolean
  /**
   * Ouvre `request_decision` : demander à une personne de trancher, sans attendre.
   * Le daemon revérifie le drapeau, et relit lui-même le délai maximal.
   */
  decisions: boolean
  /**
   * Ouvre `propose_cards` : déposer un brouillon de cartes. Réglé depuis #120 ; une
   * session de découpage l'a toujours.
   */
  proposeCards: boolean
  /**
   * Le fichier d'état du Storybook du design system lié, que le daemon tient à jour
   * (`design-system/storybooks.ts`). Vide quand le projet n'a pas de DS : le serveur
   * retire alors les outils du design system de son catalogue.
   */
  designSystemState: string
  /**
   * La session voit les lecteurs de l'hôte sous `/mnt/<lecteur>` (`mountsDrives`) : dans
   * un conteneur, sous Windows natif. Le serveur traduit alors les chemins qu'il rend à
   * l'agent, et ceux qu'il en reçoit (`mcp/paths.ts`, #153).
   */
  mountedDrives: boolean
}

/**
 * Faux quand le serveur ne doit pas partir. L'absence de projet n'en fait pas partie.
 *
 * `strictMcp` l'emporte sur l'activation : le drapeau annonce « rien d'autre que ce que
 * j'ai déclaré » et se contredirait à garder une exception maison.
 */
export function builtinMcpEnabled(enabled: boolean, config: AgentConfig): boolean {
  if (!enabled || !config.soleraMcp) return false
  return !(config.agent === 'claude' && config.strictMcp)
}

/**
 * Combien de temps un CLI attend la réponse d'un outil du serveur intégré.
 *
 * Plus que la plus longue attente d'un outil : `read_conversation` avec `wait_seconds`
 * (100 s au plus) et les demandes de `mcp/requests.ts` (90 s au plus), qui répondent
 * elles-mêmes passé leur délai : l'agent lit alors un message de Solera plutôt qu'une
 * coupure de son CLI. Écrit explicitement, sans se fier au défaut du CLI : Codex
 * documente 60 s pour `tool_timeout_sec` alors que son code (0.163.0) prend 300 s, et
 * opencode (1.19.3) coupe à 60 s. Grok (1.0.62) attend 6000 s et Claude ne coupe pas :
 * rien à leur passer.
 */
export const BUILTIN_MCP_TOOL_TIMEOUT_SEC = 180

/** Le chemin du serveur MCP, sous l'adresse de Solera que l'environnement de la session joint. */
export const MCP_ENDPOINT_PATH = '/api/v1/mcp'

/**
 * L'entrée que le CLI reçoit : une URL et un jeton de session, rien d'autre.
 *
 * Le jeton est un secret, contrairement à la portée qu'il désigne : il part en en-tête,
 * par la configuration en mémoire que chaque adaptateur passe à son CLI, et meurt avec
 * le runner (`McpSessionTokens`).
 */
export function builtinMcpServer(params: { baseUrl: string; token: string }): McpServer {
  return {
    id: BUILTIN_MCP_SERVER_ID,
    name: BUILTIN_MCP_SERVER_NAME,
    enabled: true,
    transport: {
      type: 'http',
      url: `${params.baseUrl.replace(/\/+$/, '')}${MCP_ENDPOINT_PATH}`,
      headers: { Authorization: `Bearer ${params.token}` },
    },
    createdAt: 0,
    updatedAt: 0,
  }
}
