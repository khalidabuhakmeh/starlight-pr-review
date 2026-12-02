/**
 * The only way this plugin talks to GitHub: `gh api`. gh owns credentials, host config and proxies, so the process never
 * holds a token. argv is always a fixed array (no shell); request bodies go over stdin (`--input -`), never argv.
 */
import { GitHubError } from "./client.js";
import { isValidHost } from "./host.js";
import type { RunBufferResult, RunOptions } from "../exec.js";

export interface GhHttpResult<T = unknown> {
  status: number;
  headers: Record<string, string>;
  body: T;
}

export type GhRunner = (cmd: "gh", args: string[], opts?: RunOptions & { maxBytes?: number }) => Promise<RunBufferResult>;

export interface GhApiOptions {
  host: string;
  run: GhRunner;
  cwd?: string;
  timeoutMs?: number;
  /** Concurrent gh processes (default 5). */
  maxConcurrency?: number;
  maxBytes?: number;
}

export interface RestOptions {
  /** Accept header, e.g. `application/vnd.github.raw+json`. */
  accept?: string;
  /** Return the body as a Buffer, byte for byte. */
  binary?: boolean;
}

const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const PATH_RE = /^\/[A-Za-z0-9._~\-/%:@!$&'()*+,;=?]*$/;
const ACCEPT_RE = /^[\w.+\-/;= ,]+$/;

/** Endpoint paths must start with `/`, carry only URL-safe characters and no dot segments: a value can never become a flag, a URL, a `{placeholder}` or another host. */
export function assertEndpoint(path: string): void {
  if (typeof path !== "string" || !PATH_RE.test(path) || path.startsWith("//")) throw new Error(`invalid GitHub API path: ${JSON.stringify(String(path).slice(0, 80))}`);
  const [p] = path.split("?");
  if (p!.split("/").some((s) => s === ".." || s === ".")) throw new Error("invalid GitHub API path: dot segment");
}

class Semaphore {
  private active = 0;
  private waiting: Array<() => void> = [];
  constructor(private max: number) {}
  async use<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) await new Promise<void>((r) => this.waiting.push(r));
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }
}

/** Split `gh api --include` output: status line, headers (lower-cased), body bytes. */
export function parseInclude(out: Buffer): { status: number; headers: Record<string, string>; body: Buffer } | null {
  let end = out.indexOf("\r\n\r\n");
  let sep = 4;
  const lf = out.indexOf("\n\n");
  if (end < 0 || (lf >= 0 && lf < end)) {
    end = lf;
    sep = 2;
  }
  if (end < 0) return null;
  const head = out.subarray(0, end).toString("latin1").split(/\r?\n/);
  const m = /^HTTP\/\S+\s+(\d{3})/.exec(head[0] ?? "");
  if (!m) return null;
  const headers: Record<string, string> = {};
  for (const line of head.slice(1)) {
    const i = line.indexOf(":");
    if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  return { status: Number(m[1]), headers, body: out.subarray(end + sep) };
}

function decodeBody(body: Buffer, headers: Record<string, string>, binary: boolean): unknown {
  if (binary) return Buffer.from(body);
  const text = body.toString("utf8");
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text; // e.g. raw file text, HTML
  }
}

function rateLimited(status: number, h: Record<string, string>, body: unknown): boolean {
  if (status !== 403 && status !== 429) return false;
  const msg = typeof body === "object" && body ? String((body as any).message ?? "") : typeof body === "string" ? body : "";
  return status === 429 || h["x-ratelimit-remaining"] === "0" || h["retry-after"] !== undefined || /rate limit|abuse/i.test(msg);
}

export function createGhApi(o: GhApiOptions) {
  if (!isValidHost(o.host)) throw new Error(`invalid GitHub host: ${JSON.stringify(o.host)}`);
  const gate = new Semaphore(Math.max(1, o.maxConcurrency ?? 5));
  const timeoutMs = o.timeoutMs ?? 30_000;

  async function exec(args: string[], input: string | undefined, binary: boolean): Promise<GhHttpResult<any>> {
    const argv = ["api", ...args, "--include", "--hostname", o.host];
    const r = await gate.use(() => o.run("gh", argv, { cwd: o.cwd, input, timeoutMs, maxBytes: o.maxBytes ?? 32 * 1024 * 1024 }));
    const parsed = parseInclude(r.stdout);
    if (!parsed) {
      const why = r.stderr.trim().split("\n")[0] || `gh exited ${r.code}`;
      throw new GitHubError(r.code === -1 ? `gh did not finish within ${timeoutMs}ms or could not start: ${why}` : `gh api failed: ${why}`, { transient: r.code === -1 });
    }
    return { status: parsed.status, headers: parsed.headers, body: decodeBody(parsed.body, parsed.headers, binary && parsed.status >= 200 && parsed.status < 300) };
  }

  return {
    host: o.host,

    async graphql(query: string, variables: Record<string, unknown> = {}): Promise<GhHttpResult<any>> {
      return exec(["graphql", "--method", "POST", "--input", "-"], JSON.stringify({ query, variables }), false);
    },

    async rest(method: string, path: string, body?: unknown, opts: RestOptions = {}): Promise<GhHttpResult<any>> {
      const m = method.toUpperCase();
      if (!METHODS.has(m)) throw new Error(`invalid HTTP method: ${method}`);
      assertEndpoint(path);
      const args = [path, "--method", m, "-H", `Accept: ${opts.accept ?? "application/vnd.github+json"}`, "-H", "X-GitHub-Api-Version: 2022-11-28"];
      if (opts.accept !== undefined && !ACCEPT_RE.test(opts.accept)) throw new Error("invalid Accept header");
      let input: string | undefined;
      if (body !== undefined) {
        args.push("--input", "-", "-H", "Content-Type: application/json");
        input = JSON.stringify(body);
      }
      const res = await exec(args, input, opts.binary === true);
      if (rateLimited(res.status, res.headers, res.body)) {
        const reset = Number(res.headers["x-ratelimit-reset"]);
        const when = Number.isFinite(reset) && reset > 0 ? ` (resets ${new Date(reset * 1000).toISOString()})` : "";
        throw new GitHubError(`GitHub rate limit exceeded${when}: ${typeof res.body === "object" && res.body ? String((res.body as any).message ?? "") : ""}`.trim(), { status: res.status, transient: true });
      }
      return res;
    },
  };
}
