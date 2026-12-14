import { createServer, type Server } from 'node:http'
import { CONTENT_TYPE, type MetricRegistry } from './prometheus.js'
import { registry as serverRegistry } from './registry.js'

/**
 * Le port des métriques (#419) : `GET /metrics` au format Prometheus, et rien d'autre.
 *
 * À part du port de l'interface pour deux raisons. Sans authentification, ce que les
 * métriques disent (noms de pods, nombre de sessions) ne doit pas sortir par l'ingress ;
 * un port à part, que l'ingress ne connaît pas et que la NetworkPolicy n'ouvre qu'au
 * collecteur, le garantit sans jeton à distribuer. Et un scrape ne passe ni par les
 * hooks d'authentification ni par la compression de l'application.
 */
export async function listenForMetrics(host: string, port: number, registry: MetricRegistry = serverRegistry): Promise<Server> {
  const server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0]
    if (req.method !== 'GET' || path !== '/metrics') {
      res.writeHead(404, { 'content-type': 'text/plain' })
      res.end('This port only serves GET /metrics.\n')
      return
    }
    registry.render().then(
      (body) => {
        res.writeHead(200, { 'content-type': CONTENT_TYPE })
        res.end(body)
      },
      (err: unknown) => {
        res.writeHead(500, { 'content-type': 'text/plain' })
        res.end(`metrics unavailable: ${err instanceof Error ? err.message : String(err)}\n`)
      },
    )
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen({ host, port }, () => {
      server.off('error', reject)
      resolve()
    })
  })
  return server
}
