import type { ProxyRequest, Verdict } from './policy.js'

/**
 * GitHub vu d'une session `sealed` (#774) : un proxy transparent, comme celui du cloud
 * d'Anthropic. L'agent lance des `git` et des `gh` ordinaires ; le proxy, qui termine
 * leur TLS, pose le jeton du compte de la session et applique les règles ci-dessous.
 * L'agent n'a jamais le jeton.
 *
 * Fermé par défaut : seuls `github.com` (git en HTTP « smart ») et `api.github.com`
 * (GraphQL de `gh`), seulement pour le dépôt du projet. Ce que le proxy ne sait pas
 * lire est refusé. Ce qu'il **ne** détecte **pas** : un push qui n'avance pas en avance
 * rapide (force-push), et une suppression de `main` par une autre voie que `git push` ;
 * ce sont les protections de la forge (#766) qui les tiennent.
 */

export const GITHUB_HOSTS = ['github.com', 'api.github.com'] as const

/** La classe de jeton que le proxy place : `github.com` en Basic, l'API en Bearer. */
export const GITHUB_CRED = 'github'

/** Ce que le décideur sait d'une session pour parler à GitHub à sa place. */
export interface GitHubAccess {
  /** `owner/nom` du dépôt du projet. */
  repository: string
  /** Les branches que la session peut pousser, lues à chaque push. */
  branches(): readonly string[]
  /** La branche que sa PR doit viser (celle de sa carte parente) ; null si elle choisit. */
  base?(): string | null
  /**
   * L'identifiant GraphQL du dépôt, tel que la forge le donne ; null tant qu'il n'est
   * pas résolu. Une PR ne s'ouvre que vers lui : `createPullRequest` nomme son dépôt par
   * cet identifiant, que le proxy ne peut pas tirer du nom.
   */
  repositoryId(): string | null
  /** Le jeton GitHub de son compte, lu à chaque requête. */
  token(): string | undefined
}

/** Ce que le décideur lit du début d'un push : les commandes tiennent bien en dessous. */
export const RECEIVE_PACK_HEAD_BYTES = 64 << 10
const GRAPHQL_MAX_BYTES = 1 << 20
const NULL_SHA = /^0{40}$|^0{64}$/u
const SHA = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/u

const deny = (reason: string, status = 403): { action: 'deny'; status: number; reason: string } => ({ action: 'deny', status, reason })

function sameRepository(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase()
}

/** La forme d'un chemin git smart-HTTP : `/owner/nom(.git)/<service>`. */
const GIT_PATH = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/u

function bareQuery(query: string | undefined): string {
  return (query ?? '').replace(/^\?/u, '')
}

function allowed(access: GitHubAccess): Exclude<Verdict, { action: 'need_body' }> {
  const credential = access.token()
  if (!credential) return deny('no GitHub token is registered for the account of this session')
  return { action: 'allow', cred: GITHUB_CRED, credential }
}

/** Le premier temps : ce que l'on sait sans lire le corps. Un `need_body` demande la suite. */
export function decideGitHub(request: ProxyRequest, access: GitHubAccess): Verdict {
  const host = request.host.toLowerCase()
  if (request.port !== 443) return deny('GitHub is reachable over HTTPS only')
  if (/%|\\|\/\.\.?(\/|$)/u.test(request.path)) return deny('this path is not allowed')
  if (host === 'github.com') return decideGit(request, access)
  if (host === 'api.github.com') return decideApi(request, access)
  return deny('not a GitHub host')
}

function decideGit(request: ProxyRequest, access: GitHubAccess): Verdict {
  const match = GIT_PATH.exec(request.path)
  if (!match) return deny('only git over HTTPS is reachable on github.com from a sealed session')
  const [, owner = '', name = '', service = ''] = match
  if (!sameRepository(`${owner}/${name}`, access.repository)) {
    return deny(`a sealed session reaches ${access.repository} only`)
  }
  const query = bareQuery(request.query)
  if (service === 'info/refs') {
    if (request.method !== 'GET') return deny('method not allowed', 405)
    if (query !== 'service=git-upload-pack' && query !== 'service=git-receive-pack') return deny('unknown git service')
    return allowed(access)
  }
  if (request.method !== 'POST') return deny('method not allowed', 405)
  if (service === 'git-upload-pack') return allowed(access)
  if (request.headers?.['content-encoding']?.length) return deny('a compressed push cannot be checked')
  return { action: 'need_body', max: RECEIVE_PACK_HEAD_BYTES }
}

function decideApi(request: ProxyRequest, access: GitHubAccess): Verdict {
  if (request.path === '/graphql') {
    if (request.method !== 'POST') return deny('method not allowed', 405)
    return { action: 'need_body', max: GRAPHQL_MAX_BYTES }
  }
  const repos = /^\/repos\/([^/]+)\/([^/]+)(\/|$)/u.exec(request.path)
  if (request.method === 'GET' && repos && sameRepository(`${repos[1] ?? ''}/${repos[2] ?? ''}`, access.repository)) {
    return allowed(access)
  }
  return deny('only the GraphQL API and reads of this repository are reachable from a sealed session')
}

/** Le second temps, avec le début du corps (`cut` : il a été tronqué à `max`). */
export function decideGitHubBody(request: ProxyRequest, body: Buffer, cut: boolean, access: GitHubAccess): Exclude<Verdict, { action: 'need_body' }> {
  if (request.host.toLowerCase() === 'github.com') return decideReceivePack(body, access)
  return decideGraphql(body, cut, access)
}

// --- git-receive-pack -------------------------------------------------------------

export interface RefCommand {
  old: string
  new: string
  ref: string
}

/**
 * Les commandes d'un push, lues dans les pkt-lines de tête : `old new ref`, la première
 * suivie de ses capacités après un NUL, puis un flush `0000`. Rend null pour tout ce qui
 * ne se lit pas exactement (longueur illisible, flush absent, ligne mal formée).
 */
export function parseReceivePack(body: Buffer): RefCommand[] | null {
  const commands: RefCommand[] = []
  let at = 0
  for (;;) {
    if (at + 4 > body.length) return null
    const hex = body.toString('latin1', at, at + 4)
    if (!/^[0-9a-f]{4}$/u.test(hex)) return null
    const length = parseInt(hex, 16)
    if (length === 0) return commands.length > 0 ? commands : null
    if (length < 4 || at + length > body.length) return null
    let line = body.toString('utf8', at + 4, at + length)
    at += length
    line = line.replace(/\n$/u, '')
    const [text = ''] = line.split('\0')
    if (text.startsWith('shallow ')) continue
    const parts = text.split(' ')
    if (parts.length !== 3) return null
    const [old = '', next = '', ref = ''] = parts
    if (!SHA.test(old) || !SHA.test(next) || !ref) return null
    commands.push({ old, new: next, ref })
  }
}

function decideReceivePack(body: Buffer, access: GitHubAccess): Exclude<Verdict, { action: 'need_body' }> {
  const commands = parseReceivePack(body)
  if (!commands) return deny('this push cannot be read: its commands are not where git puts them')
  const branches = access.branches()
  for (const command of commands) {
    if (NULL_SHA.test(command.new)) return deny(`deleting ${command.ref} is not allowed from a sealed session`)
    const branch = /^refs\/heads\/(.+)$/u.exec(command.ref)?.[1]
    if (!branch || !branches.includes(branch)) {
      return deny(`a sealed session pushes ${branches.length ? branches.map((name) => `refs/heads/${name}`).join(', ') : 'no branch'} only, not ${command.ref}`)
    }
  }
  return allowed(access)
}

// --- GraphQL ----------------------------------------------------------------------

const CREATE_PR = new RegExp(
  '^mutation\\s*\\w*\\s*\\(\\s*\\$input\\s*:\\s*CreatePullRequestInput!\\s*\\)\\s*\\{\\s*createPullRequest\\s*\\(\\s*input\\s*:\\s*\\$input\\s*\\)\\s*\\{[\\w\\s{},]*\\}\\s*\\}$',
  'u',
)
const CREATE_PR_FIELDS = new Set(['repositoryId', 'baseRefName', 'headRefName', 'title', 'body', 'draft', 'maintainerCanModify'])
/**
 * Les définitions de premier niveau d'un document GraphQL (`query …{…}`, `fragment …{…}`),
 * chacune en tête et corps ; null si les accolades ou parenthèses ne s'équilibrent pas.
 */
function definitionsOf(text: string): Array<{ head: string; body: string }> | null {
  const out: Array<{ head: string; body: string }> = []
  let depth = 0
  let paren = 0
  let head = ''
  let start = -1
  let lastEnd = 0
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '(') paren++
    else if (c === ')') paren--
    else if (c === '{' && paren === 0) {
      if (depth === 0) {
        head = text.slice(lastEnd, i).trim()
        start = i + 1
      }
      depth++
    } else if (c === '}' && paren === 0) {
      depth--
      if (depth < 0) return null
      if (depth === 0) {
        out.push({ head, body: text.slice(start, i).trim() })
        lastEnd = i + 1
      }
    }
    if (paren < 0) return null
  }
  return depth === 0 && paren === 0 && out.length > 0 ? out : null
}

/** La seule racine permise d'une lecture : le dépôt de la session, nommé par les variables. */
const REPOSITORY_ROOT = /^repository\s*\(\s*owner\s*:\s*\$owner\s*,\s*name\s*:\s*\$name\s*\)\s*\{/u

/** Une lecture n'est permise que si sa seule racine est `repository($owner, $name)`, sans littéral. */
function isRepositoryRead(text: string): boolean {
  if (text.includes('"')) return false
  const definitions = definitionsOf(text)
  if (!definitions) return false
  const operations = definitions.filter((definition) => !/^fragment\s/u.test(definition.head))
  const [operation] = operations
  if (operations.length !== 1 || !operation || !/^query\b/u.test(operation.head)) return false
  const root = REPOSITORY_ROOT.exec(operation.body)
  if (!root) return false
  // Une seule racine : ce qui suit l'accolade fermante de `repository { … }` doit être vide.
  let depth = 1
  for (let i = root[0].length; i < operation.body.length; i++) {
    if (operation.body[i] === '{') depth++
    else if (operation.body[i] === '}') {
      depth--
      if (depth === 0) return operation.body.slice(i + 1).trim() === ''
    }
  }
  return false
}

function decideGraphql(body: Buffer, cut: boolean, access: GitHubAccess): Exclude<Verdict, { action: 'need_body' }> {
  if (cut) return deny('this GraphQL request is too large')
  let parsed: unknown
  try {
    parsed = JSON.parse(body.toString('utf8'))
  } catch {
    return deny('this GraphQL request is not JSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return deny('batched GraphQL requests are not allowed')
  const { query, variables, ...rest } = parsed as Record<string, unknown>
  if (typeof query !== 'string' || Object.keys(rest).some((key) => key !== 'operationName')) return deny('unexpected GraphQL request')
  const vars = variables && typeof variables === 'object' && !Array.isArray(variables) ? (variables as Record<string, unknown>) : {}
  const text = query.replace(/#[^\n]*/gu, ' ').replace(/\s+/gu, ' ').trim()

  if (/\b(mutation|subscription)\b/iu.test(text)) {
    if (!CREATE_PR.test(text)) return deny('the only GraphQL mutation allowed from a sealed session is createPullRequest')
    const input = vars.input
    if (!input || typeof input !== 'object' || Array.isArray(input)) return deny('createPullRequest has no input')
    const fields = input as Record<string, unknown>
    if (Object.keys(fields).some((key) => !CREATE_PR_FIELDS.has(key))) return deny('createPullRequest carries a field that is not allowed')
    const repositoryId = access.repositoryId()
    if (repositoryId === null) return deny('the repository of this session is not resolved yet, retry in a moment', 503)
    if (fields.repositoryId !== repositoryId) return deny(`a sealed session opens a PR in ${access.repository} only`)
    const head = fields.headRefName
    if (typeof head !== 'string' || !access.branches().includes(head)) {
      return deny('a sealed session opens a PR from its own branch only')
    }
    const base = access.base?.() ?? null
    if (base !== null && fields.baseRefName !== base) return deny(`the PR of this session targets ${base}`)
    return allowed(access)
  }

  if (!isRepositoryRead(text)) return deny('a sealed session reads its repository only, through repository($owner, $name)')
  // `gh` nomme le dépôt dans ses variables : une lecture qui vise un autre est refusée.
  const owner = vars.owner
  const name = vars.name ?? vars.repo
  if (typeof owner !== 'string' || typeof name !== 'string' || !sameRepository(`${owner}/${name}`, access.repository)) {
    return deny(`a sealed session reads ${access.repository} only`)
  }
  return allowed(access)
}
