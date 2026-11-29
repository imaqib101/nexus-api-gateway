import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NexusGateway } from "../src/gateway";
import { ProxyServer } from "../src/proxy";
import { ResponseCache } from "../src/cache";

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

async function startUpstream(handler: Handler): Promise<{ url: string; server: http.Server }> {
  const server = http.createServer(handler);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

describe("ProxyServer Response Caching", () => {
  const closers: Array<() => Promise<void>> = [];
  let gateway: NexusGateway;

  const track = (server: http.Server) =>
    closers.push(() => new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections?.(); }));

  async function startProxy(opts: Partial<ConstructorParameters<typeof ProxyServer>[0]> = {}) {
    const proxy = new ProxyServer({ gateway, ...opts });
    const addr = await proxy.listen(0, "127.0.0.1");
    closers.push(() => proxy.close());
    return { proxy, base: `http://127.0.0.1:${addr.port}` };
  }

  beforeEach(() => {
    gateway = new NexusGateway();
  });

  afterEach(async () => {
    await Promise.all(closers.splice(0).map((c) => c()));
  });

  it("serves cache MISS on first GET and cache HIT on subsequent GET without calling upstream", async () => {
    let upstreamCallCount = 0;
    const up = await startUpstream((_req, res) => {
      upstreamCallCount++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ count: upstreamCallCount }));
    });
    track(up.server);

    gateway.addRoute({
      pathPrefix: "/api/items",
      targets: [up.url],
      cache: true,
    });

    const { base } = await startProxy({ cache: true });

    // 1st request -> MISS
    const res1 = await fetch(`${base}/api/items`);
    expect(res1.status).toBe(200);
    expect(res1.headers.get("x-cache")).toBe("MISS");
    const data1 = await res1.json();
    expect(data1.count).toBe(1);
    expect(upstreamCallCount).toBe(1);

    // 2nd request -> HIT
    const res2 = await fetch(`${base}/api/items`);
    expect(res2.status).toBe(200);
    expect(res2.headers.get("x-cache")).toBe("HIT");
    expect(res2.headers.get("age")).toBeDefined();
    const data2 = await res2.json();
    expect(data2.count).toBe(1); // Cached response body
    expect(upstreamCallCount).toBe(1); // Upstream was not called again
  });

  it("respects route custom TTL and expires cached response", async () => {
    let callCount = 0;
    const up = await startUpstream((_req, res) => {
      callCount++;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`v${callCount}`);
    });
    track(up.server);

    gateway.addRoute({
      pathPrefix: "/fast-expire",
      targets: [up.url],
      cache: { ttlMs: 50 },
    });

    const { base } = await startProxy({ cache: true });

    const res1 = await fetch(`${base}/fast-expire`);
    expect(await res1.text()).toBe("v1");
    expect(res1.headers.get("x-cache")).toBe("MISS");

    // Immediate hit
    const res2 = await fetch(`${base}/fast-expire`);
    expect(await res2.text()).toBe("v1");
    expect(res2.headers.get("x-cache")).toBe("HIT");

    // Wait for TTL to expire
    await new Promise((r) => setTimeout(r, 70));

    // After expiration -> MISS and fresh response
    const res3 = await fetch(`${base}/fast-expire`);
    expect(await res3.text()).toBe("v2");
    expect(res3.headers.get("x-cache")).toBe("MISS");
  });

  it("never caches non-GET requests (e.g. POST)", async () => {
    let postCount = 0;
    const up = await startUpstream((req, res) => {
      if (req.method === "POST") postCount++;
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, postCount }));
    });
    track(up.server);

    gateway.addRoute({
      pathPrefix: "/posts",
      targets: [up.url],
      cache: true,
    });

    const { base } = await startProxy({ cache: true });

    const r1 = await fetch(`${base}/posts`, { method: "POST", body: "a" });
    expect(r1.status).toBe(201);
    expect(r1.headers.get("x-cache")).toBeNull();

    const r2 = await fetch(`${base}/posts`, { method: "POST", body: "b" });
    expect(r2.status).toBe(201);
    expect(r2.headers.get("x-cache")).toBeNull();
    expect(postCount).toBe(2);
  });

  it("exposes admin endpoints /_nexus/cache and /_nexus/cache/clear", async () => {
    const up = await startUpstream((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("data");
    });
    track(up.server);

    gateway.addRoute({
      pathPrefix: "/cached-data",
      targets: [up.url],
      cache: true,
    });

    const { base } = await startProxy({ cache: true });

    await fetch(`${base}/cached-data`);
    await fetch(`${base}/cached-data`); // 1 miss, 1 hit

    const cacheAdminRes = await fetch(`${base}/_nexus/cache`);
    expect(cacheAdminRes.status).toBe(200);
    const cacheStats = await cacheAdminRes.json();
    expect(cacheStats.enabled).toBe(true);
    expect(cacheStats.stats.hits).toBe(1);
    expect(cacheStats.stats.misses).toBe(1);
    expect(cacheStats.stats.size).toBe(1);

    // Clear cache
    const clearRes = await fetch(`${base}/_nexus/cache/clear`);
    expect(clearRes.status).toBe(200);
    const clearData = await clearRes.json();
    expect(clearData.cleared).toBe(true);

    // Next request should be MISS
    const resAfterClear = await fetch(`${base}/cached-data`);
    expect(resAfterClear.headers.get("x-cache")).toBe("MISS");
  });
});
