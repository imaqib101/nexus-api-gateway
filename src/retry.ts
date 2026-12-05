export type JitterAlgorithm = "none" | "full" | "equal" | "decorrelated";

export interface RetryPolicyOptions {
  /** Maximum number of retry attempts after the initial execution fails (default: 3). */
  maxRetries?: number;
  /** Initial backoff delay in milliseconds (default: 100). */
  initialDelayMs?: number;
  /** Maximum backoff delay cap in milliseconds (default: 3000). */
  maxDelayMs?: number;
  /** Backoff multiplier factor (default: 2). */
  backoffMultiplier?: number;
  /** Jitter strategy to prevent thundering herds (default: 'full'). */
  jitter?: JitterAlgorithm;
  /** Status codes considered retryable (default: [408, 429, 500, 502, 503, 504]). */
  retryableStatusCodes?: number[] | ((statusCode: number) => boolean);
  /** Error codes considered retryable network faults (default: ['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND']). */
  retryableErrors?: string[] | ((error: unknown) => boolean);
  /**
   * Maximum fraction of total executions that may be retries (e.g. 0.25 = 25% max).
   * Prevents retry storms and cascading failures. Disabled when 0 or undefined.
   */
  retryBudgetRatio?: number;
  /** Base token allowance for retry budget before ratio enforcement kicks in (default: 10). */
  retryBudgetMinTokens?: number;
  /** Callback invoked on each retry attempt before waiting the delay. */
  onRetry?: (attempt: number, delayMs: number, reason: unknown) => void;
  /** Custom sleep implementation (defaults to setTimeout). Useful for tests. */
  sleep?: (ms: number) => Promise<void>;
}

export interface RetryStats {
  totalExecutions: number;
  retriesAttempted: number;
  retriesSucceeded: number;
  retriesExhausted: number;
  budgetRejected: number;
}

export class RetryBudgetExhaustedError extends Error {
  constructor(message = "Retry budget exhausted: retry rejected to prevent cascading failure") {
    super(message);
    this.name = "RetryBudgetExhaustedError";
  }
}

const DEFAULT_RETRYABLE_STATUS_CODES = [408, 429, 500, 502, 503, 504];
const DEFAULT_RETRYABLE_ERRORS = [
  "ECONNRESET",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "EAI_AGAIN",
  "ENOTFOUND",
  "EPIPE",
];

export class RetryExecutor {
  readonly maxRetries: number;
  readonly initialDelayMs: number;
  readonly maxDelayMs: number;
  readonly backoffMultiplier: number;
  readonly jitter: JitterAlgorithm;
  readonly retryableStatusCodes: number[] | ((statusCode: number) => boolean);
  readonly retryableErrors: string[] | ((error: unknown) => boolean);
  readonly retryBudgetRatio: number;
  readonly retryBudgetMinTokens: number;
  readonly onRetry?: (attempt: number, delayMs: number, reason: unknown) => void;
  readonly sleep: (ms: number) => Promise<void>;

  private totalExecutions = 0;
  private retriesAttempted = 0;
  private retriesSucceeded = 0;
  private retriesExhausted = 0;
  private budgetRejected = 0;

  constructor(options: RetryPolicyOptions = {}) {
    this.maxRetries = options.maxRetries ?? 3;
    this.initialDelayMs = options.initialDelayMs ?? 100;
    this.maxDelayMs = options.maxDelayMs ?? 3000;
    this.backoffMultiplier = options.backoffMultiplier ?? 2;
    this.jitter = options.jitter ?? "full";
    this.retryableStatusCodes = options.retryableStatusCodes ?? DEFAULT_RETRYABLE_STATUS_CODES;
    this.retryableErrors = options.retryableErrors ?? DEFAULT_RETRYABLE_ERRORS;
    this.retryBudgetRatio = options.retryBudgetRatio ?? 0;
    this.retryBudgetMinTokens = options.retryBudgetMinTokens ?? 10;
    this.onRetry = options.onRetry;
    this.sleep =
      options.sleep ??
      ((ms: number) =>
        new Promise((resolve) => {
          setTimeout(resolve, ms);
        }));
  }

  isErrorRetryable(err: unknown): boolean {
    if (!err) return false;

    // Check status codes if present on error object
    const status =
      (err as { statusCode?: number; status?: number }).statusCode ??
      (err as { status?: number }).status;
    if (typeof status === "number") {
      if (typeof this.retryableStatusCodes === "function") {
        if (this.retryableStatusCodes(status)) return true;
      } else if (this.retryableStatusCodes.includes(status)) {
        return true;
      }
    }

    // Check error codes / network error names
    if (typeof this.retryableErrors === "function") {
      return this.retryableErrors(err);
    }

    const code = (err as { code?: string; errno?: string }).code;
    if (typeof code === "string" && this.retryableErrors.includes(code)) {
      return true;
    }

    if (err instanceof Error) {
      if (this.retryableErrors.includes(err.name)) {
        return true;
      }
      for (const known of this.retryableErrors) {
        if (err.message.includes(known)) {
          return true;
        }
      }
    }

    return false;
  }

  calculateDelay(attempt: number, prevDelay?: number): number {
    const base = Math.min(
      this.maxDelayMs,
      Math.floor(this.initialDelayMs * Math.pow(this.backoffMultiplier, attempt - 1))
    );

    switch (this.jitter) {
      case "none":
        return base;
      case "full":
        return Math.floor(Math.random() * base);
      case "equal":
        return Math.floor(base / 2 + Math.random() * (base / 2));
      case "decorrelated": {
        const prev = prevDelay ?? this.initialDelayMs;
        const rand = Math.floor(Math.random() * (prev * 3));
        return Math.min(this.maxDelayMs, Math.max(this.initialDelayMs, rand));
      }
      default:
        return base;
    }
  }

  canRetry(): boolean {
    if (this.retryBudgetRatio <= 0) return true;
    const allowed =
      Math.floor(this.totalExecutions * this.retryBudgetRatio) + this.retryBudgetMinTokens;
    return this.retriesAttempted < allowed;
  }

  async execute<T>(fn: (attempt: number) => Promise<T>): Promise<T> {
    let attempt = 0;
    let prevDelay = this.initialDelayMs;

    while (true) {
      attempt++;
      this.totalExecutions++;

      try {
        const result = await fn(attempt);
        if (attempt > 1) {
          this.retriesSucceeded++;
        }
        return result;
      } catch (err) {
        if (attempt > this.maxRetries || !this.isErrorRetryable(err)) {
          if (attempt > 1) {
            this.retriesExhausted++;
          }
          throw err;
        }

        if (!this.canRetry()) {
          this.budgetRejected++;
          if (attempt > 1) {
            this.retriesExhausted++;
          }
          throw new RetryBudgetExhaustedError();
        }

        this.retriesAttempted++;
        const delay = this.calculateDelay(attempt, prevDelay);
        prevDelay = delay;

        this.onRetry?.(attempt, delay, err);
        await this.sleep(delay);
      }
    }
  }

  getStats(): RetryStats {
    return {
      totalExecutions: this.totalExecutions,
      retriesAttempted: this.retriesAttempted,
      retriesSucceeded: this.retriesSucceeded,
      retriesExhausted: this.retriesExhausted,
      budgetRejected: this.budgetRejected,
    };
  }

  resetStats(): void {
    this.totalExecutions = 0;
    this.retriesAttempted = 0;
    this.retriesSucceeded = 0;
    this.retriesExhausted = 0;
    this.budgetRejected = 0;
  }
}

export async function withRetry<T>(
  fn: (attempt: number) => Promise<T>,
  options?: RetryPolicyOptions
): Promise<T> {
  const executor = new RetryExecutor(options);
  return executor.execute(fn);
}
