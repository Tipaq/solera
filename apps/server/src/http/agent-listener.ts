import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import type { FastifyInstance } from 'fastify'
import { RUNNER_CONNECT_PATH } from '@solera/protocol'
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
 * le serveur MCP et la connexion des hôtes de runner, sans les en-têtes de proxy :
 * l'adresse comptée est celle du socket.
 *
 * Les requêtes passent par le routeur de l'application principale : mêmes routes, même
 * authentification. Un seul WebSocket : la connexion des hôtes de runner des pods et des
 * conteneurs (`RUNNER_CONNECT_PATH`, #637), remise à l'application principale comme si
 * elle était arrivée chez elle.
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
  const runners = runnerUpgrade(app)
  // Un WebSocket vers une passerelle reçoit son 426 (#678), pas le 404 des hôtes.
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (served.some((routes) => routes.refuseUpgrade(req, socket))) return
    runners(req, socket, head)
  })
  await listen(server, host, port)
  for (const routes of served) routes.markServed()
  return server
}

/**
 * Le port de la connexion des hôtes de runner des pods (#416) : ce seul WebSocket, rien
 * d'autre, ni MCP ni passerelle de jetons.
 *
 * La NetworkPolicy d'un pod `sealed` ne laisse sortir que vers le proxy de sa session
 * (#412), et le port des agents lui est fermé : son MCP passe par le proxy. Le proxy de
 * srt ne laisse pas passer de WebSocket, et l'hôte du pod porte tous ses processus : il
 * lui faut une voie à lui. Ce port la donne, sans rouvrir le MCP. Ce n'est pas une
 * barrière contre l'agent : le jeton de l'hôte est lisible dans le pod, et un agent
 * scellé peut se connecter comme son hôte. Il n'y gagne que de parler au serveur, sans
 * sortir du réseau (ADR 0006, modèle de menace).
 */
export async function listenForRunners(app: FastifyInstance, host: string, port: number): Promise<Server> {
  const server = createServer((_req: IncomingMessage, res: ServerResponse) => {
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { code: 'not_found', message: `This port only serves the WebSocket ${RUNNER_CONNECT_PATH}.` } }))
  })
  server.on('upgrade', runnerUpgrade(app))
  await listen(server, host, port)
  return server
}

/** La connexion d'un hôte, remise à l'application principale ; tout autre `upgrade` est refusé. */
function runnerUpgrade(app: FastifyInstance): (req: IncomingMessage, socket: Duplex, head: Buffer) => void {
  return (req, socket, head) => {
    const path = (req.url ?? '/').split('?')[0]
    if (path !== RUNNER_CONNECT_PATH) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      return
    }
    for (const header of PROXY_HEADERS) delete req.headers[header]
    // `@fastify/websocket` écoute les `upgrade` du serveur principal et les fait passer
    // par son routeur : la même route, la même authentification par jeton d'hôte.
    app.server.emit('upgrade', req, socket, head)
  }
}

function listen(server: Server, host: string, port: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen({ host, port }, () => {
      server.off('error', reject)
      resolve()
    })
  })
}
