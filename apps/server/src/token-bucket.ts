/**
 * Un seau à jetons : `burst` d'un coup, puis `perSecond` en régime. Sert à borner un
 * débit sans file d'attente : ce qui dépasse est refusé, à l'appelant de le compter.
 */
export class TokenBucket {
  private tokens: number
  private refilledAt: number

  constructor(
    private readonly perSecond: number,
    private readonly burst: number,
    private readonly now: () => number = Date.now,
  ) {
    this.tokens = burst
    this.refilledAt = now()
  }

  /** Prend un jeton s'il en reste ; faux sinon. */
  take(): boolean {
    const now = this.now()
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.refilledAt) / 1000) * this.perSecond)
    this.refilledAt = now
    if (this.tokens < 1) return false
    this.tokens -= 1
    return true
  }
}
