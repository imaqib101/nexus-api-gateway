import { describe, it, expect, vi } from "vitest";
import {
  RetryExecutor,
  RetryBudgetExhaustedError,
  withRetry,
  type JitterAlgorithm,
} from "../src/retry";

describe("RetryExecutor", () => {
  it("executes successfully on the first attempt without retrying", async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    const executor = new RetryExecutor({ sleep });

    let attempts = 0;
    const result = await executor.execute(async (attempt) => {
      attempts = attempt;
      return "success";
    });

    expect(result).toBe("success");
    expect(attempts).toBe(1);
    expect(sleep).not.toHaveBeenCalled();
    const stats = executor.getStats();
    expect(stats.totalExecutions).toBe(1);
    expect(stats.retriesAttempted).toBe(0);
    expect(stats.retriesSucceeded).toBe(0);
  });

  it("retries on retryable network error and succeeds on recovery", async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    const onRetry = vi.fn();
    const executor = new RetryExecutor({
      maxRetries: 3,
      initialDelayMs: 50,
      sleep,
      onRetry,
    });

    let attempts = 0;
    const result = await executor.execute(async (attempt) => {
      attempts = attempt;
      if (attempt < 3) {
        const err = new Error("Connection reset");
        (err as unknown as { code: string }).code = "ECONNRESET";
        throw err;
      }
      return "recovered";
    });

    expect(result).toBe("recovered");
    expect(attempts).toBe(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(onRetry).toHaveBeenCalledTimes(2);

    const stats = executor.getStats();
    expect(stats.totalExecutions).toBe(3);
    expect(stats.retriesAttempted).toBe(2);
    expect(stats.retriesSucceeded).toBe(1);
    expect(stats.retriesExhausted).toBe(0);
  });

  it("does not retry non-retryable errors and throws immediately", async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    const executor = new RetryExecutor({ maxRetries: 3, sleep });

    let attempts = 0;
    await expect(
      executor.execute(async (attempt) => {
        attempts = attempt;
        const err = new Error("Bad Request");
        (err as unknown as { statusCode: number }).statusCode = 400;
        throw err;
      })
    ).rejects.toThrow("Bad Request");

    expect(attempts).toBe(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(executor.getStats().retriesAttempted).toBe(0);
  });

  it("retries on retryable HTTP status codes like 503 and 502", async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    const executor = new RetryExecutor({ maxRetries: 2, sleep });

    let attempts = 0;
    const result = await executor.execute(async (attempt) => {
      attempts = attempt;
      if (attempt === 1) {
        const err = new Error("Service Unavailable");
        (err as unknown as { statusCode: number }).statusCode = 503;
        throw err;
      }
      return "service-ok";
    });

    expect(result).toBe("service-ok");
    expect(attempts).toBe(2);
    expect(executor.getStats().retriesSucceeded).toBe(1);
  });

  it("supports custom error and status code predicate functions", async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    const executor = new RetryExecutor({
      maxRetries: 2,
      retryableStatusCodes: (code) => code === 429,
      retryableErrors: (err) => (err as Error).message.includes("CUSTOM_RETRY"),
      sleep,
    });

    let attempts = 0;
    const result = await executor.execute(async (attempt) => {
      attempts = attempt;
      if (attempt === 1) {
        throw new Error("Trigger CUSTOM_RETRY now");
      }
      return "ok";
    });

    expect(result).toBe("ok");
    expect(attempts).toBe(2);
  });

  it("exhausts maxRetries and throws final error with stats updated", async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    const executor = new RetryExecutor({ maxRetries: 2, sleep });

    let attempts = 0;
    await expect(
      executor.execute(async (attempt) => {
        attempts = attempt;
        const err = new Error("Upstream timeout");
        (err as unknown as { code: string }).code = "ETIMEDOUT";
        throw err;
      })
    ).rejects.toThrow("Upstream timeout");

    expect(attempts).toBe(3); // 1 initial + 2 retries
    const stats = executor.getStats();
    expect(stats.retriesAttempted).toBe(2);
    expect(stats.retriesExhausted).toBe(1);
  });

  it("calculates exponential backoff capped at maxDelayMs and handles jitter modes", () => {
    const executor = new RetryExecutor({
      initialDelayMs: 100,
      maxDelayMs: 500,
      backoffMultiplier: 2,
      jitter: "none",
    });

    expect(executor.calculateDelay(1)).toBe(100);
    expect(executor.calculateDelay(2)).toBe(200);
    expect(executor.calculateDelay(3)).toBe(400);
    expect(executor.calculateDelay(4)).toBe(500); // capped at 500

    // Full jitter produces values <= base
    const fullExecutor = new RetryExecutor({
      initialDelayMs: 100,
      jitter: "full",
    });
    const delay = fullExecutor.calculateDelay(2);
    expect(delay).toBeGreaterThanOrEqual(0);
    expect(delay).toBeLessThanOrEqual(200);

    // Equal jitter produces values between base/2 and base
    const equalExecutor = new RetryExecutor({
      initialDelayMs: 100,
      jitter: "equal",
    });
    const eqDelay = equalExecutor.calculateDelay(2);
    expect(eqDelay).toBeGreaterThanOrEqual(100);
    expect(eqDelay).toBeLessThanOrEqual(200);

    // Decorrelated jitter produces valid delay within [initial, max]
    const decorrExecutor = new RetryExecutor({
      initialDelayMs: 50,
      maxDelayMs: 1000,
      jitter: "decorrelated",
    });
    const dDelay = decorrExecutor.calculateDelay(2, 50);
    expect(dDelay).toBeGreaterThanOrEqual(50);
    expect(dDelay).toBeLessThanOrEqual(1000);
  });

  it("enforces retry budget ratio and rejects retries when budget exhausted", async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    // Budget: 0 min tokens, ratio 0.1 (1 retry allowed per 10 requests)
    const executor = new RetryExecutor({
      maxRetries: 3,
      retryBudgetRatio: 0.1,
      retryBudgetMinTokens: 0,
      sleep,
    });

    // 1st request fails and wants to retry, but allowed = floor(1 * 0.1) + 0 = 0.
    await expect(
      executor.execute(async () => {
        const err = new Error("Gateway Timeout");
        (err as unknown as { statusCode: number }).statusCode = 504;
        throw err;
      })
    ).rejects.toThrow(RetryBudgetExhaustedError);

    const stats = executor.getStats();
    expect(stats.budgetRejected).toBe(1);
  });

  it("withRetry convenience wrapper works end to end", async () => {
    let callCount = 0;
    const sleep = vi.fn().mockResolvedValue(undefined);

    const res = await withRetry(
      async (attempt) => {
        callCount = attempt;
        if (attempt === 1) {
          const err = new Error("Connection refused");
          (err as unknown as { code: string }).code = "ECONNREFUSED";
          throw err;
        }
        return "connected";
      },
      { maxRetries: 2, sleep }
    );

    expect(res).toBe("connected");
    expect(callCount).toBe(2);
  });
});
