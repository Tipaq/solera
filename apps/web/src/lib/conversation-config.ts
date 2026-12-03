import { useMemo, useSyncExternalStore } from 'react'
import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { agentConfigSchema, type AgentConfig, type ConversationDto } from '@solera/protocol'
import { api } from './api'
import { queryKeys } from './query-keys'

interface Snapshot {
  chosen: AgentConfig | null
  error: Error | null
}

/** Une file par conversation, conservée si l'utilisateur change de page pendant l'écriture. */
class ConfigWriter {
  private snapshot: Snapshot = { chosen: null, error: null }
  private listeners = new Set<() => void>()
  private pending: Promise<void> | null = null
  private revision = 0

  constructor(private client: QueryClient, private id: string) {}

  getSnapshot = () => this.snapshot
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  private publish(snapshot: Snapshot) {
    this.snapshot = snapshot
    this.listeners.forEach((listener) => listener())
  }

  change = (chosen: AgentConfig) => {
    const revision = ++this.revision
    this.publish({ chosen, error: null })
    // Chaque requête part après la précédente : le dernier choix reste le dernier
    // écrit, même si l'application à chaud du CLI prend plus de temps qu'un clic.
    this.pending = (this.pending ?? Promise.resolve()).then(async () => {
      try {
        await api.patch(`/api/conversations/${this.id}`, { config: chosen })
        if (revision !== this.revision) return
        const key = ['conversation', this.id]
        await this.client.cancelQueries({ queryKey: key })
        if (revision !== this.revision) return
        this.client.setQueryData<ConversationDto>(key, (current) => current ? { ...current, config: chosen } : current)
        this.publish({ chosen: null, error: null })
        void this.client.invalidateQueries({ queryKey: key })
      } catch (error) {
        // Un échec ancien ne remplace pas les choix plus récents déjà dans la file.
        if (revision === this.revision) this.publish({ chosen, error: error instanceof Error ? error : new Error(String(error)) })
      } finally {
        if (revision === this.revision) this.pending = null
      }
    })
  }

  retry = () => { if (this.snapshot.chosen) this.change(this.snapshot.chosen) }

  /**
   * Rend des champs à ce que le fil hérite du compte et du projet (#120) : la marque
   * « changé dans ce fil » qu'on retire d'un clic. Dans la même file que les choix, pour
   * qu'un retrait ne passe pas devant un choix fait juste avant.
   */
  reset = (fields: string[]) => {
    if (fields.length === 0) return
    const revision = ++this.revision
    this.publish({ chosen: null, error: null })
    this.pending = (this.pending ?? Promise.resolve()).then(async () => {
      try {
        await api.patch(`/api/conversations/${this.id}`, { overrides: { unset: fields } })
        await this.client.invalidateQueries({ queryKey: queryKeys.conversation.one(this.id) })
      } catch (error) {
        if (revision === this.revision) this.publish({ chosen: null, error: error instanceof Error ? error : new Error(String(error)) })
      } finally {
        if (revision === this.revision) this.pending = null
      }
    })
  }

  /** Un message attend les réglages choisis, y compris ceux ajoutés pendant l'attente. */
  flush = async () => {
    while (this.pending) await this.pending
    if (this.snapshot.error) throw this.snapshot.error
  }
}

const writers = new WeakMap<QueryClient, Map<string, ConfigWriter>>()

export function useConversationConfig(conversation: ConversationDto | undefined) {
  const client = useQueryClient()
  const id = conversation?.id ?? ''
  const writer = useMemo(() => {
    let byId = writers.get(client)
    if (!byId) { byId = new Map(); writers.set(client, byId) }
    let entry = byId.get(id)
    if (!entry) { entry = new ConfigWriter(client, id); byId.set(id, entry) }
    return entry
  }, [client, id])
  const snapshot = useSyncExternalStore(writer.subscribe, writer.getSnapshot)
  const stored = useMemo(() => conversation ? agentConfigSchema.parse(conversation.config) : null, [conversation])

  // Les champs que ce fil change à son héritage. Vide pendant qu'un choix s'écrit : le
  // serveur dira, à la relecture, s'il diffère vraiment de ce qui est hérité.
  const overrides = useMemo(() => Object.keys(conversation?.configOverrides ?? {}), [conversation])

  return {
    config: snapshot.chosen ?? stored,
    overrides,
    error: snapshot.error,
    change: writer.change,
    reset: writer.reset,
    retry: writer.retry,
    flush: writer.flush,
  }
}
