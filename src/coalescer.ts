export interface CoalesceOptions {
  /** Maximum number of distinct in-flight keys allowed concurrently (0 = unlimited). */
  maxInFlight?: number;
}

export interface CoalesceResult<T> {
  value: T;
  /** True when this caller joined an already-running in-flight execution. */
  coalesced: boolean;
}

export interface CoalescerStats {
  inFlight: number;
  executed: number;
  coalesced: number;
}

interface InFlightEntry<T> {
  promise: Promise<T>;
  waiters: number;
}

/**
 * Singleflight request coalescer that deduplicates concurrent identical
 * operations (e.g., cache-miss upstream GETs) so only one execution runs
 * while all concurrent callers share its resolved value or rejection.
 */
export class RequestCoalescer {
  private readonly inFlight = new Map<string, InFlightEntry<unknown>>();
  private readonly maxInFlight: number;
  private executedCount = 0;
  private coalescedCount = 0;

  constructor(options: CoalesceOptions = {}) {
    this.maxInFlight = options.maxInFlight ?? 0;
  }

  /**
   * Execute `fn` for `key`, or join an existing in-flight execution for `key`.
   */
  async run<T>(key: string, fn: () => Promise<T>): Promise<CoalesceResult<T>> {
    const existing = this.inFlight.get(key) as InFlightEntry<T> | undefined;
    if (existing) {
      existing.waiters += 1;
      this.coalescedCount += 1;
      const value = await existing.promise;
      return { value, coalesced: true };
    }

    if (this.maxInFlight > 0 && this.inFlight.size >= this.maxInFlight) {
      // Bypass coalescing map when at capacity rather than rejecting valid traffic
      this.executedCount += 1;
      const value = await fn();
      return { value, coalesced: false };
    }

    this.executedCount += 1;
    const entry: InFlightEntry<T> = {
      promise: Promise.resolve() as Promise<T>,
      waiters: 1,
    };
    const promise = (async () => {
      try {
        return await fn();
      } finally {
        if (this.inFlight.get(key) === entry) {
          this.inFlight.delete(key);
        }
      }
    })();

    entry.promise = promise;
    this.inFlight.set(key, entry);

    const value = await promise;
    return { value, coalesced: false };
  }

  /** Check whether a key currently has an in-flight execution. */
  has(key: string): boolean {
    return this.inFlight.has(key);
  }

  /**
   * Detach a key from the in-flight map so subsequent callers start a fresh execution
   * while existing waiters still settle on the original promise.
   */
  forget(key: string): boolean {
    return this.inFlight.delete(key);
  }

  /** Snapshot of coalescer activity metrics. */
  stats(): CoalescerStats {
    return {
      inFlight: this.inFlight.size,
      executed: this.executedCount,
      coalesced: this.coalescedCount,
    };
  }
}
