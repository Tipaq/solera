import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { createServer, request, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, type TestContext } from 'node:test'
import { openDatabase, runMigrations } from '@solera/db'
import type { Backend } from '../src/environments/confined/backend.js'
import { ConfinedEnvironment } from '../src/environments/confined/confined.js'
import { injected, isSentinel, newSentinel, startCredentialGateway, upstreamHeaders } from '../src/environments/confined/egress/gateway.js'
import { claudeMaskedCredential, codexMaskedCredential, grokMaskedCredential, MaskedCredentials, type MaskedCredential } from '../src/environments/confined/egress/masking.js'
import { sessionScope } from '../src/environments/confined/scope.js'
import { CodexAccountHomes } from '../src/codex-accounts/homes.js'
import { GrokAccountHomes } from '../src/grok-accounts/homes.js'
import { linuxBackend, probeLinux, serverSocat } from '../src/environments/confined/srt.js'
import { sealedCa } from '../src/environments/confined/sealed/proxy.js'
import { EnvironmentUnavailableError } from '../src/environments/provider.js'
import { CREDENTIAL_MASKING_DEFAULTS, readCredentialMasking, writeAppSettings } from '../src/settings/app-settings.js'
import { workspaceScope } from './environment-support.js'

const REAL = 'sk-ant-oat01-le-vrai-jeton'

/** Une API d'écho : rend la méthode, le chemin et les en-têtes reçus. */
async function echoUpstream(t: TestContext) {
  const seen: Array<{ method: string; url: string; headers: IncomingHttpHeaders; body: string }> = []
  const server = createServer((incoming, outgoing) => {
    let body = ''
    incoming.on('data', (chunk: Buffer) => (body += chunk.toString()))
    incoming.on('end', () => {
      seen.push({ method: incoming.method ?? '', url: incoming.url ?? '', headers: incoming.headers, body })
      if (incoming.url === '/stream') {
        outgoing.writeHead(200, { 'content-type': 'text/event-stream' })
        outgoing.write('data: 1\n\n')
        setTimeout(() => outgoing.end('data: 2\n\n'), 20)
        return
      }
      outgoing.writeHead(201, { 'content-type': 'application/json', 'x-from': 'upstream' })
      outgoing.end(JSON.stringify({ authorization: incoming.headers.authorization ?? null }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  return { origin: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`, seen }
}

/** Une requête brute vers la passerelle, pour poser des en-têtes que `fetch` refuse. */
function raw(url: string, path: string, headers: Record<string, string>, body = ''): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const sent = request({ host: target.hostname, port: target.port, path, method: body ? 'POST' : 'GET', headers }, (answer) => {
      let text = ''
      answer.on('data', (chunk: Buffer) => (text += chunk.toString()))
      answer.on('end', () => resolve({ status: answer.statusCode ?? 0, headers: answer.headers, body: text }))
    })
    sent.once('error', reject)
    sent.end(body)
  })
}

test('passerelle : le jeton n’est posé qu’à la place de la sentinelle, tout autre identifiant est retiré', () => {
  assert.equal(injected('s', 's', 'r'), 'r')
  assert.equal(injected('Bearer s', 's', 'r'), 'Bearer r')
  assert.equal(injected('Bearer autre', 's', 'r'), null)
  assert.equal(injected('Bearer s-et-plus', 's', 'r'), null)
  assert.ok(isSentinel(newSentinel('sk-proj-'), 'sk-proj-'))
  assert.equal(isSentinel(newSentinel('sk-proj-'), 'sk-ant-'), false)
  assert.equal(isSentinel('sk-proj-solera-sentinel-', 'sk-proj-'), false)
  const headers = upstreamHeaders(
    {
      authorization: 'Bearer s',
      'x-api-key': 'une-autre-cle',
      cookie: 'session=1',
      'proxy-authorization': 'Basic x',
      connection: 'keep-alive, x-saut',
      'x-saut': '1',
      host: '127.0.0.1:1',
      'anthropic-beta': 'oauth',
    },
    's',
    'r',
  )
  assert.deepEqual(headers, { authorization: 'Bearer r', 'anthropic-beta': 'oauth' })
})

test('passerelle : relaie vers l’API avec le vrai jeton, en flux, et rien d’autre', async (t) => {
  const upstream = await echoUpstream(t)
  const gateway = await startCredentialGateway({ upstream: upstream.origin, credential: REAL, sentinelPrefix: 'sk-ant-oat01-' })
  t.after(() => gateway.close())
  assert.match(gateway.sentinel, /^sk-ant-oat01-solera-sentinel-[\w-]{43}$/u)
  assert.equal(gateway.host, '127.0.0.1')
  assert.equal(gateway.url, `http://127.0.0.1:${String(gateway.port)}`)

  const answer = await raw(gateway.url, '/v1/messages?beta=true', { authorization: `Bearer ${gateway.sentinel}`, cookie: 'a=b' }, '{"x":1}')
  assert.equal(answer.status, 201)
  assert.equal(answer.headers['x-from'], 'upstream')
  assert.deepEqual(JSON.parse(answer.body), { authorization: `Bearer ${REAL}` })
  const forwarded = upstream.seen.at(-1)!
  assert.equal(forwarded.method, 'POST')
  assert.equal(forwarded.url, '/v1/messages?beta=true')
  assert.equal(forwarded.body, '{"x":1}')
  assert.equal(forwarded.headers.cookie, undefined)
  assert.equal(forwarded.headers.host, new URL(upstream.origin).host)

  // Sans la sentinelle, ou avec un autre jeton : relayé, mais sans aucun identifiant.
  await raw(gateway.url, '/v1/models', { authorization: 'Bearer sk-ant-oat01-un-autre' })
  assert.equal(upstream.seen.at(-1)!.headers.authorization, undefined)
  await raw(gateway.url, '/v1/models', {})
  assert.equal(upstream.seen.at(-1)!.headers.authorization, undefined)

  // Un flux SSE passe tel quel.
  const stream = await raw(gateway.url, '/stream', { 'x-api-key': gateway.sentinel })
  assert.equal(stream.body, 'data: 1\n\ndata: 2\n\n')
  assert.equal(upstream.seen.at(-1)!.headers['x-api-key'], REAL)

  // Pas de proxy vers un autre hôte : une URL absolue est refusée.
  const count = upstream.seen.length
  const absolute = await raw(gateway.url, 'http://ailleurs.example/', { authorization: `Bearer ${gateway.sentinel}` })
  assert.equal(absolute.status, 400)
  assert.equal(upstream.seen.length, count)

  await gateway.close()
  await gateway.close()
  await gateway.closed
})

test('passerelle : une sentinelle imposée remplace celle qu’elle tirerait', async (t) => {
  const upstream = await echoUpstream(t)
  const sentinel = 'sk-proj-solera-sentinel-fixe'
  const gateway = await startCredentialGateway({ upstream: upstream.origin, credential: REAL, sentinelPrefix: 'sk-proj-', sentinel })
  t.after(() => gateway.close())
  assert.equal(gateway.sentinel, sentinel)
  await raw(gateway.url, '/v1/responses', { authorization: `Bearer ${sentinel}` }, '{}')
  assert.equal(upstream.seen.at(-1)!.headers.authorization, `Bearer ${REAL}`)
})

test('passerelle : un WebSocket reçoit 426, et le CLI repasse aussitôt en HTTPS (Codex, sondé sur 0.163.0)', async (t) => {
  const upstream = await echoUpstream(t)
  const gateway = await startCredentialGateway({ upstream: upstream.origin, credential: REAL, sentinelPrefix: 'sk-proj-' })
  t.after(() => gateway.close())
  const answer = await raw(gateway.url, '/v1/responses', {
    authorization: `Bearer ${gateway.sentinel}`,
    connection: 'Upgrade',
    upgrade: 'websocket',
    'sec-websocket-version': '13',
    'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
  })
  assert.equal(answer.status, 426)
  assert.equal(upstream.seen.length, 0)
})

test('passerelle : la racine n’est jamais relayée, comme le `GET /` sans identifiant de Grok (sondé sur 1.0.62)', async (t) => {
  const upstream = await echoUpstream(t)
  const gateway = await startCredentialGateway({ upstream: upstream.origin, credential: REAL, sentinelPrefix: 'xai-' })
  t.after(() => gateway.close())
  assert.equal((await raw(gateway.url, '/', {})).status, 404)
  assert.equal((await raw(gateway.url, '/?x=1', { authorization: `Bearer ${gateway.sentinel}` })).status, 404)
  assert.equal(upstream.seen.length, 0)
})

test('passerelle : une API injoignable rend 502, sans rien d’autre', async (t) => {
  const gateway = await startCredentialGateway({ upstream: 'http://127.0.0.1:1', credential: REAL, sentinelPrefix: 'x-' })
  t.after(() => gateway.close())
  assert.equal((await raw(gateway.url, '/v1/messages', { authorization: `Bearer ${gateway.sentinel}` })).status, 502)
  await assert.rejects(startCredentialGateway({ upstream: 'https://api.anthropic.com/v1', credential: REAL, sentinelPrefix: 'x-' }), /bare origin/u)
})

test('masquage : la variable reçoit la sentinelle et l’URL celle de la passerelle, la même pour chaque lancement', async (t) => {
  const upstream = await echoUpstream(t)
  const entry: MaskedCredential = { variable: 'CLAUDE_CODE_OAUTH_TOKEN', baseUrlVariable: 'ANTHROPIC_BASE_URL', upstream: upstream.origin, sentinelPrefix: 'sk-ant-oat01-' }
  const masked = new MaskedCredentials([entry])
  t.after(() => masked.close())
  const first: Record<string, string> = { CLAUDE_CODE_OAUTH_TOKEN: REAL, AUTRE: '1' }
  await masked.apply(first)
  assert.notEqual(first.CLAUDE_CODE_OAUTH_TOKEN, REAL)
  assert.match(first.CLAUDE_CODE_OAUTH_TOKEN!, /^sk-ant-oat01-solera-sentinel-/u)
  assert.match(first.ANTHROPIC_BASE_URL!, /^http:\/\/127\.0\.0\.1:\d+$/u)
  assert.equal(first.AUTRE, '1')
  const second: Record<string, string> = { CLAUDE_CODE_OAUTH_TOKEN: REAL }
  await masked.apply(second)
  assert.deepEqual(second, { CLAUDE_CODE_OAUTH_TOKEN: first.CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_BASE_URL: first.ANTHROPIC_BASE_URL })
  // Un lancement sans le jeton n'est pas touché.
  const command: Record<string, string> = { PATH: '/usr/bin' }
  await masked.apply(command)
  assert.deepEqual(command, { PATH: '/usr/bin' })
  await masked.close()
  await assert.rejects(masked.apply({ CLAUDE_CODE_OAUTH_TOKEN: REAL }), /closed/u)
})

test('masquage : Codex lit l’URL de sa passerelle dans un argument, et sa sentinelle dans le home masqué', async (t) => {
  const upstream = await echoUpstream(t)
  const entry = { ...codexMaskedCredential('sk-proj-solera-sentinel-fixe'), upstream: upstream.origin }
  assert.deepEqual(codexMaskedCredential('s'), {
    variable: 'SOLERA_CODEX_API_KEY',
    baseUrlVariable: 'SOLERA_CODEX_BASE_URL',
    upstream: 'https://api.openai.com',
    sentinelPrefix: 'sk-proj-',
    sentinel: 's',
    baseUrlArgs: ['-c', 'openai_base_url="{url}/v1"'],
  })
  const masked = new MaskedCredentials([entry])
  t.after(() => masked.close())
  const env: Record<string, string> = { SOLERA_CODEX_API_KEY: 'sk-proj-la-vraie-cle' }
  const args = await masked.apply(env)
  assert.equal(env.SOLERA_CODEX_API_KEY, 'sk-proj-solera-sentinel-fixe')
  assert.match(env.SOLERA_CODEX_BASE_URL!, /^http:\/\/127\.0\.0\.1:\d+$/u)
  assert.deepEqual(args, ['-c', `openai_base_url="${env.SOLERA_CODEX_BASE_URL!}/v1"`])
  await raw(env.SOLERA_CODEX_BASE_URL!, '/v1/responses', { authorization: 'Bearer sk-proj-solera-sentinel-fixe' }, '{}')
  assert.equal(upstream.seen.at(-1)!.headers.authorization, 'Bearer sk-proj-la-vraie-cle')
  // Une commande sans la clé ne reçoit pas l'argument.
  assert.deepEqual(await masked.apply({ PATH: '/usr/bin' }), [])
})

test('masquage : Grok lit l’URL de sa passerelle, avec /v1, dans GROK_XAI_API_BASE_URL, et sa sentinelle dans le home masqué', async (t) => {
  const upstream = await echoUpstream(t)
  const entry = { ...grokMaskedCredential('xai-solera-sentinel-fixe'), upstream: upstream.origin }
  assert.deepEqual(grokMaskedCredential('s'), {
    variable: 'SOLERA_GROK_API_KEY',
    baseUrlVariable: 'GROK_XAI_API_BASE_URL',
    baseUrlPath: '/v1',
    upstream: 'https://api.x.ai',
    sentinelPrefix: 'xai-',
    sentinel: 's',
  })
  const masked = new MaskedCredentials([entry])
  t.after(() => masked.close())
  const env: Record<string, string> = { SOLERA_GROK_API_KEY: 'xai-la-vraie-cle' }
  assert.deepEqual(await masked.apply(env), [])
  assert.equal(env.SOLERA_GROK_API_KEY, 'xai-solera-sentinel-fixe')
  assert.match(env.GROK_XAI_API_BASE_URL!, /^http:\/\/127\.0\.0\.1:\d+\/v1$/u)
  // Grok ajoute `/responses`, `/models` à cette URL (sondé sur 1.0.62).
  await raw(env.GROK_XAI_API_BASE_URL!.replace(/\/v1$/u, ''), '/v1/responses', { authorization: 'Bearer xai-solera-sentinel-fixe' }, '{}')
  assert.equal(upstream.seen.at(-1)!.url, '/v1/responses')
  assert.equal(upstream.seen.at(-1)!.headers.authorization, 'Bearer xai-la-vraie-cle')
})

test('masquage : une passerelle qui ne démarre pas refuse le lancement, le jeton reste hors de l’environnement', async () => {
  const masked = new MaskedCredentials([{ variable: 'V', baseUrlVariable: 'U', upstream: 'https://x.example', sentinelPrefix: '' }], () =>
    Promise.reject(new Error('EADDRINUSE')),
  )
  const env: Record<string, string> = { V: REAL }
  await assert.rejects(masked.apply(env), /did not start: EADDRINUSE/u)
  assert.equal(env.U, undefined)
})

test('portée de session : Claude, Codex et Grok masqués par leur passerelle, un compte ChatGPT ou grok.com refusé', async (t) => {
  const base = await realpath(await mkdtemp(join(homedir(), '.solera-masking-test-')))
  t.after(() => rm(base, { recursive: true, force: true }))
  execFileSync('git', ['init', '-q', base])
  const input = { cwd: base, workTrees: [], memoryDir: null, skillRoots: [], prototypesDir: null }

  assert.deepEqual(claudeMaskedCredential({ ANTHROPIC_API_KEY: 'k' })?.sentinelPrefix, 'sk-ant-api03-')
  assert.equal(claudeMaskedCredential({ CLAUDE_CONFIG_DIR: '/x' }), null)
  const claude = sessionScope({ ...input, agent: 'claude', accountEnv: { CLAUDE_CODE_OAUTH_TOKEN: REAL }, masking: true })
  assert.deepEqual(claude.masked, [
    { variable: 'CLAUDE_CODE_OAUTH_TOKEN', baseUrlVariable: 'ANTHROPIC_BASE_URL', upstream: 'https://api.anthropic.com', sentinelPrefix: 'sk-ant-oat01-' },
  ])
  assert.equal(sessionScope({ ...input, agent: 'claude', accountEnv: { CLAUDE_CODE_OAUTH_TOKEN: REAL } }).masked, undefined)

  // Codex : le home masqué, sa sentinelle, et la clé par la variable de Solera (#678).
  const homes = new CodexAccountHomes(join(base, 'codex-accounts'))
  const { home, sentinel } = homes.ensureMasked('compte')
  const codex = sessionScope({ ...input, agent: 'codex', accountEnv: { CODEX_HOME: home, SOLERA_CODEX_API_KEY: 'sk-proj-cle' }, masking: true })
  assert.deepEqual(codex.masked, [codexMaskedCredential(sentinel)])
  assert.ok(codex.writable.includes(home))
  // La clé passée, la bascule éteinte entre-temps : masquée quand même, jamais en clair.
  const toggled = sessionScope({ ...input, agent: 'codex', accountEnv: { CODEX_HOME: home, SOLERA_CODEX_API_KEY: 'sk-proj-cle' } })
  assert.deepEqual(toggled.masked, [codexMaskedCredential(sentinel)])

  const refused = (code: string) => (err: unknown) => err instanceof EnvironmentUnavailableError && err.code === code
  // Sans clé : un compte ChatGPT, dont le jeton se rafraîchit.
  assert.throws(() => sessionScope({ ...input, agent: 'codex', accountEnv: { CODEX_HOME: '/data/c' }, masking: true }), refused('credential_masking_refreshing_account'))
  // Une clé sans home masqué qui porte la sentinelle : refusé plutôt que lancé.
  assert.throws(
    () => sessionScope({ ...input, agent: 'codex', accountEnv: { CODEX_HOME: '/data/c', SOLERA_CODEX_API_KEY: 'k' }, masking: true }),
    refused('credential_masking_failed'),
  )

  // Grok : de même, son home masqué et sa clé par la variable de Solera (#679).
  const grokHomes = new GrokAccountHomes(join(base, 'grok-accounts'))
  const grokMasked = grokHomes.ensureMasked('compte')
  const grok = sessionScope({ ...input, agent: 'grok', accountEnv: { GROK_HOME: grokMasked.home, SOLERA_GROK_API_KEY: 'xai-cle' }, masking: true })
  assert.deepEqual(grok.masked, [grokMaskedCredential(grokMasked.sentinel)])
  assert.ok(grok.writable.includes(grokMasked.home))
  const grokToggled = sessionScope({ ...input, agent: 'grok', accountEnv: { GROK_HOME: grokMasked.home, SOLERA_GROK_API_KEY: 'xai-cle' } })
  assert.deepEqual(grokToggled.masked, [grokMaskedCredential(grokMasked.sentinel)])
  // Sans clé : un compte connecté par grok.com, dont le jeton se rafraîchit.
  assert.throws(
    () => sessionScope({ ...input, agent: 'grok', accountEnv: { GROK_HOME: '/data/g' }, masking: true }),
    (err: unknown) => refused('credential_masking_refreshing_account')(err) && (err as EnvironmentUnavailableError).params?.login === 'grok.com',
  )
  assert.throws(
    () => sessionScope({ ...input, agent: 'grok', accountEnv: { GROK_HOME: '/data/g', SOLERA_GROK_API_KEY: 'k' }, masking: true }),
    refused('credential_masking_failed'),
  )
  assert.ok(sessionScope({ ...input, agent: 'grok', accountEnv: { GROK_HOME: '/data/g' } }).writable.includes('/data/g'))
  assert.ok(sessionScope({ ...input, agent: 'codex', accountEnv: { CODEX_HOME: '/data/c' } }).writable.includes('/data/c'))
})

test('réglage : une bascule jamais posée suit son défaut, une bascule absente du patch garde sa valeur', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'solera-masking-settings-'))
  t.after(() => rm(data, { recursive: true, force: true }))
  const { db, sqlite } = openDatabase(join(data, 'test.sqlite'))
  t.after(() => sqlite.close())
  runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))

  assert.deepEqual(readCredentialMasking(db), CREDENTIAL_MASKING_DEFAULTS)
  writeAppSettings(db, { credentialMasking: { claude: true } })
  writeAppSettings(db, { credentialMasking: { grok: true } })
  assert.deepEqual(readCredentialMasking(db), { ...CREDENTIAL_MASKING_DEFAULTS, claude: true, grok: true })
  writeAppSettings(db, { credentialMasking: { claude: false } })
  assert.equal(readCredentialMasking(db).claude, false)
  assert.equal(readCredentialMasking(db).grok, true)
})

const bwrapUsable = process.platform === 'linux' && (await probeLinux()) === null

test('srt, pour de vrai : le bac à sable ne voit que la sentinelle, et la passerelle pose le jeton', { skip: !bwrapUsable && 'bwrap indisponible ici' }, async (t) => {
  const upstream = await echoUpstream(t)
  const base = await realpath(await mkdtemp(join(homedir(), '.solera-masking-srt-')))
  t.after(() => rm(base, { recursive: true, force: true }))
  execFileSync('git', ['init', '-q', base])
  const masked: MaskedCredential[] = [
    { variable: 'CLAUDE_CODE_OAUTH_TOKEN', baseUrlVariable: 'ANTHROPIC_BASE_URL', upstream: upstream.origin, sentinelPrefix: 'sk-ant-oat01-' },
  ]
  const environment = new ConfinedEnvironment(linuxBackend, { ...workspaceScope(base), masked })
  t.after(() => environment.close())
  const result = await environment.exec({
    command: 'sh',
    args: [
      '-c',
      `env | grep -c "${REAL}" ; node -e "fetch(process.env.ANTHROPIC_BASE_URL + '/v1/messages', { headers: { authorization: 'Bearer ' + process.env.CLAUDE_CODE_OAUTH_TOKEN } }).then((r) => r.text()).then(console.log)"`,
    ],
    cwd: base,
    env: { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: REAL } as Record<string, string>,
    timeoutMs: 20_000,
  })
  const [count, body] = result.stdout.trim().split('\n')
  assert.equal(count, '0', 'le vrai jeton n’est nulle part dans l’environnement du bac à sable')
  assert.deepEqual(JSON.parse(body ?? 'null'), { authorization: `Bearer ${REAL}` }, result.stderr)
})

const socat = serverSocat()

test('srt, sealed pour de vrai (#412) : la passerelle de jetons passe par le proxy de la session, le reste de la machine non', { skip: (!bwrapUsable || !socat) && 'bwrap ou socat indisponible ici' }, async (t) => {
  const upstream = await echoUpstream(t)
  const base = await realpath(await mkdtemp(join(homedir(), '.solera-masking-sealed-')))
  t.after(() => rm(base, { recursive: true, force: true }))
  execFileSync('git', ['init', '-q', base])
  const dataDir = await mkdtemp(join(tmpdir(), 'solera-sealed-ca-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const masked: MaskedCredential[] = [
    { variable: 'CLAUDE_CODE_OAUTH_TOKEN', baseUrlVariable: 'ANTHROPIC_BASE_URL', upstream: upstream.origin, sentinelPrefix: 'sk-ant-oat01-' },
  ]
  // Le MCP sur un autre hôte que la passerelle (Tailscale, server.host précis) : elle doit passer quand même.
  const policy = { agent: 'claude' as const, mcp: { host: '127.0.0.2', port: 7517 } }
  const environment = new ConfinedEnvironment(linuxBackend, { ...workspaceScope(base), masked }, undefined, { policy, ca: sealedCa(dataDir), socat: socat! })
  t.after(() => environment.close())
  await environment.open!()
  await environment.seal!({ CLAUDE_CODE_OAUTH_TOKEN: REAL })
  const result = await environment.exec({
    command: 'sh',
    args: ['-c', 'curl -s -H "authorization: Bearer $CLAUDE_CODE_OAUTH_TOKEN" "$ANTHROPIC_BASE_URL/v1/messages"'],
    cwd: base,
    env: { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: REAL } as Record<string, string>,
    timeoutMs: 20_000,
  })
  assert.deepEqual(JSON.parse(result.stdout.trim() || 'null'), { authorization: `Bearer ${REAL}` }, result.stderr)
  // L'amont lui-même, sur la boucle locale de l'hôte : hors de la liste du proxy.
  const direct = await environment.exec({ command: 'sh', args: ['-c', `curl -s -o /dev/null -w '%{http_code}' ${upstream.origin}/v1/messages`], cwd: base, timeoutMs: 20_000 })
  assert.equal(direct.stdout.trim(), '403')
})

test('sealed (#746) : un jeton changé depuis le scellement est refusé avec son code, sans toucher à la passerelle du premier', async (t) => {
  const base = await realpath(await mkdtemp(join(homedir(), '.solera-masking-changed-')))
  t.after(() => rm(base, { recursive: true, force: true }))
  const dataDir = await mkdtemp(join(tmpdir(), 'solera-sealed-ca-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const masked: MaskedCredential[] = [
    { variable: 'CLAUDE_CODE_OAUTH_TOKEN', baseUrlVariable: 'ANTHROPIC_BASE_URL', upstream: 'http://127.0.0.1:9', sentinelPrefix: 'sk-ant-oat01-' },
  ]
  const policy = { agent: 'claude' as const, mcp: { host: '127.0.0.1', port: 7517 } }
  // Un moteur qui lance la commande telle quelle : seul compte ici ce que `wrap` lui donne.
  const plain: Backend = { name: 'bwrap', coveredRoots: [], deniedRoots: [], wrap: async (_plan, _dirs, launch) => ({ command: launch.command, args: launch.args, detached: false, line: '' }), done: () => undefined }
  const environment = new ConfinedEnvironment(plain, { ...workspaceScope(base), masked }, undefined, { policy, ca: sealedCa(dataDir), socat: '/usr/bin/socat' })
  t.after(() => environment.close())
  await environment.open!()
  await environment.seal!({ CLAUDE_CODE_OAUTH_TOKEN: REAL })
  const baseUrl = async (token: string) =>
    (await environment.exec({ command: '/bin/sh', args: ['-c', 'echo "$ANTHROPIC_BASE_URL"'], cwd: base, env: { CLAUDE_CODE_OAUTH_TOKEN: token }, timeoutMs: 5_000 })).stdout.trim()
  const first = await baseUrl(REAL)
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(baseUrl('sk-ant-oat01-un-autre-jeton'), (err: unknown) => err instanceof EnvironmentUnavailableError && err.code === 'sealed_credential_changed')
  }
  // La passerelle du premier jeton reste la même, et répond encore.
  assert.equal(await baseUrl(REAL), first)
  assert.equal((await fetch(`${first}/v1/messages`)).status, 502)
})
