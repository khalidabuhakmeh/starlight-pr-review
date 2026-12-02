import { execFile } from "node:child_process";
import { registerSecret } from "./log.js";

/** The token lives only in this module's memory. No raw getter is exported: callers get an Authorization header. */
let cached: string | undefined;
let inflight: Promise<string> | undefined;

function ghAuthToken(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("gh", ["auth", "token"], { shell: false, timeout: 15_000, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      const t = String(stdout ?? "").trim();
      if (err || !t) reject(new Error("No GitHub token: set GH_TOKEN/GITHUB_TOKEN or run `gh auth login`"));
      else resolve(t);
    });
  });
}

async function resolveToken(): Promise<string> {
  if (cached) return cached;
  inflight ??= (async () => {
    const t = process.env.GH_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim() || (await ghAuthToken());
    cached = t;
    registerSecret(t);
    return t;
  })().finally(() => {
    inflight = undefined;
  });
  return inflight;
}

/** `Bearer <token>` for the Authorization header only. Never log, never put on argv. */
export async function authHeader(): Promise<string> {
  return `Bearer ${await resolveToken()}`;
}

export function hasCachedToken(): boolean {
  return cached !== undefined;
}

/** Test seam. */
export function _setTokenForTests(t: string | undefined): void {
  cached = t;
  if (t) registerSecret(t);
}
