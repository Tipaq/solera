import { EventEmitter } from 'node:events'
import type { onResponseAsyncHookHandler } from 'fastify'
import type { SessionActivity } from '@solera/protocol'
import type { StatusBroadcast } from '../sessions/session-manager.js'

/**
 * Ce que le serveur signale aux onglets ouverts, par le hub WebSocket (`ws/hub.ts`).
 *
 * - `status` : le statut d'une session a changé.
 * - `lists` : une liste qu'affiche la sidebar ou le board a changé (une conversation
 *   créée, rangée, supprimée ; un projet, une tâche planifiée, une action). Avec
 *   `conversationId`, seuls les onglets qui peuvent lire ce fil relisent ; sans, tous.
 * - `awaiting` : les demandes qui attendent une personne ont changé. `userIds` nomme
 *   les comptes concernés ; null, tous.
 * - `title` : un fil a reçu un titre.
 * - `activity` : ce qu'une session fait en ce moment a changé (`sessions/live-activity.ts`).
 *
 * Chaque changement s'émet là où il a lieu, route ou daemon, et nulle part ailleurs :
 * il n'y a pas de liste de routes à tenir à jour, qu'un renommage viderait sans bruit.
 */
export interface ServerEvents {
  status: [StatusBroadcast]
  lists: [{ conversationId?: string }]
  awaiting: [{ userIds: readonly string[] | null }]
  title: [{ conversationId: string; title: string }]
  activity: [{ conversationId: string; activity: SessionActivity | null }]
}

export class ServerBus extends EventEmitter<ServerEvents> {
  constructor() {
    super()
    // Un écouteur par onglet ouvert, et quelques-uns du serveur.
    this.setMaxListeners(200)
  }
}

/**
 * Le crochet d'une route dont le succès change une liste : la relecture part une fois la
 * réponse envoyée, et seulement si elle a réussi. Posé sur la route elle-même
 * (`{ onResponse: listsChanged(bus) }`), là où se lit ce qu'elle change.
 */
export function listsChanged(bus: Pick<ServerBus, 'emit'>): onResponseAsyncHookHandler {
  return async (_request, reply) => {
    if (reply.statusCode < 400) bus.emit('lists', {})
  }
}

/**
 * Le crochet d'une route qui tranche une demande attendant une personne : la section
 * « À décider » des onglets se relit, même sur un refus. Un rangement devenu impossible
 * répond 400 et n'en est pas moins clos ; relire une liste qui n'a pas bougé ne coûte
 * qu'une requête.
 */
export function awaitingSettled(bus: Pick<ServerBus, 'emit'>): onResponseAsyncHookHandler {
  return async () => {
    bus.emit('awaiting', { userIds: null })
  }
}
