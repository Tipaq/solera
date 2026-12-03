import { Readable } from 'node:stream'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import { localhostOriginValidation } from '@modelcontextprotocol/fastify'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { MCP_ENDPOINT_PATH } from '../../agents/mcp-builtin.js'
import type { McpSessionTokens } from '../../agents/mcp-session-tokens.js'
import { bearerSecret } from '../../auth/api-tokens.js'
import { PORTED_TOOLS } from '../../mcp/catalog.js'
import { SoleraMcp } from '../../mcp/server.js'
import { sessionOwner, type McpCaller, type McpServices, type McpTool } from '../../mcp/tools.js'
import type { AppContext } from '../context.js'
import { badRequest } from '../errors.js'
import { requireScope } from '../require-user.js'

/**
 * Le serveur MCP de Solera par HTTP, pour deux sortes de clients : le CLI de chaque
 * session, et un client qui n'est pas sur la machine (un Claude Code sur un portable,
 * une app de bureau, un assistant sur le téléphone).
 *
 * Le serveur répond lui-même, sans état (`mcp/server.ts`, ADR 0004), derrière l'un de
 * deux jetons, relus à chaque requête :
 *
 * - **Le jeton d'une session** (`McpSessionTokens`) : la portée calculée au lancement
 *   de son runner. Il meurt avec le runner.
 * - **Un jeton d'API** avec la portée `mcp` : le mode global, au nom du compte du jeton
 *   et borné à ses projets.
 *
 * Aucun `Mcp-Session-Id` : un client 2025 qui ouvre par `initialize` reçoit sa réponse
 * d'une instance fraîche, et rien ne le rattache ensuite à elle. GET et DELETE, qui
 * n'ont de sens qu'avec une session, répondent 405.
 *
 * L'accès depuis un autre appareil passe par l'adresse privée de l'instance, Tailscale
 * d'ordinaire (`docs/remote-access.md`) : la route n'ouvre aucun port de plus.
 */

/** Qui parle : le jeton de session passe avant, le hook d'authentification n'ayant pas cherché de jeton d'API derrière lui. */
function callerOf(request: FastifyRequest): McpCaller {
  const grant = request.mcpGrant
  if (grant) return { kind: 'session', grant, secret: bearerSecret(request.headers.authorization) ?? '' }
  const { token, user } = requireScope(request, 'mcp')
  return { kind: 'global', token, user }
}

const SSE = 'text/event-stream'

/**
 * Les messages d'un flux SSE déjà terminé. Un client qui n'accepte pas de flux reçoit
 * le dernier en JSON : le pont d'avant ne répondait qu'ainsi, et un client distant
 * écrit pour lui ne doit pas casser.
 */
function sseMessages(body: string): unknown[] {
  return body
    .split(/\r?\n\r?\n/)
    .map((event) =>
      event
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n'),
    )
    .filter((data) => data !== '')
    .map((data) => JSON.parse(data) as unknown)
}

async function serve(mcp: SoleraMcp, request: FastifyRequest, reply: FastifyReply) {
  const caller = callerOf(request)
  // Retirés du transport depuis 2025-06-18, et refusés par le pont d'avant.
  if (Array.isArray(request.body)) throw badRequest('mcp_batch_unsupported', 'JSON-RPC batches are not supported.')
  const accept = String(request.headers.accept ?? '')
  const acceptsStream = accept.includes(SSE)

  const headers = new Headers()
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined || name === 'content-length') continue
    headers.set(name, Array.isArray(value) ? value.join(', ') : value)
  }
  // Le transport 2025 exige les deux ; le pont d'avant n'exigeait rien.
  headers.set('accept', `application/json, ${SSE}`)

  // Le client qui raccroche annule son appel : `ctx.mcpReq.signal` côté outil.
  const abort = new AbortController()
  reply.raw.on('close', () => {
    if (!reply.raw.writableFinished) abort.abort()
  })

  const response = await mcp.handler.fetch(
    new Request(`http://localhost${request.url}`, {
      method: request.method,
      headers,
      body: request.method === 'POST' ? JSON.stringify(request.body ?? null) : undefined,
      signal: abort.signal,
    }),
    {
      authInfo: { token: '', clientId: caller.kind === 'session' ? caller.grant.id : caller.token.id, scopes: [], extra: { caller } },
      ...(request.method === 'POST' && request.body !== undefined ? { parsedBody: request.body } : {}),
    },
  )

  reply.status(response.status)
  const streamed = response.headers.get('content-type')?.startsWith(SSE) ?? false
  response.headers.forEach((value, name) => {
    if (name !== 'content-length') reply.header(name, value)
  })
  if (!response.body) return reply.send()
  if (streamed && acceptsStream) return reply.send(Readable.fromWeb(response.body as NodeReadableStream))
  if (streamed) {
    const messages = sseMessages(await response.text())
    return reply.header('content-type', 'application/json').send(messages.at(-1) ?? null)
  }
  return reply.send(Buffer.from(await response.arrayBuffer()))
}

export function registerMcpRoutes(
  app: FastifyInstance,
  ctx: AppContext,
  tokens: McpSessionTokens,
  tools: readonly McpTool[] = PORTED_TOOLS,
  services: McpServices = {},
): SoleraMcp {
  const mcp = new SoleraMcp(ctx, app.log, tools, services)
  mcp.start()
  app.addHook('onClose', async () => mcp.stop())
  tokens.onRevoke((grantIds) => {
    for (const id of grantIds) mcp.relay.closeOwner(sessionOwner(id))
  })

  // La spec demande de valider `Origin` : un CLI n'en envoie pas, une page web en
  // envoie un, et seule une page de la machine passe.
  const onRequest = localhostOriginValidation()
  for (const method of ['POST', 'GET', 'DELETE'] as const) {
    app.route({ method, url: MCP_ENDPOINT_PATH, onRequest, handler: (request, reply) => serve(mcp, request, reply) })
  }
  return mcp
}
