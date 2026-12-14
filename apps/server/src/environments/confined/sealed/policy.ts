import { isIP } from 'node:net'
import type { AgentKind } from '@solera/protocol'

/**
 * Ce qu'une session `sealed` peut joindre (#412, D10) : la liste que son proxy tient.
 *
 * Fermée par défaut : l'hôte d'API de son CLI, le MCP de Solera au seul chemin
 * `/api/v1/mcp`, les points d'entrée locaux que le serveur lui donne (la passerelle de
 * jetons de D12), et les domaines que le projet ajoute. Rien d'autre, télémétrie
 * comprise. La phase de préparation, elle, a le réseau ouvert : cette liste ne vaut
 * que pour l'agent et ce qu'il lance.
 */

/**
 * Les hôtes dont chaque CLI a besoin pour parler à son modèle, relevés par le spike
 * #405 (`docs/research/2026-12-14-spike-srt-sealed.md`). Sans leur télémétrie :
 * `ab.chatgpt.com` (Codex), les journaux d'événements de Claude restent refusés.
 * OpenCode installe ses paquets depuis npm à son démarrage.
 */
export const CLI_HOSTS: Record<AgentKind, readonly string[]> = {
  claude: ['api.anthropic.com'],
  codex: ['api.openai.com', 'chatgpt.com'],
  opencode: ['opencode.ai', 'models.opencode.ai', 'registry.npmjs.org'],
  grok: ['api.x.ai'],
}

/** Le seul chemin du serveur de Solera qu'un agent `sealed` peut joindre. */
export const MCP_PATH = '/api/v1/mcp'

/** Au plus autant de domaines par projet. */
export const SEALED_DOMAINS_MAX = 50

/**
 * Un domaine qu'un projet peut ouvrir à ses sessions `sealed` : un nom, éventuellement
 * `*.` devant, et un port facultatif. Ni IP (on n'ouvre pas une adresse du réseau local
 * par ce biais), ni chemin, ni motif plus large que `*.exemple.com`.
 */
export const SEALED_DOMAIN = /^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(:\d{1,5})?$/u

export function isSealedDomain(value: string): boolean {
  if (!SEALED_DOMAIN.test(value)) return false
  const port = value.includes(':') ? Number(value.split(':')[1]) : null
  return port === null || (port >= 1 && port <= 65535)
}

/** Une adresse `hôte:port` jointe telle quelle : un littéral IP, comme srt l'exige pour la boucle locale. */
export interface Endpoint {
  host: string
  port: number
}

export interface SealedPolicyInput {
  agent: AgentKind
  /** Le MCP de Solera, tel que le CLI le joint. */
  mcp: Endpoint
  /** D'autres points d'entrée du serveur, tous chemins : la passerelle de jetons (D12). */
  local?: readonly Endpoint[]
  /** Les domaines que le projet ouvre à ses sessions `sealed`. */
  projectDomains?: readonly string[]
}

/** Une requête telle que le proxy la soumet au décideur. */
export interface ProxyRequest {
  method: string
  host: string
  port: number
  path: string
}

export type Verdict = { action: 'allow' } | { action: 'deny'; status: number; reason: string }

export interface SealedPolicy {
  /** La liste du `hello` : un hôte absent est refusé par srt sans qu'on soit consulté. */
  allowedDomains: string[]
  decide(request: ProxyRequest): Verdict
}

/** Un hôte tel que srt l'écrit dans sa liste : un IPv6 entre crochets, avec son port. */
export function endpointEntry({ host, port }: Endpoint): string {
  const bare = host.replace(/^\[(.*)\]$/u, '$1')
  return `${isIP(bare) === 6 ? `[${bare}]` : bare}:${port}`
}

/** Le même hôte, quelle que soit sa casse ou ses crochets. */
function sameHost(a: string, b: string): boolean {
  const bare = (host: string) => host.replace(/^\[(.*)\]$/u, '$1').toLowerCase()
  return bare(a) === bare(b)
}

export function sealedPolicy({ agent, mcp, local = [], projectDomains = [] }: SealedPolicyInput): SealedPolicy {
  const allowedDomains = [
    ...new Set([...CLI_HOSTS[agent], ...projectDomains.filter(isSealedDomain), endpointEntry(mcp), ...local.map(endpointEntry)]),
  ]
  return {
    allowedDomains,
    decide(request) {
      if (sameHost(request.host, mcp.host) && request.port === mcp.port) {
        // Le chemin brut, tel que le client l'a écrit (`..` et `%2e%2e` compris) : seul le
        // chemin exact passe, la query étant un champ à part.
        if (request.path !== MCP_PATH) {
          return { action: 'deny', status: 403, reason: `only ${MCP_PATH} of Solera is reachable from a sealed session` }
        }
      }
      // Le reste est déjà passé par la liste du `hello`.
      return { action: 'allow' }
    },
  }
}

/** L'adresse d'une URL (`http://127.0.0.1:7517/…`), son port par défaut compris. */
export function endpointOf(url: string): Endpoint {
  const parsed = new URL(url)
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80
  return { host: parsed.hostname.replace(/^\[(.*)\]$/u, '$1'), port }
}
