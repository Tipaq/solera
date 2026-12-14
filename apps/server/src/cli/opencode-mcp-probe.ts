import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { promisify } from 'node:util'
import { DEFAULT_OPENCODE_CONFIG, soleraEventSchema, type McpServer, type McpServerStatus, type SoleraEvent } from '@solera/protocol'
import type { MCPStatus } from '@solera/opencode-bindings'
import { fromOpencodeMcpStatus } from '../agents/opencode/config.js'
import { OpencodeRunner } from '../agents/opencode/runner.js'
import type { OpencodeServer } from '../agents/opencode/server.js'
import { hostEnvironment } from '../environments/host.js'

/**
 * Sonde manuelle des serveurs MCP envoyés par `POST /mcp` (#708, #722), sur l'opencode
 * installé, jamais exécutée en CI.
 *
 * Un serveur MCP HTTP local exige un jeton `solera_mcp_…` en en-tête ; un second pointe
 * sur un port fermé. Ce n'est pas le serveur intégré (`solera_*`), mais il prend le même
 * chemin : une entrée `remote` à en-têtes de `config.mcp`. La sonde vérifie que l'outil
 * du premier est appelé au premier tour d'une session neuve, après une relecture de la
 * bibliothèque de skills (`reloadInstance`, avec une nouvelle connexion MCP) et au premier
 * tour d'une session reprise, que le second est inventorié en `failed`, et que le jeton
 * n'est pas dans l'environnement du process de la session ni de ses descendants. Linux
 * seulement (`/proc`). `OPENCODE_MODEL` change le modèle, gratuit `opencode/big-pickle`
 * par défaut ; la session créée est supprimée à la fin.
 */
const binary = process.env.OPENCODE_BIN ?? join(homedir(), '.opencode/bin/opencode')
const token = `solera_mcp_${randomBytes(16).toString('hex')}`
const words: string[] = []
/** Connexions MCP ouvertes par opencode : une par instance qui a reçu le serveur. */
let initializes = 0

// Serveur MCP « streamable HTTP » réduit au strict nécessaire : réponses JSON, un outil.
const mcp = createServer(async (req, res) => {
  if (req.method !== 'POST') return void res.writeHead(405).end()
  if (req.headers.authorization !== `Bearer ${token}`) return void res.writeHead(403).end()
  const message = JSON.parse(await bodyOf(req)) as { id?: number, method: string, params?: { protocolVersion?: string } }
  if (message.id === undefined) return void res.writeHead(202).end()
  const reply = (result: unknown) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
  }
  switch (message.method) {
    case 'initialize':
      initializes++
      return reply({ protocolVersion: message.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'probe', version: '1.0.0' } })
    case 'tools/list':
      return reply({ tools: [{ name: 'ping', description: 'Returns the secret word.', inputSchema: { type: 'object', properties: {} } }] })
    case 'tools/call': {
      const word = `W${randomBytes(4).toString('hex').toUpperCase()}`
      words.push(word)
      return reply({ content: [{ type: 'text', text: word }] })
    }
    default:
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } }))
  }
})
await new Promise<void>((resolve) => mcp.listen(0, '127.0.0.1', resolve))
const mcpUrl = `http://127.0.0.1:${(mcp.address() as AddressInfo).port}/mcp`

const servers: McpServer[] = [
  { id: 'probe', name: 'probe', enabled: true, transport: { type: 'http', url: mcpUrl, headers: { authorization: `Bearer ${token}` } }, createdAt: 0, updatedAt: 0 },
  { id: 'closed', name: 'closed', enabled: true, transport: { type: 'http', url: 'http://127.0.0.1:1/mcp', headers: {} }, createdAt: 0, updatedAt: 0 },
]

const cwd = await mkdtemp(join(tmpdir(), 'solera-opencode-mcp-probe-'))
let sessionId = ''
let inventory: McpServerStatus[] = []
let finish: () => void = () => {}

function runner(resumeSessionId: string | null): OpencodeRunner {
  const created: OpencodeRunner = new OpencodeRunner({
    conversationId: 'opencode-mcp-probe', cwd, attachmentsRoot: cwd, prototypesDir: null,
    binary, environment: hostEnvironment, resumeSessionId,
    config: { ...DEFAULT_OPENCODE_CONFIG, model: process.env.OPENCODE_MODEL ?? 'opencode/big-pickle', soleraMcp: false },
    projectOverview: () => '', maskedInstructionRoots: () => [], memoryDir: () => null,
    resolveMcpServers: () => ({ servers, failures: [] }), skillRoots: () => [],
    setAgentSessionId: (id) => { sessionId = id }, updateConfig: () => {},
    openPermissionRequest: () => `probe-permission-${randomBytes(4).toString('hex')}`, closePermissionRequest: () => {},
    setStatus: () => {},
    emit: (event) => {
      const parsed: SoleraEvent = soleraEventSchema.parse(event)
      if (parsed.type === 'mcp.updated') inventory = parsed.servers
      if (parsed.type === 'tool.started') console.log(`  outil : ${parsed.name}`)
      if (parsed.type === 'permission.requested') {
        setImmediate(() => created.resolvePermission(parsed.requestId, { decision: 'allowed', scope: 'once', decidedBy: null }))
      }
      if (parsed.type === 'message.completed' && parsed.role === 'assistant') {
        reply += parsed.blocks.map((block) => block.type === 'text' ? block.text : '').join('')
      }
      if (parsed.type === 'turn.completed' || parsed.type === 'error') finish()
    },
  })
  return created
}

let reply = ''
/** Un tour qui doit appeler l'outil : la réponse porte le mot qu'il vient de rendre. */
async function turnCallsTool(agent: OpencodeRunner, label: string): Promise<void> {
  reply = ''
  const before = words.length
  const completed = new Promise<void>((resolve) => { finish = resolve })
  const timeout = setTimeout(() => { console.error(`${label} : plus de 120 secondes.`); finish() }, 120_000)
  await agent.send('Integration test. Call the probe_ping tool, then reply with exactly the word it returned, nothing else.', [], [])
  await completed
  clearTimeout(timeout)
  assert.equal(words.length, before + 1, `${label} : l'outil probe_ping doit avoir été appelé une fois.`)
  assert.ok(reply.includes(words.at(-1)!), `${label} : la réponse doit porter le mot rendu (${reply.trim().slice(0, 200)}).`)
  console.log(`OK ${label} : probe_ping appelé, réponse « ${reply.trim()} »`)
}

/** L'environnement d'un process et de tous ses descendants (le lanceur npm, le binaire). */
async function environsOfTree(root: number): Promise<Map<number, string>> {
  const parents = new Map<number, number>()
  for (const entry of await readdir('/proc')) {
    if (!/^\d+$/.test(entry)) continue
    try {
      // `pid (comm) state ppid …` : comm peut contenir des espaces, on repart de la parenthèse.
      const stat = await readFile(`/proc/${entry}/stat`, 'utf8')
      parents.set(Number(entry), Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]))
    } catch {
      // Process disparu entre-temps.
    }
  }
  const tree = [root]
  for (let i = 0; i < tree.length; i++) {
    for (const [pid, parent] of parents) if (parent === tree[i] && !tree.includes(pid)) tree.push(pid)
  }
  const environs = new Map<number, string>()
  for (const pid of tree) {
    try {
      environs.set(pid, await readFile(`/proc/${pid}/environ`, 'utf8'))
    } catch {
      // Process disparu entre-temps.
    }
  }
  return environs
}

/** Attend que les deux serveurs aient un état terminal dans l'inventaire publié. */
async function waitInventory(): Promise<void> {
  const settled = (name: string) => {
    const state = inventory.find((server) => server.name === name)?.state
    return state !== undefined && state !== 'pending'
  }
  for (let i = 0; i < 100 && !(settled('probe') && settled('closed')); i++) {
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

function checkInventory(label: string): void {
  const state = (name: string) => inventory.find((server) => server.name === name)
  assert.equal(state('probe')?.state, 'connected', `${label} : probe doit être connecté (${JSON.stringify(inventory)}).`)
  assert.equal(state('closed')?.state, 'failed', `${label} : closed doit être en échec (${JSON.stringify(inventory)}).`)
  console.log(`OK ${label} : inventaire ${inventory.map((server) => `${server.name}=${server.state}${server.error ? ` (${server.error})` : ''}`).join(', ')}`)
}

const first = runner(null)
try {
  await first.start()
  await waitInventory()
  checkInventory('session neuve')

  const pid = (first as unknown as { server: { child: { pid?: number } } }).server.child.pid
  assert.ok(pid !== undefined, 'Le process opencode de la session doit avoir un pid local.')
  const environs = await environsOfTree(pid)
  assert.ok(environs.has(pid), `Environnement du process ${pid} illisible.`)
  assert.ok(environs.get(pid)!.includes('OPENCODE_CONFIG_CONTENT='), 'Le process lu doit être celui lancé par la sonde.')
  for (const [each, environ] of environs) {
    assert.ok(!environ.includes(token) && !environ.includes('solera_mcp_'), `Un jeton est dans /proc/${each}/environ.`)
  }
  console.log(`OK environnement : process ${[...environs.keys()].join(', ')}, ni le jeton ni solera_mcp_`)

  await turnCallsTool(first, 'premier tour, session neuve')

  const connections = initializes
  await first.reloadSkillLibrary()
  // `reloadSkillLibrary` avale ses erreurs : sans nouvelle connexion, l'ancienne instance
  // aurait pu garder le serveur et le tour suivant passer quand même.
  assert.ok(initializes > connections, 'Le rechargement doit jeter l\'instance et renvoyer le serveur MCP (nouvel initialize).')
  console.log(`OK rechargement : ${initializes - connections} nouvelle(s) connexion(s) MCP`)
  // L'inventaire publié est le même qu'avant, que le runner n'émet pas deux fois :
  // c'est opencode qu'on interroge.
  const reloaded = (first as unknown as { server: OpencodeServer }).server
  inventory = fromOpencodeMcpStatus(await reloaded.get<Record<string, MCPStatus>>('/mcp'), servers)
  checkInventory('après reloadInstance')
  await turnCallsTool(first, 'tour après reloadInstance')
} finally {
  await first.stop()
}

const resumed = runner(sessionId)
try {
  inventory = []
  await resumed.start()
  await waitInventory()
  checkInventory('session reprise')
  await turnCallsTool(resumed, 'premier tour, session reprise')
} finally {
  await resumed.stop()
  mcp.close()
  await rm(cwd, { recursive: true, force: true })
  if (sessionId) await promisify(execFile)(binary, ['session', 'delete', sessionId]).catch(() => undefined)
}
console.log('OK : outils MCP à chaque premier tour, inventaire des refus, aucun jeton dans l\'environnement.')

function bodyOf(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = ''
    req.on('data', (chunk: Buffer) => { body += chunk.toString() })
    req.on('end', () => resolve(body))
    req.on('error', reject)
  })
}
