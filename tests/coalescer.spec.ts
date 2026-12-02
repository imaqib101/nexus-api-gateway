import { describe, it, expect, vi } from "vitest";
import { RequestCoalescer } from "../src/coalescer";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("RequestCoalescer", () => {
  it("coalesces concurrent identical keys into a single execution", async () => {
    const coalescer = new RequestCoalescer();
    const gate = deferred<string>();
    const fn = vi.fn(() => gate.promise);

    const p1 = coalescer.run("GET:/users/42", fn);
    const p2 = coalescer.run("GET:/users/42", fn);
    const p3 = coalescer.run("GET:/users/42", fn);

    expect(fn).toHaveBeenCalledTimes(1);
    expect(coalescer.has("GET:/users/42")).toBe(true);
    expect(coalescer.stats()).toEqual({ inFlight: 1, executed: 1, coalesced: 2 });

    gate.resolve("user-42");
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);

    expect(r1).toEqual({ value: "user-42", coalesced: false });
    expect(r2).toEqual({ value: "user-42", coalesced: true });
    expect(r3).toEqual({ value: "user-42", coalesced: true });
    expect(coalescer.has("GET:/users/42")).toBe(false);
    expect(coalescer.stats().inFlight).toBe(0);
  });

  it("runs distinct keys independently", async () => {
    const coalescer = new RequestCoalescer();
    const fn = vi.fn(async (k: string) => `val:${k}`);

    const [a, b] = await Promise.all([
      coalescer.run("GET:/a", () => fn("a")),
      coalescer.run("GET:/b", () => fn("b")),
    ]);

    expect(fn).toHaveBeenCalledTimes(2);
    expect(a).toEqual({ value: "val:a", coalesced: false });
    expect(b).toEqual({ value: "val:b", coalesced: false });
    expect(coalescer.stats()).toEqual({ inFlight: 0, executed: 2, coalesced: 0 });
  });

  it("propagates errors to all waiters and cleans up in-flight state", async () => {
    const coalescer = new RequestCoalescer();
    const gate = deferred<string>();
    const fn = vi.fn(() => gate.promise);

    const p1 = coalescer.run("GET:/fail", fn);
    const p2 = coalescer.run("GET:/fail", fn);

    gate.reject(new Error("upstream 502"));

    await expect(p1).rejects.toThrow("upstream 502");
    await expect(p2).rejects.toThrow("upstream 502");
    expect(coalescer.has("GET:/fail")).toBe(false);

    // Subsequent call after failure executes fresh
    const r3 = await coalescer.run("GET:/fail", async () => "recovered");
    expect(r3).toEqual({ value: "recovered", coalesced: false });
  });

  it("supports forget() to detach an in-flight key for subsequent callers", async () => {
    const coalescer = new RequestCoalescer();
    const gate1 = deferred<string>();
    const gate2 = deferred<string>();

    const p1 = coalescer.run("GET:/hot", () => gate1.promise);
    expect(coalescer.forget("GET:/hot")).toBe(true);
    expect(coalescer.forget("GET:/hot")).toBe(false);

    const p2 = coalescer.run("GET:/hot", () => gate2.promise);
    gate1.resolve("stale");
    gate2.resolve("fresh");

    expect(await p1).toEqual({ value: "stale", coalesced: false });
    expect(await p2).toEqual({ value: "fresh", coalesced: false });
  });

  it("bypasses coalescing map when maxInFlight capacity is reached", async () => {
    const coalescer = new RequestCoalescer({ maxInFlight: 1 });
    const gate = deferred<string>();

    const p1 = coalescer.run("GET:/k1", () => gate.promise);
    const p2 = coalescer.run("GET:/k2", async () => "v2");

    expect(await p2).toEqual({ value: "v2", coalesced: false });
    expect(coalescer.has("GET:/k2")).toBe(false);

    gate.resolve("v1");
    expect(await p1).toEqual({ value: "v1", coalesced: false });
    expect(coalescer.stats()).toEqual({ inFlight: 0, executed: 2, coalesced: 0 });
  });
});
