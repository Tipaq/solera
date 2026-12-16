import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseReceivePack, RECEIVE_PACK_HEAD_BYTES, type GitHubAccess } from '../src/environments/confined/sealed/github.js'
import { sealedPolicy, type ProxyRequest } from '../src/environments/confined/sealed/policy.js'
import { githubRepositoryOf } from '../src/sessions/sealed-github.js'

const OLD = 'a'.repeat(40)
const NEW = 'b'.repeat(40)
const ZERO = '0'.repeat(40)

const access: GitHubAccess = {
  repository: 'Tipaq/solera',
  branches: () => ['feat/774-proxy'],
  base: () => 'parent/765-x',
  repositoryId: () => 'R_1',
  token: () => 'ghp_secret',
}
const policy = sealedPolicy({ agent: 'claude', mcp: { host: '127.0.0.1', port: 7517 }, github: access })

function pkt(line: string): string {
  return (line.length + 4).toString(16).padStart(4, '0') + line
}
function push(...commands: Array<[string, string, string]>): Buffer {
  const lines = commands.map(([o, n, ref], i) => pkt(`${o} ${n} ${ref}${i === 0 ? '\0report-status side-band-64k' : ''}\n`))
  return Buffer.from(`${lines.join('')}0000PACK\0\0binary`, 'latin1')
}
function req(over: Partial<ProxyRequest>): ProxyRequest {
  return { method: 'POST', host: 'github.com', port: 443, path: '/tipaq/solera.git/git-receive-pack', ...over }
}
const body = (request: ProxyRequest, data: Buffer, cut = false) => policy.decideBody(request, data, cut)

test('githubRepositoryOf lit les deux écritures du remote', () => {
  assert.equal(githubRepositoryOf('https://github.com/Tipaq/solera.git'), 'Tipaq/solera')
  assert.equal(githubRepositoryOf('git@github.com:Tipaq/solera'), 'Tipaq/solera')
  assert.equal(githubRepositoryOf('https://gitlab.com/a/b.git'), null)
})

test('la liste du hello ouvre github.com et api.github.com avec un dépôt GitHub', () => {
  assert.ok(policy.allowedDomains.includes('github.com') && policy.allowedDomains.includes('api.github.com'))
  assert.ok(!sealedPolicy({ agent: 'claude', mcp: { host: '127.0.0.1', port: 7517 } }).allowedDomains.includes('github.com'))
})

test('parseReceivePack lit les commandes de tête et refuse ce qui ne se lit pas', () => {
  assert.deepEqual(parseReceivePack(push([OLD, NEW, 'refs/heads/a'], [ZERO, NEW, 'refs/heads/b'])), [
    { old: OLD, new: NEW, ref: 'refs/heads/a' },
    { old: ZERO, new: NEW, ref: 'refs/heads/b' },
  ])
  assert.equal(parseReceivePack(Buffer.from('0000')), null)
  assert.equal(parseReceivePack(Buffer.from('zzzz')), null)
  assert.equal(parseReceivePack(Buffer.from(pkt(`${OLD} ${NEW} refs/heads/a\n`))), null, 'sans flush')
  assert.equal(parseReceivePack(Buffer.from(`${pkt('not a command\n')}0000`)), null)
})

test('git : lectures permises pour le dépôt, jeton posé ; les autres dépôts et chemins sont refusés', () => {
  const read = policy.decide(req({ method: 'GET', path: '/tipaq/solera.git/info/refs', query: 'service=git-upload-pack' }))
  assert.deepEqual(read, { action: 'allow', cred: 'github', credential: 'ghp_secret' })
  assert.equal(policy.decide(req({ path: '/tipaq/solera.git/git-upload-pack' })).action, 'allow')
  assert.equal(policy.decide(req({ method: 'GET', path: '/tipaq/solera.git/info/refs', query: 'service=other' })).action, 'deny')
  assert.equal(policy.decide(req({ method: 'GET', path: '/other/repo.git/info/refs', query: 'service=git-upload-pack' })).action, 'deny')
  assert.equal(policy.decide(req({ method: 'GET', path: '/tipaq/solera/archive/main.zip' })).action, 'deny')
  assert.equal(policy.decide(req({ method: 'GET', path: '/tipaq/solera.git/info/%2e%2e/refs' })).action, 'deny')
  assert.equal(policy.decide(req({ method: 'GET', path: '/tipaq/solera.git/git-upload-pack' })).action, 'deny')
})

test('git push : seulement refs/heads/<branche de la session>, jamais une suppression', () => {
  const request = req({})
  assert.deepEqual(policy.decide(request), { action: 'need_body', max: RECEIVE_PACK_HEAD_BYTES })
  assert.equal(body(request, push([OLD, NEW, 'refs/heads/feat/774-proxy'])).action, 'allow')
  assert.equal(body(request, push([ZERO, NEW, 'refs/heads/feat/774-proxy'])).action, 'allow', 'création')
  for (const bad of [
    push([OLD, NEW, 'refs/heads/main']),
    push([OLD, NEW, 'refs/tags/v1']),
    push([OLD, NEW, 'refs/heads/feat/774-proxy'], [OLD, NEW, 'refs/heads/main']),
    push([OLD, ZERO, 'refs/heads/feat/774-proxy']),
    push([OLD, NEW, 'refs/heads/feat/774-proxy-bis']),
    Buffer.from('garbage'),
  ]) {
    assert.equal(body(request, bad).action, 'deny')
  }
  const gzip = req({ headers: { 'content-encoding': ['gzip'] } })
  assert.equal(policy.decide(gzip).action, 'deny')
})

test('git push sans jeton enregistré : refusé', () => {
  const bare = sealedPolicy({ agent: 'claude', mcp: { host: '127.0.0.1', port: 7517 }, github: { ...access, token: () => undefined } })
  assert.equal(bare.decideBody(req({}), push([OLD, NEW, 'refs/heads/feat/774-proxy']), false).action, 'deny')
})

const gql = (query: string, variables: unknown) => Buffer.from(JSON.stringify({ query, variables }))
const api = req({ host: 'api.github.com', path: '/graphql' })
const CREATE = 'mutation PullRequestCreate($input: CreatePullRequestInput!) { createPullRequest(input: $input) { pullRequest { id number url } } }'

test('GraphQL : createPullRequest de la branche de la session vers la base de sa carte, rien d’autre', () => {
  assert.equal(policy.decide(api).action, 'need_body')
  assert.equal(policy.decide({ ...api, method: 'GET' }).action, 'deny')
  const input = (extra: object = {}) => ({ input: { repositoryId: 'R_1', baseRefName: 'parent/765-x', headRefName: 'feat/774-proxy', title: 't', body: 'b', ...extra } })
  assert.equal(body(api, gql(CREATE, input())).action, 'allow')
  assert.equal(body(api, gql(CREATE, input({ repositoryId: 'R_other' }))).action, 'deny')
  assert.equal(body(api, gql(CREATE, { input: { baseRefName: 'parent/765-x', headRefName: 'feat/774-proxy', title: 't' } })).action, 'deny')
  const unresolved = sealedPolicy({ agent: 'claude', mcp: { host: '127.0.0.1', port: 7517 }, github: { ...access, repositoryId: () => null } })
  assert.equal(unresolved.decideBody(api, gql(CREATE, input()), false).action, 'deny')
  assert.equal(body(api, gql(CREATE, input({ headRefName: 'main' }))).action, 'deny')
  assert.equal(body(api, gql(CREATE, input({ baseRefName: 'main' }))).action, 'deny')
  assert.equal(body(api, gql(CREATE, input({ headRepositoryId: 'R_2' }))).action, 'deny')
  const other = 'mutation M($input: MergePullRequestInput!) { mergePullRequest(input: $input) { clientMutationId } }'
  assert.equal(body(api, gql(other, input())).action, 'deny')
  const smuggled = `${CREATE} mutation N($input: CreatePullRequestInput!) { createPullRequest(input: $input) { pullRequest { id } } }`
  assert.equal(body(api, gql(smuggled, input())).action, 'deny')
  assert.equal(body(api, Buffer.from(JSON.stringify([{ query: CREATE }]))).action, 'deny')
  assert.equal(body(api, Buffer.from('{"query":'), true).action, 'deny')
})

test('GraphQL : une lecture du dépôt passe, celle d’un autre ou une recherche non', () => {
  const read = 'query P($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { id } }'
  assert.equal(body(api, gql(read, { owner: 'tipaq', name: 'solera' })).action, 'allow')
  assert.equal(body(api, gql(read, { owner: 'x', name: 'y' })).action, 'deny')
  assert.equal(body(api, gql('query { search(query: "x", type: REPOSITORY) { repositoryCount } }', { owner: 'tipaq', name: 'solera' })).action, 'deny')
  assert.equal(body(api, gql('query { viewer { login } }', {})).action, 'deny')
  // Les variables disent le bon dépôt, la requête en nomme un autre ou une autre racine.
  const ok = { owner: 'tipaq', name: 'solera' }
  assert.equal(body(api, gql('query P($owner: String!, $name: String!) { repository(owner: "x", name: "prive") { id } }', ok)).action, 'deny')
  assert.equal(body(api, gql('query P($owner: String!, $name: String!) { repositoryOwner(login: "x") { id } }', ok)).action, 'deny')
  assert.equal(body(api, gql('query P($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { id } other: repository(owner: $name, name: $owner) { id } }', ok)).action, 'deny')
  assert.equal(body(api, gql(`${read} query Q { viewer { id } }`, ok)).action, 'deny')
  const fragment = `${read.replace('{ id }', '{ ...F }')} fragment F on Repository { id }`
  assert.equal(body(api, gql(fragment, ok)).action, 'allow')
})

test('API REST : lectures du dépôt seulement', () => {
  assert.equal(policy.decide(req({ method: 'GET', host: 'api.github.com', path: '/repos/Tipaq/solera/pulls' })).action, 'allow')
  assert.equal(policy.decide(req({ method: 'GET', host: 'api.github.com', path: '/repos/x/y/pulls' })).action, 'deny')
  assert.equal(policy.decide(req({ method: 'POST', host: 'api.github.com', path: '/repos/Tipaq/solera/pulls' })).action, 'deny')
  assert.equal(policy.decide(req({ method: 'GET', host: 'api.github.com', path: '/user' })).action, 'deny')
})
