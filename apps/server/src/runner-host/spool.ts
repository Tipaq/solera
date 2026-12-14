import type { RunnerEvent } from '@solera/protocol'

export interface SpoolEntry {
  seq: number
  conversationId: string
  event: RunnerEvent
}

/**
 * Les événements de l'hôte qui n'ont pas encore été acquittés, numérotés par une
 * séquence propre à l'hôte (ADR 0006). Coupé du serveur, l'hôte continue d'y écrire ;
 * à la reconnexion, il renvoie tout ce qui suit la dernière séquence écrite au journal.
 */
export interface Spool {
  /** Ajoute un événement et rend sa séquence. */
  append(conversationId: string, event: RunnerEvent): number
  /** Oublie tout ce qui va jusqu'à `seq` compris : c'est au journal. */
  ack(seq: number): void
  /** Ce qui reste à envoyer après `seq`, dans l'ordre. */
  after(seq: number): SpoolEntry[]
  /** Événements en attente d'acquittement. */
  readonly size: number
}

/** Le spool en mémoire, pour les tests et en attendant celui sur disque (#639). */
export class MemorySpool implements Spool {
  private entries: SpoolEntry[] = []
  private seq = 0

  append(conversationId: string, event: RunnerEvent): number {
    this.seq += 1
    this.entries.push({ seq: this.seq, conversationId, event })
    return this.seq
  }

  ack(seq: number): void {
    if (this.entries.length === 0 || (this.entries[0] as SpoolEntry).seq > seq) return
    this.entries = this.entries.filter((entry) => entry.seq > seq)
  }

  after(seq: number): SpoolEntry[] {
    return this.entries.filter((entry) => entry.seq > seq)
  }

  get size(): number {
    return this.entries.length
  }
}
