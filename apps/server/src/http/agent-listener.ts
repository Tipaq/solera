import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { FastifyInstance } from 'fastify'
import { MCP_ENDPOINT_PATH } from '../agents/mcp-builtin.js'
import type { CredentialRoutes } from '../environments/confined/egress/routes.js'

/** Les en-têtes qu'un proxy pose, et qu'un agent n'a jamais à poser (#716). */
const PROXY_HEADERS = ['forwarded', 'x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host', 'x-forwarded-port'] as const

/**
 * Le port des agents : celui que les pods de projet et de session joignent, à côté du
 * port de l'interface (#716).
 *
 * Dans le cluster, ces pods partagent la plage d'adresses de l'ingress, que
 * `trustedProxies` croit : sur le port de l'interface, ils pourraient écrire leur
 * propre `X-Forwarded-For` et contourner la limite de connexions. Une NetworkPolicy ne
 * filtre pas par chemin, d'où un port à part, qu'elle ouvre à eux seuls. Il ne sert que
 * le serveur MCP, et sans les en-têtes de proxy : l'adresse comptée est celle du socket.
 *
 * Les requêtes passent par le routeur de l'application principale : mêmes routes, même
 * authentification. Pas de WebSocket ici : le MCP est en HTTP.
 *
 * Il sert aussi les passerelles de jetons des pods de session (D12, #737), et celles des
 * conteneurs de Docker quand `server.agentUrl` vise ce port (#739) : relayées telles
 * quelles vers l'API du CLI, hors du routeur.
 */
export async function listenForAgents(
  app: FastifyInstance,
  host: string,
  port: number,
  credentials: ReadonlyArray<CredentialRoutes | null | undefined> = [],
): Promise<Server> {
  const served = credentials.filter((routes): routes is CredentialRoutes => !!routes)
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (served.some((routes) => routes.handle(req, res))) return
    const path = (req.url ?? '/').split('?')[0]
    if (path !== MCP_ENDPOINT_PATH) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { code: 'not_found', message: `This port only serves ${MCP_ENDPOINT_PATH}.` } }))
      return
    }
    for (const header of PROXY_HEADERS) delete req.headers[header]
    app.routing(req, res)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen({ host, port }, () => {
      server.off('error', reject)
      resolve()
    })
  })
  for (const routes of served) routes.markServed()
  return server
}
