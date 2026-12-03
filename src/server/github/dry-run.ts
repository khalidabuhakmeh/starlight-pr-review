import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { confinePath } from "../exec.js";
import { redact } from "../log.js";

const MARKER_RE = /pr-review:draft:([0-9a-fA-F-]{8,})/;

export function isGraphqlMutation(query: string): boolean {
  return /^\s*(?:#[^\n]*\n\s*)*mutation\b/.test(query);
}
export function mutationName(query: string): string {
  const al = /^\s*mutation\b[^{]*\{\s*m\d+\s*:\s*(\w+)/.exec(query)?.[1];
  if (al) return `${al}-batch`;
  return /^\s*mutation\b[^{]*\{\s*(\w+)/.exec(query)?.[1] ?? "mutation";
}

/**
 * GET/HEAD are reads. The one exception is the render-only `POST /markdown` carrying nothing but `text` (and `mode`):
 * it renders and returns HTML, it writes nothing. Everything else is a write.
 */
export function isReadOnlyRest(method: string, path: string, body?: unknown): boolean {
  const m = method.toUpperCase();
  if (m === "GET" || m === "HEAD") return true;
  if (m !== "POST" || path !== "/markdown") return false;
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const keys = Object.keys(body);
  return keys.includes("text") && keys.every((k) => k === "text" || k === "mode") && Object.values(body).every((v) => typeof v === "string");
}

/** `gh api markdown -f text=… [-f mode=gfm]` exactly (optionally `-X POST`); any other flag, field or endpoint form is a write. */
function isRenderOnlyGhMarkdown(rest: string[]): boolean {
  if (rest[0] !== "markdown" && rest[0] !== "/markdown") return false;
  let hasText = false;
  const seen = new Set<string>();
  for (let i = 1; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "-X" || a === "--method") {
      if ((rest[++i] ?? "").toUpperCase() !== "POST") return false;
    } else if (a === "-f" || a === "--raw-field") {
      const kv = rest[++i] ?? "";
      const eq = kv.indexOf("=");
      const k = eq < 0 ? kv : kv.slice(0, eq);
      if ((k !== "text" && k !== "mode") || eq < 0 || seen.has(k)) return false;
      seen.add(k);
      if (k === "text") hasText = true;
      if (k === "mode" && !/^(gfm|markdown)$/.test(kv.slice(eq + 1))) return false;
    } else return false;
  }
  return hasText;
}

/** Whitelist of `gh` invocations known to be reads. Everything else is treated as a write (safe default). */
export function isReadOnlyGh(args: string[]): boolean {
  const [a, b] = args;
  if (a === "auth" && (b === "token" || b === "status")) return true;
  if (a === "repo" && b === "view") return true;
  if (a === "pr" && ["view", "list", "diff", "status", "checks"].includes(b ?? "")) return true;
  if (a === "api") {
    const rest = args.slice(1);
    if (rest[0] === "markdown" || rest[0] === "/markdown") return isRenderOnlyGhMarkdown(rest);
    if (rest[0] === "graphql") return false; // goes through graphql()
    const mi = rest.findIndex((x) => x === "-X" || x === "--method");
    const method = mi >= 0 ? (rest[mi + 1] ?? "").toUpperCase() : "GET";
    const hasBody = rest.some((x) => ["-f", "-F", "--field", "--raw-field", "--input"].includes(x));
    return method === "GET" && !hasBody;
  }
  return false;
}

const short = (s: string) => createHash("sha1").update(s).digest("hex").slice(0, 12);

/** Key that keeps synthetic IDs stable: the draftId from the body marker, else a hash of the payload. */
export function stableKey(op: string, vars: unknown): string {
  const text = JSON.stringify(vars ?? null);
  const m = MARKER_RE.exec(text);
  return m ? m[1]! : short(op + text);
}

/** Aliased top-level fields of a batched mutation (`m0: markFileAsViewed(`), or [] for an ordinary single mutation. */
export function aliasedFields(query: string): { alias: string; field: string }[] {
  const body = query.slice(query.indexOf("{") + 1 || 0);
  const out: { alias: string; field: string }[] = [];
  const re = /\b(m\d+)\s*:\s*(\w+)\s*\(/g;
  for (let m = re.exec(body); m; m = re.exec(body)) out.push({ alias: m[1]!, field: m[2]! });
  return out;
}

export function syntheticGraphql(query: string, vars: Record<string, any> = {}, pr: string | number = 0) {
  const aliased = aliasedFields(query);
  if (aliased.length && aliased.every((a) => a.field === "markFileAsViewed" || a.field === "unmarkFileAsViewed")) {
    return { data: Object.fromEntries(aliased.map((a) => [a.alias, { pullRequest: { id: vars.pr ?? "DRY_PR" } }])) };
  }
  const op = mutationName(query);
  const input = vars.input ?? vars;
  const key = stableKey(op, vars);
  const reviewId = `DRY_REVIEW_${pr}`;
  let payload: any;
  switch (op) {
    case "addPullRequestReview":
      payload = { pullRequestReview: { id: reviewId, databaseId: null, state: "PENDING", commit: { oid: input.commitOID ?? null }, author: { login: "dry-run" } } };
      break;
    case "addPullRequestReviewThread":
      payload = {
        thread: {
          id: `DRY_THREAD_${key}`, isResolved: false, path: input.path, line: input.line ?? 1, startLine: input.startLine ?? null,
          diffSide: input.side ?? "RIGHT", subjectType: input.subjectType ?? "LINE",
          comments: { nodes: [{ id: `DRY_COMMENT_${key}`, databaseId: null, body: input.body, state: "PENDING", path: input.path }] },
        },
      };
      break;
    case "updatePullRequestReviewComment":
      payload = { pullRequestReviewComment: { id: input.pullRequestReviewCommentId ?? vars.id, body: input.body ?? vars.body, state: "PENDING" } };
      break;
    case "deletePullRequestReviewComment":
      payload = { pullRequestReview: { id: reviewId, state: "PENDING", comments: { totalCount: 0 } }, pullRequestReviewComment: { id: input.id ?? vars.id } };
      break;
    case "submitPullRequestReview":
      payload = { pullRequestReview: { id: input.pullRequestReviewId ?? reviewId, state: "DRY_RUN", body: input.body ?? null, submittedAt: null, url: "dry-run://not-submitted" } };
      break;
    case "addPullRequestReviewThreadReply":
      payload = { comment: { id: `DRY_COMMENT_${key}`, databaseId: null, body: input.body, state: "PENDING" } };
      break;
    case "resolveReviewThread":
    case "unresolveReviewThread":
      payload = { thread: { id: input.threadId ?? vars.threadId, isResolved: op === "resolveReviewThread" } };
      break;
    case "markFileAsViewed":
    case "unmarkFileAsViewed":
      payload = { pullRequest: { id: vars.pr ?? input.pullRequestId ?? "DRY_PR" } };
      break;
    case "deletePullRequestReview":
      payload = { pullRequestReview: { id: input.pullRequestReviewId ?? vars.id, state: "DRY_RUN" } };
      break;
    default:
      payload = { dryRun: true, id: `DRY_${op}_${key}` };
  }
  return { data: { [op]: payload } };
}

export function syntheticRest(method: string, path: string, body: unknown) {
  const key = stableKey(`${method} ${path}`, body);
  return { dryRun: true, id: `DRY_REST_${key}`, node_id: `DRY_REST_${key}`, html_url: "dry-run://not-posted" };
}

export class DryRunRecorder {
  private seq = 0;
  constructor(private opts: { root?: string; pr: string | number; now?: () => Date }) {}

  /** Writes `.astro/pr-review/<pr>/dry-run/<ts>-<op>.json`, fully redacted. Returns the file path. */
  record(op: string, payload: unknown): string {
    const dir = confinePath(join(String(this.opts.pr), "dry-run"), { root: this.opts.root });
    mkdirSync(dir, { recursive: true });
    const ts = (this.opts.now?.() ?? new Date()).toISOString().replace(/[-:.]/g, "");
    const safeOp = op.replace(/[^\w-]+/g, "_").slice(0, 60);
    let file = join(dir, `${ts}-${safeOp}.json`);
    while (existsSync(file)) file = join(dir, `${ts}-${++this.seq}-${safeOp}.json`);
    writeFileSync(file, JSON.stringify(redact({ recordedAt: ts, op, ...(payload as object) }), null, 2) + "\n", { mode: 0o600 });
    return file;
  }

  readBodyFile(path: string): string | undefined {
    try {
      return readFileSync(confinePath(path, { root: this.opts.root }), "utf8");
    } catch {
      return undefined;
    }
  }
}
