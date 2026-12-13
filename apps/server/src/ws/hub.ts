import type { FastifyInstance } from 'fastify'
import type { WebSocket } from 'ws'
import {
  CATCHUP_THRESHOLD,
  HEARTBEAT_INTERVAL_MS,
  clientMessageSchema,
  type ServerMessage,
  type SessionActivity,
  type WorkspaceScopeKind,
} from '@solera/protocol'
import type { EventLog } from '../events/event-log.js'
import type { Notifications } from '../notifications/dispatcher.js'
import type { SessionManager, StatusBroadcast } from '../sessions/session-manager.js'
import type { AppContext } from '../http/context.js'
import { canReadConversation } from '../conversations/scope.js'
import { readConversationState } from '../conversations/state.js'
import { watchDirectory } from '../tree-watch.js'
import { resolveInside, WORKSPACE_OF } from '../workspace.js'

const NOT_FOUND: Record<WorkspaceScopeKind, { code: string; message: string }> = {
  conversation: { code: 'conversation_not_found', message: 'Conversation not found.' },
  project: { code: 'project_not_found', message: 'Project not found.' },
  worktree: { code: 'worktree_not_found', message: 'Worktree not found.' },
}

/**
 * Un socket par onglet, multiplexé sur plusieurs conversations : la sidebar suit les
 * statuts pendant que la vue principale suit un fil.
 *
 * Le socket ne fait que diffuser un journal déjà persisté (invariant I1). Sa chute
 * n'interrompt rien et ne perd rien : le client se réabonne avec son curseur.
 */
class Connection {
  private readonly subscriptions = new Map<string, () => void>()
  /** Par conversation, la veille disque de chaque dossier déplié chez ce client. */
  private readonly treeWatches = new Map<string, Map<string, () => void>>()
  private alive = true

  constructor(
    private readonly socket: WebSocket,
    private readonly userId: string,
    private readonly ctx: AppContext,
    private readonly log: EventLog,
    private readonly sessions: SessionManager,
  ) {}

  send(message: ServerMessage): void {
    if (this.socket.readyState !== this.socket.OPEN) return
    this.socket.send(JSON.stringify(message))
  }

  subscribe(conversationId: string, afterSeq: number, bodies = false): void {
    if (!canReadConversation(this.ctx, conversationId, this.userId)) {
      this.send({ t: 'error', code: 'conversation_not_found', message: 'Conversation not found.' })
      return
    }

    this.unsubscribe(conversationId)

    // Rattrapage avant abonnement : les événements produits pendant la coupure sont
    // relus depuis la base, puis le flux temps réel prend le relais.
    const missed = bodies
      ? this.log.readWithBodies(conversationId, afterSeq, CATCHUP_THRESHOLD + 1)
      : this.log.read(conversationId, afterSeq, CATCHUP_THRESHOLD + 1)
    if (missed.length > CATCHUP_THRESHOLD) {
      // Trop de retard pour le socket : le client rechargera par la route REST paginée.
      const last = missed[missed.length - 1]
      this.send({
        t: 'catchup',
        conversationId,
        fromSeq: afterSeq,
        toSeq: last ? last.seq : afterSeq,
      })
    } else {
      for (const entry of missed) {
        this.send({
          t: 'event',
          conversationId,
          seq: entry.seq,
          ts: entry.ts,
          event: entry.event,
        })
      }
    }

    // Instantané de statut : sans lui, un client qui s'abonne après le dernier
    // changement resterait sur l'état qu'il avait au chargement. La sidebar n'a pas
    // de journal à replier, elle ne peut pas le déduire elle-même.
    this.sendStatus(conversationId)

    const unsubscribe = this.log.subscribe(conversationId, (entry) => {
      this.send({
        t: 'event',
        conversationId,
        seq: entry.seq,
        ts: entry.ts,
        event: bodies ? this.log.withBodies(entry).event : entry.event,
      })
    })
    this.subscriptions.set(conversationId, unsubscribe)
  }

  sendStatus(conversationId: string): void {
    const state = readConversationState(this.ctx, conversationId)
    if (!state) return
    this.send({
      t: 'status',
      conversationId,
      status: state.status,
      warm: this.sessions.isWarm(conversationId),
      background: this.sessions.backgroundCount(conversationId),
      loops: this.sessions.loopCount(conversationId),
      appliedConfig: this.sessions.appliedConfig(conversationId),
      lastNotableSeq: state.lastNotableSeq,
      metrics: state.metrics,
    })
  }

  /**
   * Statut de chaque session vivante que ce compte peut lire, à l'ouverture du socket.
   *
   * Le client vide ses statuts à chaque reconnexion, ce qui a été poussé avant la
   * coupure ne faisant plus foi, et retombe sur la liste REST. Celle-ci ne connaît ni
   * les travaux de fond ni les boucles, qui n'existent que dans le process : sans cet
   * instantané, leurs pastilles disparaissaient jusqu'au prochain changement de statut.
   * Les conversations froides n'ont rien de plus que ce que la liste dit déjà.
   */
  sendLiveStatuses(): void {
    for (const conversationId of this.sessions.warmConversationIds()) {
      if (!canReadConversation(this.ctx, conversationId, this.userId)) continue
      this.sendStatus(conversationId)
      const activity = this.sessions.liveActivity.current(conversationId)
      if (activity) this.send({ t: 'activity', conversationId, activity })
    }
  }

  /** Vrai si cette connexion appartient au compte et suit cette conversation. */
  watches(conversationId: string, userId: string): boolean {
    return this.userId === userId && this.subscriptions.has(conversationId)
  }

  /**
   * Visible, et l'abonnement push de son appareil, tels que l'onglet les déclare. Faux
   * jusqu'à la première déclaration : un onglet qui ne dit rien compte comme absent, et
   * son appareil reçoit donc la notification système plutôt que rien.
   */
  private visible = false
  private endpoint: string | null = null

  setPresence(visible: boolean, endpoint: string | null): void {
    this.visible = visible
    this.endpoint = endpoint
  }

  isVisibleFor(userId: string): boolean {
    return this.visible && this.userId === userId
  }

  visibleEndpoint(userId: string): string | null {
    return this.isVisibleFor(userId) ? this.endpoint : null
  }

  unsubscribe(conversationId: string): void {
    this.subscriptions.get(conversationId)?.()
    this.subscriptions.delete(conversationId)
  }

  /**
   * Aligne les veilles disque de cette conversation sur les dossiers déclarés.
   *
   * Indépendant de l'abonnement au journal : le panneau latéral lit l'arborescence
   * d'une conversation dont aucune session ne tourne. Le droit de lecture est revérifié
   * à chaque déclaration, comme pour le statut, plutôt que retenu du premier appel.
   */
  watchTree(scope: WorkspaceScopeKind, id: string, paths: string[]): void {
    // Les trois portées partagent la même table : leurs identifiants ne peuvent pas se
    // confondre, mais la clé le dit quand même.
    const key = `${scope}:${id}`
    const current = this.treeWatches.get(key) ?? new Map<string, () => void>()

    let cwd: string | null = null
    if (paths.length > 0) {
      try {
        cwd = WORKSPACE_OF[scope](this.ctx.db, id, this.userId)
      } catch {
        this.send({ t: 'error', ...NOT_FOUND[scope] })
      }
    }

    const wanted = new Set(cwd === null ? [] : paths)

    for (const [path, stop] of current) {
      if (wanted.has(path)) continue
      stop()
      current.delete(path)
    }

    try {
      for (const path of wanted) {
        if (current.has(path) || cwd === null) continue
        const absolute = resolveInside(cwd, path)
        current.set(
          path,
          watchDirectory(absolute, () => this.send({ t: 'tree-changed', scope, id, path })),
        )
      }
    } catch {
      // `resolveInside` refuse un chemin qui sort du répertoire de travail. Le client ne
      // propose que des chemins qu'il tient du serveur : arriver ici est un défaut, et
      // les veilles déjà posées restent valides.
      this.send({
        t: 'error',
        code: 'path_outside_workspace',
        message: 'Path is outside the working directory.',
      })
    }

    if (current.size > 0) this.treeWatches.set(key, current)
    else this.treeWatches.delete(key)
  }

  /**
   * Le statut part pour toute conversation lisible, pas seulement pour le fil abonné :
   * la sidebar suit des lignes qu'elle n'a pas ouvertes, et sans ça leur point « en
   * cours » ne bougeait qu'au rechargement de la page.
   *
   * Le contrôle d'accès est refait à chaque poussée plutôt que porté par un abonnement :
   * les changements de statut se comptent en quelques-uns par tour, la lecture est
   * locale, et rien ne peut alors dériver d'un partage révoqué entre-temps.
   */
  notifyStatus(update: StatusBroadcast): void {
    if (
      !this.subscriptions.has(update.conversationId) &&
      !canReadConversation(this.ctx, update.conversationId, this.userId)
    ) {
      return
    }
    this.send({ t: 'status', ...update })
  }

  /**
   * Même portée et même contrôle que le statut : les lignes de carte suivent des fils non
   * ouverts. Plus fréquent que lui (une poussée par seconde au plus par session qui
   * travaille, pour chaque onglet), le contrôle reste une lecture SQLite locale par
   * poussée ; à mettre en cache s'il venait à peser.
   */
  notifyActivity(conversationId: string, activity: SessionActivity | null): void {
    if (!this.subscriptions.has(conversationId) && !canReadConversation(this.ctx, conversationId, this.userId)) return
    this.send({ t: 'activity', conversationId, activity })
  }

  notifyTitle(conversationId: string, title: string): void {
    if (this.subscriptions.has(conversationId)) {
      this.send({ t: 'title', conversationId, title })
      return
    }
    // Les autres onglets n'ont que la ligne de la sidebar, restée sur le titre
    // provisoire : c'est la liste qu'ils doivent relire.
    if (canReadConversation(this.ctx, conversationId, this.userId)) this.notifyListsChanged()
  }

  /**
   * `conversationId` donné, la relecture n'est demandée qu'aux onglets qui ont le droit
   * de voir ce fil : un signal venu du daemon porte sur un fil précis, là où celui d'une
   * route a déjà traversé l'authentification de son appelant.
   */
  notifyListsChanged(conversationId?: string): void {
    if (conversationId && !canReadConversation(this.ctx, conversationId, this.userId)) return
    this.send({ t: 'lists-changed' })
  }

  /** Les demandes qui attendent ce compte ont changé. */
  notifyAwaiting(userIds: readonly string[] | null): void {
    if (userIds && !userIds.includes(this.userId)) return
    this.send({ t: 'awaiting-changed' })
  }

  markAlive(): void {
    this.alive = true
  }

  /**
   * Retourne false si rien n'est arrivé depuis le battement précédent. Un ping WebSocket
   * est envoyé au passage : un client qui n'émet pas de ping applicatif reste détecté.
   */
  checkAlive(): boolean {
    if (!this.alive) return false
    this.alive = false
    if (this.socket.readyState === this.socket.OPEN) this.socket.ping()
    return true
  }

  close(): void {
    for (const unsubscribe of this.subscriptions.values()) unsubscribe()
    this.subscriptions.clear()
    for (const watches of this.treeWatches.values()) {
      for (const stop of watches.values()) stop()
    }
    this.treeWatches.clear()
  }

  /** Socket mort et non refermé (mise en veille mobile) : on coupe sans attendre. */
  terminate(): void {
    this.close()
    this.socket.terminate()
  }
}

export async function registerWebSocketHub(
  app: FastifyInstance,
  ctx: AppContext,
  log: EventLog,
  sessions: SessionManager,
  notifications: Notifications,
): Promise<void> {
  const { default: websocket } = await import('@fastify/websocket')
  await app.register(websocket)

  const connections = new Set<Connection>()

  // Le hub est seul à savoir quels onglets sont visibles et ce qu'ils regardent : c'est
  // ce qui décide entre un toast, une notification système, ou rien. Un onglet abonné
  // à un fil mais caché ne compte pas : il ne voit pas ce qui s'y passe.
  notifications.setPresence({
    visibleEndpoints: (userId) => {
      const endpoints = new Set<string>()
      for (const connection of connections) {
        const endpoint = connection.visibleEndpoint(userId)
        if (endpoint) endpoints.add(endpoint)
      }
      return endpoints
    },
    watchesVisibly: (conversationId, userId) =>
      [...connections].some(
        (connection) => connection.isVisibleFor(userId) && connection.watches(conversationId, userId),
      ),
    toast: (userId, notification) => {
      for (const connection of connections) {
        if (connection.isVisibleFor(userId)) connection.send({ t: 'notify', notification })
      }
    },
  })

  sessions.statusBus.on('status', (update) => {
    for (const connection of connections) connection.notifyStatus(update)
  })

  // Une liste a changé, par une route ou par le daemon : une conversation créée ou rangée,
  // un projet, une tâche planifiée, une action. Tous les onglets relisent, ou seulement
  // ceux qui peuvent lire le fil nommé. Le curseur de lecture n'émet pas : il avance
  // toutes les deux secondes pendant un tour, et chaque onglet relirait à ce rythme.
  sessions.statusBus.on('lists', ({ conversationId }) => {
    for (const connection of connections) connection.notifyListsChanged(conversationId)
  })

  // Une demande qui attend une personne a été déposée ou close : décision, rangement.
  sessions.statusBus.on('awaiting', ({ userIds }) => {
    for (const connection of connections) connection.notifyAwaiting(userIds)
  })

  sessions.statusBus.on('activity', ({ conversationId, activity }) => {
    for (const connection of connections) connection.notifyActivity(conversationId, activity)
  })

  sessions.statusBus.on('title', ({ conversationId, title }) => {
    for (const connection of connections) connection.notifyTitle(conversationId, title)
  })

  app.get('/api/ws', { websocket: true }, (socket, request) => {
    // Le hook d'authentification a déjà résolu la session à partir du cookie.
    const user = request.user
    if (!user) {
      socket.close(4401, 'unauthorized')
      return
    }

    const connection = new Connection(socket, user.id, ctx, log, sessions)
    connections.add(connection)
    connection.sendLiveStatuses()

    socket.on('message', (raw: Buffer) => {
      let parsed
      try {
        parsed = clientMessageSchema.parse(JSON.parse(raw.toString()))
      } catch {
        connection.send({ t: 'error', code: 'bad_message', message: 'Unreadable message.' })
        return
      }

      connection.markAlive()
      switch (parsed.t) {
        case 'subscribe':
          connection.subscribe(parsed.conversationId, parsed.afterSeq, parsed.bodies === 1)
          return
        case 'unsubscribe':
          connection.unsubscribe(parsed.conversationId)
          return
        case 'watch-tree':
          connection.watchTree(parsed.scope, parsed.id, parsed.paths)
          return
        case 'ping':
          connection.send({ t: 'pong' })
          return
        case 'presence':
          connection.setPresence(parsed.visible, parsed.endpoint)
          return
      }
    })

    socket.on('pong', () => connection.markAlive())

    socket.on('close', () => {
      connection.close()
      connections.delete(connection)
    })
  })

  // Sur mobile, un socket tué par la mise en veille reste ouvert côté serveur sans
  // jamais se fermer proprement. Le battement les élimine au lieu de les accumuler.
  const heartbeat = setInterval(() => {
    for (const connection of connections) {
      if (!connection.checkAlive()) {
        connection.terminate()
        connections.delete(connection)
      }
    }
  }, HEARTBEAT_INTERVAL_MS * 2)
  heartbeat.unref()

  app.addHook('onClose', async () => {
    clearInterval(heartbeat)
    for (const connection of connections) connection.close()
    connections.clear()
  })
}
