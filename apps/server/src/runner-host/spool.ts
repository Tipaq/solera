import { closeSync, ftruncateSync, mkdirSync, openSync, readSync, readdirSync, rmSync, writeSync } from 'node:fs'
import { join } from 'node:path'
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

/** Le spool en mémoire, pour les tests. */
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

/** Où se trouve un événement dans le fichier du spool. */
interface Slot {
  seq: number
  offset: number
  length: number
}

/**
 * Le spool sur disque (#639) : une ligne JSON par événement, dans un fichier propre au
 * process de l'hôte. Seuls les emplacements restent en mémoire, pour qu'une longue
 * coupure du serveur ne gonfle pas l'hôte : les événements d'un agent qui travaille des
 * heures sans serveur attendent sur le disque.
 *
 * Le fichier ne survit pas à l'hôte : ses runners meurent avec lui, et ce qu'ils
 * n'avaient pas fait acquitter n'a plus de conversation vivante où aller. Un hôte qui
 * démarre efface ceux qu'ont laissés des hôtes morts.
 */
export class FileSpool implements Spool {
  private readonly fd: number
  private slots: Slot[] = []
  private end = 0
  private seq = 0

  constructor(
    readonly path: string,
    /** Au-delà, le fichier est réécrit sans ce qui a été acquitté. */
    private readonly compactBytes = 16 * 1024 * 1024,
  ) {
    this.fd = openSync(path, 'w+', 0o600)
  }

  append(conversationId: string, event: RunnerEvent): number {
    this.seq += 1
    const line = Buffer.from(`${JSON.stringify({ seq: this.seq, conversationId, event })}\n`, 'utf8')
    writeSync(this.fd, line, 0, line.length, this.end)
    this.slots.push({ seq: this.seq, offset: this.end, length: line.length })
    this.end += line.length
    return this.seq
  }

  ack(seq: number): void {
    const first = this.slots.findIndex((slot) => slot.seq > seq)
    if (first === 0) return
    this.slots = first < 0 ? [] : this.slots.slice(first)
    if (this.slots.length === 0) {
      ftruncateSync(this.fd, 0)
      this.end = 0
      return
    }
    const start = (this.slots[0] as Slot).offset
    if (this.end > this.compactBytes && start > this.end / 2) this.compact(start)
  }

  /** Ramène ce qui reste en tête du fichier. */
  private compact(start: number): void {
    const rest = Buffer.alloc(this.end - start)
    readSync(this.fd, rest, 0, rest.length, start)
    writeSync(this.fd, rest, 0, rest.length, 0)
    ftruncateSync(this.fd, rest.length)
    this.end = rest.length
    for (const slot of this.slots) slot.offset -= start
  }

  after(seq: number): SpoolEntry[] {
    return this.slots
      .filter((slot) => slot.seq > seq)
      .map((slot) => {
        const line = Buffer.alloc(slot.length)
        readSync(this.fd, line, 0, slot.length, slot.offset)
        return JSON.parse(line.toString('utf8')) as SpoolEntry
      })
  }

  get size(): number {
    return this.slots.length
  }

  private closed = false

  /** Ferme et efface le fichier ; sans effet la deuxième fois. */
  close(): void {
    if (this.closed) return
    this.closed = true
    closeSync(this.fd)
    rmSync(this.path, { force: true })
  }
}

/** Le spool d'un hôte : `<pid>.spool` dans `dir`, après avoir effacé ceux des hôtes morts. */
export function openSpool(dir: string, pid = process.pid): FileSpool {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  for (const name of readdirSync(dir)) {
    const match = /^(\d+)\.spool$/.exec(name)
    if (match && Number(match[1]) !== pid && !alive(Number(match[1]))) rmSync(join(dir, name), { force: true })
  }
  return new FileSpool(join(dir, `${pid}.spool`))
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    // EPERM : il vit, sous un autre compte.
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}
