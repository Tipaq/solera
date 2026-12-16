import { isIP } from 'node:net'
import { isSealedDomain, type AgentKind } from '@solera/protocol'
import { CREDENTIAL_GATEWAY_PATH } from '../egress/routes.js'
import { decideGitHub, decideGitHubBody, GITHUB_HOSTS, type GitHubAccess } from './github.js'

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
  /** GitHub pour cette session (#774) : le proxy y pose son jeton et applique les règles du dépôt. */
  github?: GitHubAccess
}

/** Une requête telle que le proxy la soumet au décideur. */
export interface ProxyRequest {
  method: string
  host: string
  port: number
  path: string
  query?: string
  /** Les en-têtes du client, en minuscules (srt les envoie sur les hôtes dont il termine le TLS). */
  headers?: Record<string, string[]>
}

export type Verdict =
  | { action: 'allow'; cred?: string; credential?: string }
  | { action: 'deny'; status: number; reason: string }
  /** Le début du corps, pour trancher (`decideBody`) : un push se lit dans ses premières lignes. */
  | { action: 'need_body'; max: number }

export interface SealedPolicy {
  /** La liste du `hello` : un hôte absent est refusé par srt sans qu'on soit consulté. */
  allowedDomains: string[]
  decide(request: ProxyRequest): Verdict
  /** Le verdict d'une requête qui a demandé son corps (`need_body`) ; `cut` : il a été tronqué. */
  decideBody(request: ProxyRequest, body: Buffer, cut: boolean): Exclude<Verdict, { action: 'need_body' }>
}

/** Le même hôte, quelle que soit sa casse ou ses crochets. */
function sameHost(a: string, b: string): boolean {
  const bare = (host: string) => host.replace(/^\[(.*)\]$/u, '$1').toLowerCase()
  return bare(a) === bare(b)
}

/**
 * Les points d'entrée du serveur (le MCP, la passerelle de jetons) entrent dans la liste
 * du `hello` avec leur port : un nom qu'un domaine permis fait résoudre vers la boucle
 * locale ne mène qu'à ces ports-là (le garde de srt refuse les autres), et le décideur
 * refuse ces ports-là à tout autre hôte que leur littéral. Ils sont donc connus au
 * départ : la liste de srt est figée.
 */
export function sealedPolicy({ agent, mcp, local = [], projectDomains = [], github }: SealedPolicyInput): SealedPolicy {
  const server = [mcp, ...local]
  const allowedDomains = [...new Set([...CLI_HOSTS[agent], ...projectDomains.filter(isSealedDomain), ...server.map(endpointEntry), ...(github ? GITHUB_HOSTS : [])])]
  return {
    allowedDomains,
    decideBody(request, body, cut) {
      if (github && GITHUB_HOSTS.some((host) => sameHost(host, request.host))) return decideGitHubBody(request, body, cut, github)
      return { action: 'deny', status: 403, reason: 'no body is read for this request' }
    },
    decide(request) {
      if (github && GITHUB_HOSTS.some((host) => sameHost(host, request.host))) return decideGitHub(request, github)
      const is = (endpoint: Endpoint) => sameHost(request.host, endpoint.host) && request.port === endpoint.port
      if (is(mcp)) {
        // Le chemin brut, tel que le client l'a écrit (`..` et `%2e%2e` compris) : seul le
        // chemin exact passe, la query étant un champ à part.
        if (!isServerPath(request.path)) {
          return { action: 'deny', status: 403, reason: `only ${MCP_PATH} of Solera is reachable from a sealed session` }
        }
        return { action: 'allow' }
      }
      if (local.some(is)) return { action: 'allow' }
      // Le port d'un point d'entrée du serveur par un autre nom : un domaine dont l'agent
      // tient le DNS, résolu vers la boucle locale.
      if (server.some((endpoint) => endpoint.port === request.port) && isIP(request.host.replace(/^\[(.*)\]$/u, '$1')) === 0) {
        return { action: 'deny', status: 403, reason: 'the Solera machine is reachable from a sealed session by its address only' }
      }
      // Le reste est déjà passé par la liste du `hello`.
      return { action: 'allow' }
    },
  }
}

/** Un point d'entrée tel que srt l'écrit dans sa liste : un IPv6 entre crochets, avec son port. */
export function endpointEntry({ host, port }: Endpoint): string {
  const bare = host.replace(/^\[(.*)\]$/u, '$1').toLowerCase()
  return `${isIP(bare) === 6 ? `[${bare}]` : bare}:${String(port)}`
}

/** L'adresse d'une URL (`http://127.0.0.1:7517/…`), son port par défaut compris. */
export function endpointOf(url: string): Endpoint {
  const parsed = new URL(url)
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80
  return { host: parsed.hostname.replace(/^\[(.*)\]$/u, '$1'), port }
}
