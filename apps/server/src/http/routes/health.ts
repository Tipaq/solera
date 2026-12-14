import { sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import type { Db } from '@solera/db'
import { CURRENT_VERSION } from '../../update/version.js'

const startedAt = Date.now()

/**
 * Peut-on envoyer du trafic à ce serveur ? La sonde readiness du chart, distincte de la
 * liveness (#419).
 *
 * La liveness (`/api/health`) ne dit qu'une chose : le process répond. Elle ne touche à
 * rien d'autre, parce qu'un échec fait redémarrer le pod et que redémarrer ne répare ni
 * une base lente ni un arrêt en cours (#428 : une sonde trop chère a tué le serveur).
 * La readiness, elle, retire seulement le pod du Service : elle peut demander davantage.
 * Elle échoue pendant un arrêt, dès le signal, et quand la base est fermée : un
 * `select 1` ne voit ni une base lente ni un disque plein.
 */
export class Readiness {
  private draining = false

  constructor(private readonly db: Db) {}

  /** L'arrêt a commencé : plus de nouveau trafic. */
  drain(): void {
    this.draining = true
  }

  check(): { ready: true } | { ready: false; reason: 'draining' | 'database' } {
    if (this.draining) return { ready: false, reason: 'draining' }
    try {
      this.db.get(sql`select 1`)
    } catch {
      return { ready: false, reason: 'database' }
    }
    return { ready: true }
  }
}

declare module 'fastify' {
  interface FastifyInstance {
    readiness: Readiness
  }
}

export function registerHealthRoutes(app: FastifyInstance, db: Db): void {
  app.decorate('readiness', new Readiness(db))

  app.get('/api/health', async () => {
    const mem = process.memoryUsage()
    return {
      status: 'ok',
      // Après une mise à jour, le client sonde cette route (publique) pour savoir
      // quand la nouvelle version tourne réellement, pas juste que le port répond.
      version: CURRENT_VERSION,
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      rssMb: Math.round(mem.rss / 1024 / 1024),
      heapUsedMb: Math.round(mem.heapUsed / 1024 / 1024),
    }
  })

  app.get('/api/ready', async (_request, reply) => {
    const state = app.readiness.check()
    if (!state.ready) return reply.code(503).send({ status: 'not_ready', reason: state.reason })
    return { status: 'ready' }
  })
}
