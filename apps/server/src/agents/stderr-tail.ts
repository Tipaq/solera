/** Ce que la fin de stderr garde : de quoi lire les dernières lignes d'une trace de pile. */
const STDERR_TAIL_CHARS = 4_000

/**
 * La fin de ce qu'un CLI écrit sur stderr, gardée pour expliquer sa mort : « exited
 * with code 1 » seul ne dit pas pourquoi. Une même mémoire pour tous les CLI, qui
 * en tenaient chacun une, ou pas.
 */
export class StderrTail {
  private text = ''

  push(chunk: string): void {
    this.text = (this.text + chunk).slice(-STDERR_TAIL_CHARS)
  }

  reset(): void {
    this.text = ''
  }

  toString(): string {
    return this.text
  }
}
