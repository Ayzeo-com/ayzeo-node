/** A short outage or a few events for another host are normal and no reason to warn. */
const MIN_FAILED_BATCHES = 3
const MIN_UNCOUNTED_EVENTS = 20

export interface HealthTiming {
  /** How long sending has to fail before a warning. */
  warnAfterMs: number
  /** The shortest time between two warnings of the same kind. */
  warnEveryMs: number
}

/**
 * Notices when events do not arrive or do not count, and says so once in a while. Without it a
 * mistake in the setup looks the same as a site that no bot visits.
 */
export class Health {
  private failedBatches = 0
  /** Times come from a clock that never jumps, unlike the time of day. */
  private failingSince = 0
  private uncounted = 0
  private hasCounted = false
  private readonly warnedAt = new Map<string, number>()

  constructor(
    private readonly timing: HealthTiming,
    private readonly warn: (message: string) => void,
  ) {}

  /** False once Ayzeo has counted an event: from then on the numbers in an answer do not matter. */
  get needsCounts(): boolean {
    return !this.hasCounted
  }

  /** A batch arrived. The numbers are undefined when the answer did not contain them. */
  delivered(accepted: unknown, dropped: unknown): void {
    this.failedBatches = 0
    if (this.hasCounted) return
    if (typeof accepted === 'number' && accepted > 0) this.hasCounted = true
    if (accepted !== 0 || typeof dropped !== 'number') return
    this.uncounted += dropped
    if (this.uncounted < MIN_UNCOUNTED_EVENTS) return
    this.warnSometimes(
      'uncounted',
      `Ayzeo received ${this.uncounted} events from this app and counted none of them. ` +
        'Check that the site belongs to the Ayzeo project of the ingest key, that the app sees the ' +
        'public host name (behind a proxy, see "trust proxy" in the README), and that the clock of ' +
        'this server is right.',
    )
  }

  /** A batch is lost. The status is undefined when there was no answer. */
  failed(url: string, status: number | undefined): void {
    const now = performance.now()
    if (this.failedBatches === 0) this.failingSince = now
    this.failedBatches += 1
    const duration = now - this.failingSince
    if (this.failedBatches < MIN_FAILED_BATCHES || duration < this.timing.warnAfterMs) return
    this.warnSometimes(
      'failed',
      `Sending to ${url} has failed for ${Math.round(duration / 60_000)} minutes ` +
        `(${status === undefined ? 'no answer' : `last answer: ${status}`}). The events are lost.`,
    )
  }

  /** Ayzeo asked to wait. The batch is kept, and Ayzeo can be reached. */
  delayed(): void {
    this.failedBatches = 0
  }

  keyRejected(): void {
    this.failedBatches = 0
    this.warnSometimes(
      'key',
      'Ayzeo rejected the ingest key, so reporting is paused for an hour. Check the key.',
    )
  }

  /** The queue has no room for a new event. */
  overflowed(): void {
    this.warnSometimes(
      'overflowed',
      'Events come in faster than Ayzeo accepts them, so some are lost.',
    )
  }

  private warnSometimes(kind: string, message: string): void {
    const now = performance.now()
    const last = this.warnedAt.get(kind)
    if (last !== undefined && now - last < this.timing.warnEveryMs) return
    this.warnedAt.set(kind, now)
    this.warn(message)
  }
}
