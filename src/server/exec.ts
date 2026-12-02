import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { redactString } from "./log.js";

const ALLOWED = new Set(["gh", "git"]);

export interface RunOptions {
  cwd?: string;
  input?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}
export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Whitelisted binaries, argv array, never a shell. stderr is redacted; a non-zero exit is returned, not thrown. */
export function run(cmd: "gh" | "git", args: string[], opts: RunOptions = {}): Promise<RunResult> {
  if (!ALLOWED.has(cmd)) throw new Error(`binary not allowed: ${String(cmd)}`);
  if (!Array.isArray(args) || args.some((a) => typeof a !== "string" || a.includes("\0"))) {
    throw new Error("args must be an array of NUL-free strings");
  }
  return new Promise((res) => {
    const child = execFile(
      cmd,
      args,
      { shell: false, cwd: opts.cwd, env: opts.env ?? process.env, timeout: opts.timeoutMs ?? 60_000, maxBuffer: 64 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const code = err ? (typeof (err as any).code === "number" ? (err as any).code : -1) : 0;
        const extra = err && typeof (err as any).code !== "number" ? String(err.message) : "";
        res({ code, stdout: String(stdout ?? ""), stderr: redactString(String(stderr ?? "") + extra) });
      },
    );
    if (opts.input !== undefined) child.stdin?.end(opts.input);
  });
}

export interface RunBufferResult {
  code: number;
  stdout: Buffer;
  stderr: string;
}

/** Like run(), but stdout is returned as raw bytes (binary-safe: `git show <sha>:<path>`). Same whitelist, argv only, never a shell. */
export function runBuffer(cmd: "gh" | "git", args: string[], opts: RunOptions & { maxBytes?: number } = {}): Promise<RunBufferResult> {
  if (!ALLOWED.has(cmd)) throw new Error(`binary not allowed: ${String(cmd)}`);
  if (!Array.isArray(args) || args.some((a) => typeof a !== "string" || a.includes("\0"))) {
    throw new Error("args must be an array of NUL-free strings");
  }
  return new Promise((res) => {
    const child = execFile(
      cmd,
      args,
      { shell: false, cwd: opts.cwd, env: opts.env ?? process.env, timeout: opts.timeoutMs ?? 60_000, maxBuffer: opts.maxBytes ?? 16 * 1024 * 1024, encoding: "buffer" },
      (err, stdout, stderr) => {
        const code = err ? (typeof (err as any).code === "number" ? (err as any).code : -1) : 0;
        const extra = err && typeof (err as any).code !== "number" ? String(err.message) : "";
        res({ code, stdout: Buffer.from(stdout ?? Buffer.alloc(0)), stderr: redactString(String(stderr ?? "") + extra) });
      },
    );
    child.stdin?.on("error", () => undefined); // gh may exit before reading stdin
    child.stdin?.end(opts.input ?? "");
  });
}

export function prReviewDir(root: string): string {
  return join(root, ".astro", "pr-review");
}

/**
 * Resolve `p` (relative to `.astro/pr-review/`, or absolute) and assert, after realpath, that it stays
 * under `<root>/.astro/pr-review/`. Works for paths that do not exist yet (deepest existing ancestor is resolved).
 */
export function confinePath(p: string, opts: { root?: string } = {}): string {
  const root = opts.root ?? process.cwd();
  const base = prReviewDir(root);
  mkdirSync(base, { recursive: true });
  const realBase = realpathSync(base);
  const expected = join(realpathSync(root), ".astro", "pr-review");
  if (realBase !== expected) throw new Error("path confinement: .astro/pr-review resolves outside the project");
  const target = isAbsolute(p) ? resolve(p) : resolve(base, p);
  let probe = target;
  const tail: string[] = [];
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    tail.unshift(probe.slice(parent.length + 1));
    probe = parent;
  }
  const real = join(realpathSync(probe), ...tail);
  if (real !== realBase && !real.startsWith(realBase + sep)) {
    throw new Error("path confinement: path escapes .astro/pr-review/");
  }
  return real;
}

export interface BodyFile {
  path: string;
  dispose(): void;
}

/** Write text to `.astro/pr-review/tmp/<uuid>.md` (0600). Caller must dispose(); prefer withBodyFile. */
export function writeBodyFile(text: string, opts: { root?: string } = {}): BodyFile {
  const dir = confinePath("tmp", opts);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = confinePath(join(dir, `${randomUUID()}.md`), opts);
  writeFileSync(path, text, { mode: 0o600 });
  return { path, dispose: () => rmSync(path, { force: true }) };
}

export async function withBodyFile<T>(text: string, fn: (path: string) => Promise<T>, opts: { root?: string } = {}): Promise<T> {
  const f = writeBodyFile(text, opts);
  try {
    return await fn(f.path);
  } finally {
    f.dispose();
  }
}
