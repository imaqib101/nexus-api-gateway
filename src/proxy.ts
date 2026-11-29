import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { CircuitBreaker, type CircuitBreakerOptions } from "./circuitBreaker";
import { GatewayError, MethodNotAllowedError, NexusGateway, RateLimitError, type RouteRule } from "./gateway";
import { Metrics } from "./metrics";
import { ResponseCache, type ResponseCacheOptions } from "./cache";

export interface ProxyServerOptions {
  gateway: NexusGateway;
  /** Abort upstream requests that produce no response within this window. */
  requestTimeoutMs?: number;
  /** Per-target circuit breaker settings. */
  breaker?: CircuitBreakerOptions;
  /** Trust an inbound X-Forwarded-For and append to it instead of replacing it. */
  trustProxy?: boolean;
  /** Registry fed by every request; pass one to share it, or read `proxy.metrics`. */
  metrics?: Metrics;
  /** Serve /_nexus/health and /_nexus/metrics. On by default. */
  adminEndpoints?: boolean;
  /**
   * Request / correlation ID header. Pass `false` to disable automatic propagation.
   * If an incoming request contains this header, it is forwarded and returned;
   * otherwise, a UUID is automatically generated.
   * Default: "x-request-id"
   */
  requestIdHeader?: string | false;
  /** Response cache instance or configuration options. */
  cache?: ResponseCache | ResponseCacheOptions | boolean;
}

export const ADMIN_PREFIX = "/_nexus";

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade"
]);

export class ProxyServer {
  private server: http.Server;
  private breakers = new Map<string, CircuitBreaker>();
  private readonly requestTimeoutMs: number;
  private readonly requestIdHeader: string | false;
  readonly metrics: Metrics;
  readonly cache?: ResponseCache;

  constructor(private options: ProxyServerOptions) {
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.requestIdHeader =
      options.requestIdHeader === false
        ? false
        : typeof options.requestIdHeader === "string"
          ? options.requestIdHeader.toLowerCase()
          : "x-request-id";
    this.metrics = options.metrics ?? new Metrics();
    if (options.cache instanceof ResponseCache) {
      this.cache = options.cache;
    } else if (options.cache === true) {
      this.cache = new ResponseCache();
    } else if (typeof options.cache === "object" && options.cache !== null) {
      this.cache = new ResponseCache(options.cache);
    }
    this.server = http.createServer((req, res) => this.handle(req, res));
  }

  get gateway(): NexusGateway {
    return this.options.gateway;
  }

  listen(port: number, host = "0.0.0.0"): Promise<AddressInfo> {
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, host, () => {
        this.server.off("error", reject);
        resolve(this.server.address() as AddressInfo);
      });
    });
  }

  close(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.close((err) => (err ? reject(err) : resolve()));
      this.server.closeIdleConnections?.();
    });
  }

  getBreaker(target: string): CircuitBreaker {
    let breaker = this.breakers.get(target);
    if (!breaker) {
      breaker = new CircuitBreaker(this.options.breaker);
      this.breakers.set(target, breaker);
    }
    return breaker;
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const rawUrl = req.url ?? "/";
    const clientIp = req.socket.remoteAddress ?? "unknown";

    let requestId: string | undefined;
    if (this.requestIdHeader) {
      const incoming = req.headers[this.requestIdHeader];
      requestId = (Array.isArray(incoming) ? incoming[0] : incoming) || crypto.randomUUID();
    }

    if (this.options.adminEndpoints !== false && rawUrl.startsWith(ADMIN_PREFIX + "/")) {
      return this.handleAdmin(rawUrl, res, requestId);
    }

    const startedAt = Date.now();
    const route = this.options.gateway.findRoute(rawUrl, req.method);
    const routeLabel = route?.pathPrefix ?? "unmatched";
    const record = (status: number, target?: string) =>
      this.metrics.observe({ route: routeLabel, target, status, durationMs: Date.now() - startedAt });

    let target: string;
    try {
      target = this.options.gateway.routeRequest(rawUrl, {
        clientIp,
        method: req.method,
        headers: req.headers
      });
    } catch (err) {
      record(err instanceof GatewayError ? err.statusCode : 500);
      return this.sendError(res, err, requestId);
    }

    const breaker = this.getBreaker(target);
    if (!breaker.canExecute()) {
      record(503, target);
      const extra: Record<string, string> = {};
      if (this.requestIdHeader && requestId) extra[this.requestIdHeader] = requestId;
      return this.sendJson(res, 503, { error: `Circuit open for ${target}`, code: "CIRCUIT_OPEN" }, extra);
    }

    const upstreamPath = route ? this.options.gateway.rewritePath(rawUrl, route) : rawUrl;

    // Response caching check
    const method = req.method ?? "GET";
    const routeCache = route?.cache;
    const isCacheEligible = Boolean(this.cache && routeCache && (method === "GET" || method === "HEAD"));
    let cacheKey: string | undefined;

    if (isCacheEligible && this.cache) {
      let varyRecord: Record<string, string | undefined> | undefined;
      if (typeof routeCache === "object" && Array.isArray(routeCache.varyHeaders)) {
        varyRecord = {};
        for (const name of routeCache.varyHeaders) {
          const val = req.headers[name.toLowerCase()];
          varyRecord[name.toLowerCase()] = Array.isArray(val) ? val.join(",") : val;
        }
      }
      cacheKey = ResponseCache.buildKey(method, rawUrl, varyRecord);
      const cached = this.cache.get(cacheKey);

      if (cached.hit && cached.entry) {
        record(cached.entry.statusCode, target);
        const headers: Record<string, string | string[]> = {
          ...cached.entry.headers,
          "x-cache": "HIT",
          age: String(cached.ageSeconds ?? 0)
        };
        if (this.requestIdHeader && requestId) {
          headers[this.requestIdHeader] = requestId;
        }
        if (route?.responseHeaders) {
          for (const [k, v] of Object.entries(route.responseHeaders)) {
            headers[k.toLowerCase()] = v;
          }
        }
        res.writeHead(cached.entry.statusCode, headers);
        if (method !== "HEAD") {
          res.end(cached.entry.body);
        } else {
          res.end();
        }
        return;
      }
    }

    this.forward(req, res, target, upstreamPath, clientIp, breaker, record, route, requestId, cacheKey);
  }

  private handleAdmin(rawUrl: string, res: http.ServerResponse, requestId?: string): void {
    const path = rawUrl.split("?")[0];
    const gw = this.options.gateway;
    const adminHeaders: Record<string, string> = {};
    if (this.requestIdHeader && requestId) adminHeaders[this.requestIdHeader] = requestId;

    if (path === ADMIN_PREFIX + "/health") {
      return this.sendJson(res, 200, { status: "ok", routes: gw.getRoutes().length }, adminHeaders);
    }
    if (path === ADMIN_PREFIX + "/cache") {
      const stats = this.cache ? this.cache.stats() : null;
      return this.sendJson(res, 200, { enabled: Boolean(this.cache), stats }, adminHeaders);
    }
    if (path === ADMIN_PREFIX + "/cache/clear") {
      if (this.cache) this.cache.clear();
      return this.sendJson(res, 200, { status: "ok", cleared: true }, adminHeaders);
    }
    if (path === ADMIN_PREFIX + "/metrics") {
      const targets = new Set<string>();
      for (const r of gw.getRoutes()) for (const t of r.targets) targets.add(typeof t === "string" ? t : t.url);
      const activeConnections: Record<string, number> = {};
      const unhealthyTargets: string[] = [];
      for (const t of targets) {
        activeConnections[t] = gw.getActiveConnections(t);
        if (!gw.isTargetHealthy(t)) unhealthyTargets.push(t);
      }
      const body = this.metrics.render({ activeConnections, unhealthyTargets });
      res.writeHead(200, {
        "content-type": "text/plain; version=0.0.4",
        "content-length": Buffer.byteLength(body),
        ...adminHeaders
      });
      return void res.end(body);
    }
    this.sendJson(res, 404, { error: "Unknown admin endpoint", code: "NO_ROUTE" }, adminHeaders);
  }

  private forward(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    target: string,
    upstreamPath: string,
    clientIp: string,
    breaker: CircuitBreaker,
    record: (status: number, target?: string) => void,
    route?: RouteRule,
    requestId?: string,
    cacheKey?: string
  ): void {
    const gw = this.options.gateway;
    const base = new URL(target);
    const transport = base.protocol === "https:" ? https : http;
    const basePath = base.pathname.replace(/\/$/, "");

    const headers: http.OutgoingHttpHeaders = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (!HOP_BY_HOP.has(key)) headers[key] = value;
    }
    if (route?.customHeaders) {
      for (const [key, value] of Object.entries(route.customHeaders)) {
        headers[key.toLowerCase()] = value;
      }
    }
    if (this.requestIdHeader && requestId) {
      headers[this.requestIdHeader] = requestId;
    }
    headers.host = base.host;
    const inboundFor = this.options.trustProxy ? req.headers["x-forwarded-for"] : undefined;
    headers["x-forwarded-for"] = inboundFor ? `${inboundFor}, ${clientIp}` : clientIp;
    headers["x-forwarded-proto"] = "http";
    if (req.headers.host) headers["x-forwarded-host"] = req.headers.host;

    const startedAt = Date.now();
    gw.incrementActiveConnections(target);
    let settled = false;
    const settle = (ok: boolean) => {
      if (settled) return;
      settled = true;
      gw.decrementActiveConnections(target);
      if (ok) {
        gw.recordLatency(target, Date.now() - startedAt);
        breaker.recordSuccess();
      } else {
        breaker.recordFailure();
      }
    };

    const effectiveTimeoutMs = route?.timeoutMs ?? this.requestTimeoutMs;
    const upstream = transport.request(
      {
        protocol: base.protocol,
        hostname: base.hostname,
        port: base.port || undefined,
        method: req.method,
        path: basePath + upstreamPath,
        headers,
        timeout: effectiveTimeoutMs
      },
      (upRes) => {
        const outHeaders: http.OutgoingHttpHeaders = {};
        for (const [key, value] of Object.entries(upRes.headers)) {
          if (!HOP_BY_HOP.has(key)) outHeaders[key] = value;
        }
        if (route?.responseHeaders) {
          for (const [key, value] of Object.entries(route.responseHeaders)) {
            outHeaders[key.toLowerCase()] = value;
          }
        }
        if (this.requestIdHeader && requestId) {
          outHeaders[this.requestIdHeader] = requestId;
        }
        if (cacheKey) {
          outHeaders["x-cache"] = "MISS";
        }
        record(upRes.statusCode ?? 502, target);
        res.writeHead(upRes.statusCode ?? 502, outHeaders);

        const chunks: Buffer[] = [];
        if (cacheKey && this.cache) {
          upRes.on("data", (chunk: Buffer) => {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          });
        }

        upRes.pipe(res);
        upRes.on("end", () => {
          settle((upRes.statusCode ?? 502) < 500);
          if (cacheKey && this.cache) {
            const bodyBuffer = Buffer.concat(chunks);
            const ttlMs = typeof route?.cache === "object" ? route.cache.ttlMs : undefined;
            this.cache.set(
              cacheKey,
              {
                statusCode: upRes.statusCode ?? 200,
                headers: upRes.headers as Record<string, string | string[]>,
                body: bodyBuffer
              },
              ttlMs
            );
          }
        });
        upRes.on("error", () => {
          settle(false);
          res.destroy();
        });
      }
    );

    upstream.on("timeout", () => {
      settle(false);
      upstream.destroy(new Error("upstream timeout"));
      record(504, target);
      const extra: Record<string, string> = {};
      if (this.requestIdHeader && requestId) extra[this.requestIdHeader] = requestId;
      this.sendJson(res, 504, { error: `Upstream timed out: ${target}`, code: "UPSTREAM_TIMEOUT" }, extra);
    });
    upstream.on("error", () => {
      if (!settled) record(502, target);
      settle(false);
      const extra: Record<string, string> = {};
      if (this.requestIdHeader && requestId) extra[this.requestIdHeader] = requestId;
      this.sendJson(res, 502, { error: `Upstream unreachable: ${target}`, code: "BAD_GATEWAY" }, extra);
    });

    // Client went away before the upstream answered: release the slot without blaming the target.
    res.on("close", () => {
      if (!res.writableFinished && !settled) {
        settled = true;
        gw.decrementActiveConnections(target);
        upstream.destroy();
      }
    });

    req.pipe(upstream);
  }

  private sendError(res: http.ServerResponse, err: unknown, requestId?: string): void {
    const extra: Record<string, string> = {};
    if (this.requestIdHeader && requestId) {
      extra[this.requestIdHeader] = requestId;
    }
    if (err instanceof GatewayError) {
      if (err instanceof RateLimitError) {
        extra["retry-after"] = String(Math.max(1, Math.ceil(err.retryAfterMs / 1000)));
      }
      if (err instanceof MethodNotAllowedError) {
        extra["allow"] = err.allowedMethods.join(", ");
      }
      return this.sendJson(res, err.statusCode, { error: err.message, code: err.code }, extra);
    }
    this.sendJson(res, 500, { error: "Internal gateway error", code: "INTERNAL" }, extra);
  }

  private sendJson(
    res: http.ServerResponse,
    status: number,
    body: unknown,
    headers: Record<string, string> = {}
  ): void {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    const payload = JSON.stringify(body);
    res.writeHead(status, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(payload),
      ...headers
    });
    res.end(payload);
  }
}
