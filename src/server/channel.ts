import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpError } from "./errors.js";
import type { Guard } from "./guard.js";
import { createLogger, redactString, registerSecret, type Logger } from "./log.js";

export const SECRET_HEADER = "x-pr-review-secret";
export const API_PREFIX = "/__pr-review";
export const DEFAULT_MAX_BODY = 1024 * 1024; // 1 MB JSON API cap

export interface RouteCtx {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
  /** Request headers (lower-cased names). Absent for in-process callers. */
  headers?: Record<string, string | string[] | undefined>;
}
export interface RouteResult {
  status?: number;
  body?: unknown;
  /** Raw bytes instead of JSON (GET /blob). The route's own content-type is used. */
  raw?: { contentType: string; data: Buffer };
}

/** GET /blob serves PR-controlled bytes on the dev origin: every response (errors included) is locked down. */
export const BLOB_PATH = "/blob";
export const BLOB_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox";
const blobHeaders = (u: URL): Record<string, string> => {
  const base = (u.searchParams.get("path") ?? "").split("/").pop() ?? "";
  const safe = base.replace(/[^A-Za-z0-9._ -]/g, "_").slice(0, 120) || "blob";
  return {
    "content-security-policy": BLOB_CSP,
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
    "content-disposition": `inline; filename="${safe}"`,
  };
};
export type RouteHandler = (ctx: RouteCtx) => Promise<RouteResult | void> | RouteResult | void;

export interface ChannelOptions {
  guard: Guard;
  secret?: string;
  maxBodyBytes?: number;
  logger?: Logger;
  /** Extra fields for the enabled status only (e.g. dryRun). The disabled status stays data-free. */
  statusExtra?: () => Record<string, unknown>;
}

const digest = (s: string) => createHash("sha256").update(s).digest();

/**
 * Request authentication for /__pr-review/*.
 * The per-process secret is delivered to the page with injectScript('page') and is readable by any script on the
 * page. That is acceptable ONLY because the API is loopback-only (guard.ts) and Host/Origin are enforced here:
 * a LAN/remote attacker can neither reach the API nor rebind DNS into it.
 */
export function createChannel(opts: ChannelOptions) {
  const { guard } = opts;
  const secret = opts.secret ?? randomBytes(32).toString("hex");
  const max = opts.maxBodyBytes ?? DEFAULT_MAX_BODY;
  const log = opts.logger ?? createLogger();
  registerSecret(secret);
  const status = () => (guard.enabled ? { ...guard.status(), ...(opts.statusExtra?.() ?? {}) } : guard.status());
  const routes = new Map<string, RouteHandler>();

  const send = (res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}) => {
    const text = JSON.stringify(body ?? null);
    res.statusCode = status;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-content-type-options", "nosniff");
    for (const [k, v] of Object.entries(extra)) res.setHeader(k, v);
    res.end(text);
  };
  const deny = (res: ServerResponse, status: number, why: string) => send(res, status, { error: why });

  function readJson(req: IncomingMessage, res: ServerResponse): Promise<{ ok: true; body: unknown } | { ok: false }> {
    return new Promise((resolve) => {
      const len = Number(req.headers["content-length"]);
      let bytes = 0;
      const chunks: Buffer[] = [];
      let done = false;
      const tooBig = () => {
        if (done) return;
        done = true;
        res.once("finish", () => req.destroy());
        send(res, 413, { error: "payload too large", limit: max }, { connection: "close" });
        resolve({ ok: false });
      };
      if (Number.isFinite(len) && len > max) return tooBig();
      req.on("data", (c: Buffer) => {
        if (done) return;
        bytes += c.length;
        if (bytes > max) return tooBig();
        chunks.push(c);
      });
      req.on("error", () => {
        if (!done) {
          done = true;
          resolve({ ok: false });
        }
      });
      req.on("end", () => {
        if (done) return;
        done = true;
        const text = Buffer.concat(chunks).toString("utf8");
        if (!text) return resolve({ ok: true, body: undefined });
        try {
          resolve({ ok: true, body: JSON.parse(text) });
        } catch {
          deny(res, 400, "invalid JSON");
          resolve({ ok: false });
        }
      });
    });
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    const rawUrl = req.url ?? "/";
    const u = new URL(rawUrl.startsWith(API_PREFIX) ? rawUrl.slice(API_PREFIX.length) || "/" : rawUrl, "http://x");
    const path = u.pathname;
    if (path === BLOB_PATH) for (const [k, v] of Object.entries(blobHeaders(u))) res.setHeader(k, v);

    // 0. Guard: deny everything until a loopback bind is confirmed. Only a data-free status is served.
    if (!guard.enabled) {
      if (method === "GET" && path === "/status") return send(res, 200, guard.status());
      return deny(res, 403, `disabled: ${guard.reason}`);
    }

    // 1. Host (DNS-rebinding defence)
    const host = req.headers.host;
    if (!host || !guard.allowedHosts().has(host.toLowerCase())) return deny(res, 403, "bad host");

    // 1b. Bootstrap: hands the secret to same-origin page scripts only (never injected into the page source).
    if (method === "GET" && path === "/bootstrap") {
      if (req.headers["sec-fetch-site"] !== "same-origin") return deny(res, 403, "bootstrap requires a same-origin fetch");
      if (req.headers.origin !== undefined && req.headers.origin !== `http://${host}`) return deny(res, 403, "bad origin");
      return send(res, 200, { secret, prefix: API_PREFIX, ...(opts.statusExtra?.() ?? {}) }); // no-store, no CORS headers
    }

    // 2. Origin: must equal the dev origin; required for anything but GET
    const origin = req.headers.origin;
    if (origin !== undefined) {
      if (origin !== `http://${host}`) return deny(res, 403, "bad origin");
    } else if (method !== "GET") {
      return deny(res, 403, "origin required");
    }

    // 3. Secret, constant time
    const given = req.headers[SECRET_HEADER];
    if (typeof given !== "string" || !timingSafeEqual(digest(given), digest(secret))) return deny(res, 403, "bad secret");

    // 4. JSON-only bodies
    const hasBody = req.headers["transfer-encoding"] !== undefined || (req.headers["content-length"] ?? "0") !== "0";
    if (hasBody && !/^application\/json\s*(;|$)/i.test(String(req.headers["content-type"] ?? ""))) {
      return deny(res, 415, "JSON only");
    }

    // 5. Body, capped while streaming
    let body: unknown;
    if (hasBody) {
      const r = await readJson(req, res);
      if (!r.ok) return;
      body = r.body;
    }

    const key = `${method} ${path}`;
    if (key === "GET /status") return send(res, 200, status());
    const handler = routes.get(key);
    if (!handler) return deny(res, 404, "not found");
    try {
      const out = (await handler({ method, path, query: u.searchParams, body, headers: req.headers })) ?? {};
      if (out.raw) {
        res.statusCode = out.status ?? 200;
        res.setHeader("content-type", out.raw.contentType);
        res.setHeader("content-length", String(out.raw.data.length));
        res.setHeader("cache-control", "no-store");
        res.setHeader("x-content-type-options", "nosniff");
        res.end(out.raw.data);
        return;
      }
      send(res, out.status ?? 200, out.body ?? {});
    } catch (e) {
      if (e instanceof HttpError) return send(res, e.status, { error: redactString(e.message), details: e.details });
      log.error("handler failed", e);
      send(res, 500, { error: "internal error" });
    }
  }

  return {
    secret,
    status,
    route(method: string, path: string, handler: RouteHandler) {
      routes.set(`${method.toUpperCase()} ${path}`, handler);
    },
    middleware(req: IncomingMessage, res: ServerResponse, next?: (e?: unknown) => void) {
      handle(req, res).catch((e) => {
        log.error("channel failure", e);
        if (!res.headersSent) deny(res, 500, "internal error");
        next?.();
      });
    },
    /**
     * Module source for injectScript('page', …). It carries NO secret: the client fetches GET /bootstrap, which is
     * served only when the guard is enabled (loopback bind), Host is allow-listed and Sec-Fetch-Site is same-origin.
     */
    scriptSource(): string {
      return `window.__PR_REVIEW__ = Object.freeze({ prefix: ${JSON.stringify(API_PREFIX)} });`;
    },
  };
}
export type Channel = ReturnType<typeof createChannel>;
