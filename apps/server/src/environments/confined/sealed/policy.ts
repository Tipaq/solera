import { isIP } from 'node:net'
import { isSealedDomain, type AgentKind } from '@solera/protocol'
import { CREDENTIAL_GATEWAY_PATH } from '../egress/routes.js'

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

/**
 * Et, dans un cluster, les passerelles de jetons de D12, servies sous le même port
 * (`egress/routes.ts`) : un identifiant, puis le chemin de l'API. Sans `..`, ni
 * caractère encodé qui en cacherait un, ni barre oblique inverse.
 */
const GATEWAY_PATH = new RegExp(`^${CREDENTIAL_GATEWAY_PATH}/[A-Za-z0-9_-]+(/[^?#]*)?$`, 'u')

function isServerPath(path: string): boolean {
  if (path === MCP_PATH) return true
  return GATEWAY_PATH.test(path) && !/(^|\/)\.\.?(\/|$)|%|\\/u.test(path)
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
  /**
   * Ouvre un point d'entrée local de plus, tous chemins : la passerelle de jetons de
   * D12, qui démarre après le proxy. Son hôte doit déjà être dans la liste du `hello`
   * (celui du MCP ou d'un point d'entrée donné au départ) : la liste de srt est figée.
   */
  allowLocal(endpoint: Endpoint): void
}

/** Le même hôte, quelle que soit sa casse ou ses crochets. */
function sameHost(a: string, b: string): boolean {
  const bare = (host: string) => host.replace(/^\[(.*)\]$/u, '$1').toLowerCase()
  return bare(a) === bare(b)
}

/**
 * Les hôtes du serveur (le MCP, les points d'entrée locaux) entrent dans la liste du
 * `hello` sans leur port, pour qu'un point d'entrée ouvert ensuite y passe : c'est le
 * décideur qui n'y laisse que les ports ouverts, les autres refusés.
 */
export function sealedPolicy({ agent, mcp, local = [], projectDomains = [] }: SealedPolicyInput): SealedPolicy {
  const serverHosts = [mcp, ...local].map(({ host }) => hostEntry(host))
  const allowedDomains = [...new Set([...CLI_HOSTS[agent], ...projectDomains.filter(isSealedDomain), ...serverHosts])]
  const opened = [...local]
  const isServerHost = (host: string) => [mcp, ...opened].some((endpoint) => sameHost(endpoint.host, host))
  return {
    allowedDomains,
    decide(request) {
      if (sameHost(request.host, mcp.host) && request.port === mcp.port) {
        // Le chemin brut, tel que le client l'a écrit (`..` et `%2e%2e` compris) : seul le
        // chemin exact passe, la query étant un champ à part.
        if (!isServerPath(request.path)) {
          return { action: 'deny', status: 403, reason: `only ${MCP_PATH} of Solera is reachable from a sealed session` }
        }
        return { action: 'allow' }
      }
      if (opened.some((endpoint) => sameHost(endpoint.host, request.host) && endpoint.port === request.port)) return { action: 'allow' }
      if (isServerHost(request.host)) {
        return { action: 'deny', status: 403, reason: 'this port of the Solera machine is not open to a sealed session' }
      }
      // Le reste est déjà passé par la liste du `hello`.
      return { action: 'allow' }
    },
    allowLocal(endpoint) {
      if (!serverHosts.includes(hostEntry(endpoint.host))) {
        throw new Error(`${endpoint.host} is not a host this sealed proxy was started with.`)
      }
      if (!opened.some((known) => sameHost(known.host, endpoint.host) && known.port === endpoint.port)) opened.push(endpoint)
    },
  }
}

/** Un hôte tel que srt l'écrit dans sa liste, sans port : un IPv6 entre crochets. */
function hostEntry(host: string): string {
  const bare = host.replace(/^\[(.*)\]$/u, '$1').toLowerCase()
  return isIP(bare) === 6 ? `[${bare}]` : bare
}

/** L'adresse d'une URL (`http://127.0.0.1:7517/…`), son port par défaut compris. */
export function endpointOf(url: string): Endpoint {
  const parsed = new URL(url)
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80
  return { host: parsed.hostname.replace(/^\[(.*)\]$/u, '$1'), port }
}
