import type { FastifyInstance } from 'fastify'
import type { DesktopActivity, DesktopStopResult } from '@solera/protocol'
import type { SessionManager } from '../../sessions/session-manager.js'
import { requireAdmin } from '../require-user.js'

/**
 * Ce que le processus principal de l'app de bureau demande au serveur avant de quitter
 * (D14), avec la session qu'il a reçue à la poignée de main. Enregistrées seulement sous
 * le profil `desktop`.
 */
export function registerDesktopRoutes(app: FastifyInstance, sessions: SessionManager): void {
  app.get('/api/desktop/activity', async (request): Promise<DesktopActivity> => {
    requireAdmin(request)
    return sessions.activity()
  })

  // « Arrêter » : les runners, les hôtes de runner, puis ce qu'il en reste. Le serveur,
  // lui, s'arrête ensuite par le chemin habituel, quand l'app ferme son entrée standard.
  app.post('/api/desktop/stop-agents', async (request): Promise<DesktopStopResult> => {
    requireAdmin(request)
    return sessions.stopEverything()
  })
}
