import { run as realRun } from "../exec.js";

export const DEFAULT_HOST = "github.com";

/** A DNS name or IP with an optional port. Never starts with `-`, so it can never become a flag. */
const HOST_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::\d{1,5})?$/;

export function isValidHost(h: string): boolean {
  return HOST_RE.test(h);
}

/** Host part of a git remote URL (SSH scp-style, ssh://, https://, git://). Credentials and ports of ssh URLs are dropped. */
export function parseRemoteHost(url: string): string | null {
  const u = url.trim();
  const scp = /^(?:[\w.-]+@)?([\w.-]+):(?!\/\/)[\w.-]+\/[\w.-]+?(?:\.git)?\/?$/.exec(u);
  if (scp) return isValidHost(scp[1]!) ? scp[1]!.toLowerCase() : null;
  const m = /^(ssh|https?|git):\/\/(?:[^@/]+@)?([^/:]+)(?::(\d+))?\//.exec(u);
  if (!m) return null;
  const host = m[2]!.toLowerCase();
  const port = m[1] === "http" || m[1] === "https" ? m[3] : undefined; // an ssh port says nothing about the API port
  const full = port ? `${host}:${port}` : host;
  return isValidHost(full) ? full : null;
}

export interface HostDeps {
  env?: NodeJS.ProcessEnv;
  run?: typeof realRun;
  cwd?: string;
}

/** `GH_HOST` wins, then the checkout's `origin` remote, then github.com. */
export async function resolveHost(deps: HostDeps = {}): Promise<string> {
  const env = deps.env ?? process.env;
  const forced = env.GH_HOST?.trim();
  if (forced) {
    if (!isValidHost(forced)) throw new Error("GH_HOST must be a host name such as github.com or ghe.example.com");
    return forced.toLowerCase();
  }
  const run = deps.run ?? realRun;
  const r = await run("git", ["remote", "get-url", "origin"], { cwd: deps.cwd });
  const parsed = r.code === 0 ? parseRemoteHost(r.stdout) : null;
  return parsed ?? DEFAULT_HOST;
}
