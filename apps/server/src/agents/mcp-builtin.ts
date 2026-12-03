import { existsSync } from 'node:fs'
import { join } from 'node:path'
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
 * c'est le `.mjs` qui tient son catalogue. Le critère d'ouverture d'une famille est
 * écrit en tête de `packages/protocol/src/agent-config.ts`.
 *
 * Le CLI le joint par HTTP, jamais en le lançant lui-même (ADR 0001) : c'est le serveur
 * de Solera qui répond, sous `http/v1/mcp.ts`, avec la portée que désigne le jeton de
 * la session (ADR 0004). Les outils pas encore portés partent au `.mjs`, qu'il lance
 * sur l'hôte. Les quatre CLI savent faire du MCP en HTTP streamable, il n'y a donc
 * aucune passerelle stdio.
 */

/** Identifiant distinct de ceux du registre, qui sont des UUID. */
export const BUILTIN_MCP_SERVER_ID = 'builtin:solera'

/**
 * Le fichier du serveur, selon qu'on tourne sur les sources ou sur le bundle.
 *
 * En développement ce module est `src/agents/mcp-builtin.ts` et le serveur son voisin
 * `src/mcp/` ; en production tsup a tout fondu dans `dist/main.js` et le `.mjs` est
 * copié dans `dist/mcp/`. Deux candidats testés plutôt qu'un drapeau d'environnement,
 * qui mentirait le jour où quelqu'un lance le bundle depuis le dépôt.
 */
export function resolveEntry(): string {
  const candidates = [
    join(import.meta.dirname, '../mcp/solera-mcp.mjs'),
    join(import.meta.dirname, 'mcp/solera-mcp.mjs'),
  ]
  const found = candidates.find((path) => existsSync(path))
  if (!found) {
    throw new Error(`Serveur MCP Solera introuvable (cherché : ${candidates.join(', ')})`)
  }
  return found
}

/**
 * Ce qu'une session a le droit de demander au serveur MCP. Calculée au lancement du
 * runner, elle est attachée à son jeton et ne lui est jamais confiée.
 */
export interface McpSessionScope {
  /**
   * Projet de la conversation, ou null pour un fil libre — et le serveur part quand
   * même, en n'exposant que les outils qui ne parlent pas d'un projet : la mémoire du
   * compte et la partie globale de SOLERA.md. C'est le `.mjs` qui tient cette liste,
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
   * le `.mjs` retire alors les trois outils `*_memory` de son catalogue, comme il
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
   * Ouvre `request_card_change` : proposer de changer une carte du board — sa colonne,
   * sa parente, son échéance ou ses blocages.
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
   * (`design-system/storybooks.ts`). Vide quand le projet n'a pas de DS : le `.mjs`
   * retire alors les outils du design system de son catalogue.
   */
  designSystemState: string
  /**
   * La session voit les lecteurs de l'hôte sous `/mnt/<lecteur>` (`mountsDrives`) : dans
   * un conteneur, sous Windows natif. Le `.mjs` traduit alors les chemins qu'il rend à
   * l'agent, et ceux qu'il en reçoit, comme `containerPathOf` et `hostPathOf` (#153).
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
 * La portée d'une session telle que le `.mjs` la lit, en variables d'environnement.
 *
 * Seul le relais vers le `.mjs` s'en sert désormais (`mcp/legacy-relay.ts`), pour
 * lancer le process sur l'hôte : le CLI de la session n'en voit plus rien. Vide plutôt qu'absente pour un fil libre : les deux
 * se lisent pareil côté serveur, et une variable toujours posée se voit dans `ps` même
 * quand elle n'a rien à dire.
 */
export function sessionScopeEnv(scope: McpSessionScope, databasePath: string): Record<string, string> {
  return {
    SOLERA_MCP_DB: databasePath,
    SOLERA_MCP_PROJECT: scope.projectId ?? '',
    SOLERA_MCP_CONVERSATION: scope.conversationId,
    SOLERA_MCP_MEMORY: scope.memoryDir,
    ...(scope.projectFiling ? { SOLERA_MCP_FILING: '1' } : {}),
    ...(scope.cardFiling ? { SOLERA_MCP_CARD_FILING: '1' } : {}),
    ...(scope.decisions ? { SOLERA_MCP_DECISIONS: '1' } : {}),
    ...(scope.proposeCards ? { SOLERA_MCP_PROPOSE_CARDS: '1' } : {}),
    SOLERA_MCP_DESIGN_SYSTEM: scope.designSystemState,
    ...(scope.mountedDrives ? { SOLERA_MCP_MOUNTED_DRIVES: '1' } : {}),
  }
}

/**
 * Combien de temps un CLI attend la réponse d'un outil du serveur intégré.
 *
 * Plus que le relais (`REPLY_TIMEOUT_MS` de `mcp/legacy-relay.ts`, 120 s), qui répond lui-même
 * une erreur passé ce délai : l'agent lit alors un message de Solera plutôt qu'une
 * coupure de son CLI. Écrit explicitement, sans se fier au défaut du CLI : Codex
 * documente 60 s pour `tool_timeout_sec` alors que son code (0.163.0) prend 300 s, et
 * opencode (1.19.3) coupe à 60 s. Grok (1.0.62) attend 6000 s et Claude ne coupe pas :
 * rien à leur passer.
 */
export const BUILTIN_MCP_TOOL_TIMEOUT_SEC = 180

/** Le chemin du serveur MCP, sous l'adresse de Solera que l'environnement de la session joint. */
export const MCP_ENDPOINT_PATH = '/api/v1/mcp'

/** Où le process MCP dépose les octets d'un artefact (`share_artifact`), au jeton de sa session. */
export const MCP_ARTIFACT_PATH = '/api/v1/mcp/artifacts'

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
