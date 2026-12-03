import { randomInt } from "node:crypto";
/**
 * Review API (T1.8): implements shared/api.ts on top of the guarded channel.
 * Dependencies (repo/PR detection, files, GitHub client) are built lazily on first use and cached.
 * Every GitHub write for the PR is serialised behind one mutex, so the pending review is created only once.
 */
import { resolveServerAdapter } from "../adapters/defaults.js";
import type { PrReviewAdapter } from "../adapters/types.js";
import { createHash, randomUUID } from "node:crypto";
import type {
  ApiBinary, ApiFile, ApiReviewThread, ReplyRequest, ReplyResponse, ResolveRequest, ResolveResponse, ThreadsResponse, ApiHunk, ApiState, CheckoutStatus, GithubViewedState, MissingDraft, RepairResponse, StaleDraft, SubmitBlockedDetails, ViewedFileResult, ViewedProgress, ViewedRequest, ViewedResponse, ViewedStatusRequest, ViewedStatusResponse, ClassifyResponse, DiffResponse, ApiDiffHunk, CreateDraftRequest, CreateDraftResponse, DeleteDraftRequest, EnclosingResponse,
  SourceResponse, SubmitRequest, SubmitResponse, UpdateDraftRequest, UpdateDraftResponse,
} from "../shared/api.js";
import { formatFileBody, formatLineBody, MAX_COMMENT_CHARS } from "../shared/format-body.js";
import type { Draft, Hunk, PrFile, RepoRef, ReviewEvent } from "../shared/types.js";
import matter from "gray-matter";
import { frontmatterSlug, isPagePath, sectionFolders, titleFromPath, urlForPath } from "../shared/url-map.js";
import type { Channel, RouteCtx, RouteResult } from "./channel.js";
import { HttpError } from "./errors.js";
import { BINDING_HEADER } from "../shared/api.js";
import { run } from "./exec.js";
import { extractDraftId, GitHubClient, GitHubError, withMarker } from "./github/client.js";
import { checkGh } from "./github/preflight.js";
import { resolveHost } from "./github/host.js";
import { createTransport, dryRunFromEnv, type Transport } from "./github/transport.js";
import { createLogger, type Logger } from "./log.js";
import { detectPrDetailed, detectRepo, PrNotFoundError, readCheckout } from "./pr/detect.js";
import { createSwitchWatcher, type SwitchWatcher } from "./pr/switch.js";
import { createBlobAccess, type BlobAccess, type BlobSide } from "./pr/blobs.js";
import { extOf, imageMime, MAX_BLOB_BYTES, MAX_PATCH_CHARS, OTHER_BINARY_EXTS } from "../shared/blob.js";
import { createDriftGuard, type DriftGuard } from "./pr/drift.js";
import { findEnclosing } from "./pr/enclosing.js";
import { parseDiffHunks } from "./pr/diff.js";
import { findMergeBase, isObjectId, mergeBaseReader } from "./pr/merge-base.js";
import { changedFrontmatterKeys, frontmatterEnd } from "./pr/frontmatter.js";
import { loadFiles } from "./pr/files.js";
import { HunkIndex } from "./pr/hunks.js";
import { findHeadings, sectionFor, type Heading } from "./pr/sections.js";
import { StateStore } from "./state.js";

export interface ApiDeps {
  repo: RepoRef;
  pr: ApiState["pr"];
  viewer: string;
  dryRun: boolean;
  files: PrFile[];
  index: HunkIndex;
  store: StateStore;
  drift: DriftGuard;
  /** Watches for a branch switch; absent when the PR is pinned (PR_REVIEW_PR). */
  checkout?: SwitchWatcher;
  client: Pick<GitHubClient, "getOrCreatePendingReview" | "addThread" | "updateComment" | "deleteComment" | "submit" | "findCommentByMarker" | "readPending" | "setFileViewed" | "setFilesViewed" | "listViewedStates" | "listThreads" | "addReply" | "setThreadResolved"> & { reviewId?: string };
  /** 64px avatar URLs (T1.19); "" / absent when unknown. */
  avatars?: { viewer?: string; author?: string };
  /** GitHub's per-file Viewed state, cached with the rest of the PR data and updated on every sync. null = unknown (read failed). */
  viewedStates: Map<string, GithubViewedState> | null;
  /** Exact text of `path` at the PR head commit. */
  readSource(path: string): Promise<string>;
  /** Exact text of `path` at the PR's base commit (renames: the old title). Optional; failures just omit `previousTitle`. */
  readBaseSource?(path: string): Promise<string>;
  /** Exact text of `path` at the merge-base (what the PR's patch calls "old"). Used for frontmatter keys/region; falls back to `readBaseSource` when absent. */
  readMergeBaseSource?(path: string): Promise<string>;
  /** Binary-safe reads of both sides (head / merge-base) for GET /blob and /state `binary`. Absent = those features are off. */
  blobs?: BlobAccess;
}

export interface ApiOptions {
  /** Project root (dev server root; `.astro/pr-review` lives under it). */
  root: string;
  logger?: Logger;
  /** Test seam. Defaults to detecting the repo/PR and talking to GitHub. */
  loadDeps?: () => Promise<ApiDeps>;
  /** Docs content directory relative to the git root, with a trailing slash (e.g. "src/content/docs/"). */
  contentPrefix: string;
  /** Site adapter (section labels, casing). Defaults apply to absent hooks. */
  adapter?: PrReviewAdapter;
  /** Starlight sidebar config, for the default section labels. */
  sidebar?: readonly unknown[];
  now?: () => Date;
}

type Routable = Pick<Channel, "route"> & { status?: () => unknown };

const DOCS_STATUS = ["COMMENT", "APPROVE", "REQUEST_CHANGES"] as const;

export function localIso(d = new Date()): string {
  const p = (n: number, w = 2) => String(Math.abs(n)).padStart(w, "0");
  const off = -d.getTimezoneOffset();
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}${off >= 0 ? "+" : "-"}${p(Math.trunc(off / 60))}:${p(off % 60)}`;
}

/** GitHub said no (422) vs. GitHub/network is down (502). */
export function mapGitHubError(e: unknown): HttpError {
  if (e instanceof HttpError) return e;
  if (e instanceof GitHubError) {
    const status = e.info.status ?? 0;
    const transient = e.info.transient || status >= 500 || (!e.info.status && !e.info.type);
    return new HttpError(transient ? 502 : 422, e.message, { githubType: e.info.type });
  }
  return new HttpError(502, (e as Error)?.message ?? String(e));
}

const int = (v: unknown, name: string): number => {
  const n = typeof v === "string" && /^\d+$/.test(v) ? Number(v) : v;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1) throw new HttpError(422, `${name} must be a positive integer`);
  return n;
};
const str = (v: unknown, name: string, allowEmpty = false): string => {
  if (typeof v !== "string" || (!allowEmpty && !v)) throw new HttpError(422, `${name} must be a${allowEmpty ? "" : " non-empty"} string`);
  return v;
};
const optStr = (v: unknown, name: string): string | undefined => (v === undefined || v === null ? undefined : str(v, name, true));
const obj = (b: unknown): Record<string, unknown> => {
  if (!b || typeof b !== "object" || Array.isArray(b)) throw new HttpError(422, "JSON object body required");
  return b as Record<string, unknown>;
};

async function mapPool<T, R>(items: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) {
      const k = i++;
      out[k] = await fn(items[k]!);
    }
  }));
  return out;
}

/** Build the real dependencies: detect repo + PR, load viewer, files and set up state/drift. */
export async function createDefaultDeps(root: string, logger: Logger): Promise<ApiDeps> {
  const dryRun = dryRunFromEnv();
  const host = await resolveHost({ cwd: root });
  const check = await checkGh(host, run, root);
  if (!check.ok) throw new Error(check.message);
  const boot = createTransport({ root, pr: "detect", dryRun: false, host });
  const repo = await detectRepo({ cwd: root });
  const baseline = await readCheckout(run, root);
  const found = await detectPrDetailed(repo, boot, { cwd: root });
  const meta = found.meta;
  const transport: Transport = createTransport({ root, pr: meta.number, dryRun, host });
  const slug = `${repo.owner}/${repo.name}`;
  const pull = await transport.rest<any>("GET", `/repos/${slug}/pulls/${meta.number}`);
  if (pull.status !== 200) throw new Error(`cannot read PR #${meta.number} (HTTP ${pull.status})`);
  const client = new GitHubClient({ transport, repo, pr: meta.number, logger });
  const loaded = await client.loadPullRequest();
  const headRefOid = loaded.headRefOid || meta.headRefOid;
  const files = await loadFiles({ transport, repo, pr: meta.number, headSha: headRefOid, baseRef: meta.baseRefName, cwd: root });
  let viewedStates: Map<string, GithubViewedState> | null = null;
  try {
    viewedStates = await client.listViewedStates();
  } catch (e) {
    logger.warn(`cannot read GitHub viewed state (continuing without it): ${(e as Error).message}`);
  }
  const drift = createDriftGuard({ root, repo, pr: meta.number, transport });
  drift.start();
  const readSource = async (path: string): Promise<string> => {
    const r = await run("git", ["show", `${headRefOid}:${path}`], { cwd: root });
    if (r.code === 0) return r.stdout;
    const c = await transport.rest<any>("GET", `/repos/${slug}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${headRefOid}`);
    if (c.status === 200 && typeof c.body?.content === "string") return Buffer.from(c.body.content, "base64").toString("utf8");
    throw new HttpError(502, `Cannot read ${path} at ${headRefOid.slice(0, 7)}: ${r.stderr.trim() || `HTTP ${c.status}`}`);
  };
  const readBaseSource = async (path: string): Promise<string> => {
    const r = await run("git", ["show", `${loaded.baseRefOid}:${path}`], { cwd: root });
    if (r.code === 0) return r.stdout;
    const c = await transport.rest<any>("GET", `/repos/${slug}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${loaded.baseRefOid}`);
    if (c.status === 200 && typeof c.body?.content === "string") return Buffer.from(c.body.content, "base64").toString("utf8");
    throw new Error(`cannot read ${path} at base`);
  };
  const mergeBase = async (): Promise<string | null> => {
    const local = await findMergeBase(root, [loaded.baseRefOid, `origin/${meta.baseRefName}`, meta.baseRefName], headRefOid);
    if (local) return local;
    const c = await transport.rest<any>("GET", `/repos/${slug}/compare/${loaded.baseRefOid}...${headRefOid}`);
    return c.status === 200 && isObjectId(c.body?.merge_base_commit?.sha) ? c.body.merge_base_commit.sha : null;
  };
  const blobs = createBlobAccess({ cwd: root, headSha: headRefOid, mergeBase });
  // Old-side text for frontmatter keys/region: GitHub's patch describes old lines at the MERGE-BASE, not the base branch tip.
  const readMergeBaseSource = mergeBaseReader(root, mergeBase, async (sha, path) => {
    const c = await transport.rest<any>("GET", `/repos/${slug}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${sha}`);
    if (c.status === 200 && typeof c.body?.content === "string") return Buffer.from(c.body.content, "base64").toString("utf8");
    throw new Error(`cannot read ${path} at the merge-base`);
  });
  logger.info(`PR review target: ${slug}#${meta.number} @ ${headRefOid.slice(0, 7)} (${found.reason})${dryRun ? " (DRY RUN)" : ""}`);
  const pinned = Boolean(process.env.PR_REVIEW_PR?.trim());
  return {
    repo,
    pr: { ...meta, headRefOid, title: pull.body.title ?? "", author: pull.body.user?.login ?? "" },
    viewer: loaded.viewer,
    avatars: { viewer: client.viewerAvatarUrl, author: client.authorAvatarUrl },
    dryRun,
    files,
    index: new HunkIndex(files),
    store: new StateStore({ root, repo: slug, pr: meta.number, logger }),
    drift,
    checkout: pinned ? undefined : createSwitchWatcher({ root, repo, rest: (m, p) => boot.rest(m, p), reviewing: meta.number, baseline }),
    client,
    viewedStates,
    readSource,
    readBaseSource,
    readMergeBaseSource,
    blobs,
  };
}

export function registerApi(channel: Routable, opts: ApiOptions): { reset(): void } {
  const log = opts.logger ?? createLogger();
  const prefix = opts.contentPrefix;
  const adapter = resolveServerAdapter(opts.adapter, opts.sidebar);
  let depsP: Promise<ApiDeps> | undefined;
  if (!opts.loadDeps) {
    // Startup check: one clear log line if gh is missing or logged out. The UI shows the same message on first use.
    void resolveHost({ cwd: opts.root })
      .then((host) => checkGh(host, run, opts.root))
      .then((c) => { if (!c.ok) log.error(c.message!); })
      .catch(() => undefined);
  }
  // "No PR for this checkout" is remembered briefly so page navigations do not each run several gh calls; Retry (POST /redetect) clears it.
  const NO_PR_TTL_MS = 10_000;
  let noPr: { err: HttpError; at: number } | undefined;
  const deps = (): Promise<ApiDeps> => {
    if (noPr && Date.now() - noPr.at < NO_PR_TTL_MS) return Promise.reject(noPr.err);
    noPr = undefined;
    depsP ??= (opts.loadDeps ?? (() => createDefaultDeps(opts.root, log)))().catch((e) => {
      depsP = undefined; // let the next request retry
      if (e instanceof PrNotFoundError) {
        const err = new HttpError(422, e.message, { code: "no-pr", repo: e.slug, branch: e.branch, head: e.sha, tried: e.tried, candidates: e.candidates, candidateInfo: e.candidateInfo });
        noPr = { err, at: Date.now() };
        throw err;
      }
      if (e instanceof HttpError) throw e;
      throw new HttpError(502, `PR review is not ready: ${(e as Error).message}`);
    });
    return depsP;
  };

  // ---- one mutex for every GitHub write ----
  let chain: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const r = chain.then(fn, fn);
    chain = r.catch(() => undefined);
    return r;
  };
  let submitting = false;
  /** Viewed versions per unit, per review: optimistic concurrency for POST /viewed (see ViewedRequest.cas). */
  const casStates = new WeakMap<object, { epoch: number; ver: Map<string, number>; applied: Map<string, Array<{ id: string; at: number }>>; tomb: Map<string, string[]> }>();
  /** Per review (deps instance): a random epoch (a new server or a re-detected review gets a new one) and the version of every Viewed unit. */
  const casOf = (d: object) => {
    let c = casStates.get(d);
    if (!c) casStates.set(d, (c = { epoch: randomInt(1, 2 ** 31 - 1), ver: new Map(), applied: new Map(), tomb: new Map() }));
    return c;
  };

  // ---- per-file source cache (PR head text never changes within one deps instance) ----
  const sourceCache = new WeakMap<object, Map<string, Promise<string>>>();
  const source = (d: ApiDeps, path: string) => {
    let m = sourceCache.get(d);
    if (!m) sourceCache.set(d, (m = new Map()));
    let p = m.get(path);
    if (!p) m.set(path, (p = d.readSource(path)));
    return p;
  };
  const inPr = (d: ApiDeps, path: string): PrFile => {
    if (typeof path !== "string" || !path || path.includes("\0") || path.startsWith("/") || path.split("/").includes("..")) {
      throw new HttpError(422, "invalid path");
    }
    const f = d.files.find((x) => x.filename === path);
    if (!f) throw new HttpError(422, "path is not a file in this PR");
    return f;
  };

  // ---- threads cache (T1.19): in memory, per deps instance, never part of /state ----
  let threadsCache: { d: ApiDeps; p: Promise<ThreadsResponse> } | undefined;
  const fetchThreads = (d: ApiDeps): Promise<ThreadsResponse> => {
    const p = d.client.listThreads().then((r) => ({ ...r, fetchedAt: new Date().toISOString(), cached: false }));
    const entry = { d, p };
    threadsCache = entry;
    p.catch(() => {
      if (threadsCache === entry) threadsCache = undefined;
    });
    return p;
  };
  const cachedThreads = async (d: ApiDeps, refresh = false): Promise<{ data: ThreadsResponse; fresh: boolean }> => {
    const hit = threadsCache?.d === d ? threadsCache.p : undefined;
    if (hit && !refresh) return { data: await hit, fresh: false };
    try {
      return { data: await fetchThreads(d), fresh: true };
    } catch (e) {
      throw mapGitHubError(e);
    }
  };
  /** The thread must belong to this PR: look in the cache first, then once more from GitHub. */
  async function threadOf(d: ApiDeps, id: string): Promise<ApiReviewThread> {
    if (typeof id !== "string" || !id) throw new HttpError(422, "threadId must be a non-empty string");
    let { data, fresh } = await cachedThreads(d);
    let t = data.threads.find((x) => x.id === id);
    if (!t && !fresh) t = (await cachedThreads(d, true)).data.threads.find((x) => x.id === id);
    if (!t) throw new HttpError(422, "unknown thread: it is not a review thread of this PR");
    return t;
  }
  /** Patch the cached response after a write (no refetch). */
  const patchThreads = async (d: ApiDeps, fn: (r: ThreadsResponse) => void) => {
    if (threadsCache?.d !== d) return;
    try {
      fn(await threadsCache.p);
    } catch {
      /* a failed fetch is dropped by its own handler */
    }
  };
  const dropPending = (r: ThreadsResponse) => {
    for (const t of r.threads) t.comments = t.comments.filter((c) => !c.pending);
  };

  // ---- sections ----
  const headingsCache = new WeakMap<object, Map<string, { headings: Heading[]; slug?: string; title?: string }>>();
  /** Frontmatter title (else sidebar.label); undefined when neither is a non-empty string. Never throws on bad YAML. */
  const titleOf = (text: string): string | undefined => {
    try {
      const fm = matter(text, {}).data as any; // `{}`: bypass gray-matter's content cache (a cached failed parse returns {})
      for (const v of [fm?.title, fm?.sidebar?.label]) if (typeof v === "string" && v.trim()) return v.trim();
    } catch {
      /* malformed frontmatter: fall back to the path */
    }
    return undefined;
  };
  // folder -> label from the adapter's sectionLabel hook, cached with the PR data
  const folderLabels = new WeakMap<object, Map<string, Promise<string>>>();
  function folderLabel(d: ApiDeps, dir: string): Promise<string> {
    let m = folderLabels.get(d);
    if (!m) folderLabels.set(d, (m = new Map()));
    let p = m.get(dir);
    if (!p) {
      m.set(
        dir,
        (p = adapter.labelFor({
          folder: dir,
          name: dir.split("/").pop()!,
          contentPrefix: prefix,
          readFile: (rel) => d.readSource(`${prefix}${rel}`).then((t) => t, () => undefined),
        })),
      );
    }
    return p;
  }
  const prefixOf = () => prefix;
  async function sectionOf(d: ApiDeps, path: string): Promise<{ key: string; label: string; order?: number } | undefined> {
    const dirs = sectionFolders(path, prefix);
    if (!dirs.length) return undefined;
    const labels = await Promise.all(dirs.map((_, i) => folderLabel(d, dirs.slice(0, i + 1).join("/"))));
    // the deepest folder the sidebar mentions decides the position; none mentioned (or no sidebar) leaves it out
    let order: number | undefined;
    for (let n = dirs.length; n > 0 && order === undefined; n--) order = adapter.orderFor(dirs.slice(0, n).join("/"));
    return { key: dirs.join("/"), label: labels.join(" › "), ...(order === undefined ? {} : { order }) };
  }
  const baseTitleCache = new WeakMap<object, Map<string, Promise<string | undefined>>>();
  function baseTitle(d: ApiDeps, path: string): Promise<string | undefined> {
    let m = baseTitleCache.get(d);
    if (!m) baseTitleCache.set(d, (m = new Map()));
    let p = m.get(path);
    if (!p) m.set(path, (p = oldSource(d, path).then((t) => (t === undefined ? undefined : (titleOf(t) ?? titleFromPath(path, prefixOf()))))));
    return p;
  }
  async function pageInfo(d: ApiDeps, f: PrFile) {
    let m = headingsCache.get(d);
    if (!m) headingsCache.set(d, (m = new Map()));
    let v = m.get(f.filename);
    if (!v) {
      try {
        const text = await source(d, f.filename);
        v = { headings: findHeadings(text), slug: frontmatterSlug(text), title: titleOf(text) };
      } catch (e) {
        log.warn(`cannot read ${f.filename}: ${(e as Error).message}`);
        v = { headings: [] };
      }
      m.set(f.filename, v);
    }
    return v;
  }

  // ---- diff regions (T1.21): frontmatter extent at head and base, cached per deps instance ----
  /** Old-side text: at the merge-base (what the patch calls "old"), else the base branch read; undefined when neither works. */
  const oldSource = (d: ApiDeps, path: string): Promise<string | undefined> =>
    (d.readMergeBaseSource ? d.readMergeBaseSource(path) : Promise.reject(new Error("no merge-base reader"))).catch(() => (d.readBaseSource ? d.readBaseSource(path).catch(() => undefined) : undefined));
  interface FmInfo { head?: string; base?: string; headEnd: number; baseEnd: number }
  const fmCache = new WeakMap<object, Map<string, Promise<FmInfo>>>();
  function fmInfo(d: ApiDeps, f: PrFile): Promise<FmInfo> {
    let m = fmCache.get(d);
    if (!m) fmCache.set(d, (m = new Map()));
    let p = m.get(f.filename);
    if (!p) {
      m.set(
        f.filename,
        (p = (async (): Promise<FmInfo> => {
          const baseAt = f.status === "added" ? undefined : (f.previous_filename ?? f.filename);
          const [head, base] = await Promise.all([
            f.status === "removed" ? undefined : source(d, f.filename).catch(() => undefined),
            baseAt ? oldSource(d, baseAt) : undefined,
          ]);
          return { head, base, headEnd: head ? frontmatterEnd(head) : 0, baseEnd: base ? frontmatterEnd(base) : 0 };
        })()),
      );
    }
    return p;
  }
  /** "frontmatter" when every changed line sits in the frontmatter block (added: at head; removed: at base). */
  function regionOf(h: ApiDiffHunk, fm: FmInfo): "frontmatter" | "body" {
    let changed = 0;
    for (const l of h.lines) {
      if (l.type === "ctx") continue;
      changed++;
      if (l.type === "add" ? !(fm.headEnd && l.newNo! <= fm.headEnd) : !(fm.baseEnd && l.oldNo! <= fm.baseEnd)) return "body";
    }
    return changed ? "frontmatter" : "body";
  }
  const diffCache = new WeakMap<object, Map<string, Promise<ApiDiffHunk[]>>>();
  /** Parsed hunks (with `region`) of a page/file, from the same patch the HunkIndex uses. Cached. */
  function diffHunks(d: ApiDeps, f: PrFile): Promise<ApiDiffHunk[]> {
    let m = diffCache.get(d);
    if (!m) diffCache.set(d, (m = new Map()));
    let p = m.get(f.filename);
    if (!p) {
      m.set(
        f.filename,
        (p = (async () => {
          const hunks = f.patch ? parseDiffHunks(f.patch) : [];
          if (hunks.length && isPagePath(f.filename, prefix)) {
            const fm = await fmInfo(d, f);
            for (const h of hunks) h.region = regionOf(h, fm);
          }
          return hunks;
        })()),
      );
    }
    return p;
  }

  // ---- binary metadata (T1.20): sizes and "used on", cached per deps instance ----
  const binCache = new WeakMap<object, Map<string, Promise<ApiBinary>>>();
  const baseSide = (f: PrFile) => (f.status === "added" ? undefined : (f.previous_filename ?? f.filename));
  const headSide = (f: PrFile) => (f.status === "removed" ? undefined : f.filename);
  const binaryKind = (f: PrFile): "image" | "other" | undefined => {
    if (imageMime(f.filename)) return "image";
    if (OTHER_BINARY_EXTS.has(extOf(f.filename))) return "other";
    // GitHub reported no patch and no changed lines (and it is not a plain rename): a binary we do not know by extension
    if (!f.patch && f.additions + f.deletions === 0 && f.status !== "renamed" && f.status !== "unchanged") return "other";
    return undefined;
  };
  function binaryInfo(d: ApiDeps, f: PrFile, kind: "image" | "other"): Promise<ApiBinary> {
    let m = binCache.get(d);
    if (!m) binCache.set(d, (m = new Map()));
    let p = m.get(f.filename);
    if (!p) {
      m.set(
        f.filename,
        (p = (async (): Promise<ApiBinary> => {
          const b: ApiBinary = { kind };
          const mime = imageMime(f.filename);
          if (mime) b.mime = mime;
          const bl = d.blobs;
          if (!bl) return b;
          const [hb, bb, refs] = await Promise.all([
            headSide(f) ? bl.size("head", headSide(f)!).catch(() => null) : null,
            baseSide(f) ? bl.size("base", baseSide(f)!).catch(() => null) : null,
            kind === "image" && f.status !== "removed" ? bl.references(f.filename).catch(() => []) : [],
          ]);
          if (hb !== null) b.headBytes = hb;
          if (bb !== null) b.baseBytes = bb;
          if (refs.length) {
            const used = await mapPool(refs, 8, async (r) => {
              const pg = isPagePath(r.path, prefix);
              const info = pg ? await pageInfo(d, { filename: r.path } as PrFile).catch(() => undefined) : undefined;
              const url = pg ? urlForPath(r.path, { prefix, frontmatterSlug: info?.slug }) : undefined;
              return url ? { path: r.path, url, ...(info?.title ? { title: info.title } : {}), line: r.line } : null;
            });
            const ok = used.filter((x): x is NonNullable<typeof x> => !!x);
            if (ok.length) b.usedOn = ok;
          }
          return b;
        })()),
      );
    }
    return p;
  }

  // ---- viewed buckets (T1.17) ----
  interface FileModel {
    hunks: Hunk[];
    hunkViewed: boolean[];
    /** all changes viewed (or the file itself, when it has no hunks) */
    viewed: boolean;
    gh: GithubViewedState | null;
  }
  /**
   * Local marks: viewedChanges[fingerprint] for changes; viewed[path] is the last explicit file-level result
   * (the only mark for files WITHOUT hunks). Seeding: when GitHub says VIEWED and nothing local was ever recorded for the
   * file, all its changes count as viewed. DISMISSED (changed since viewed) seeds nothing.
   */
  function fileModel(d: ApiDeps, st: ReturnType<StateStore["read"]>, f: PrFile, localPaths: Set<string>): FileModel {
    const hunks = d.index.get(f.filename)?.hunks ?? [];
    const gh = d.viewedStates?.get(f.filename) ?? null;
    const seeded = gh === "VIEWED" && st.viewed[f.filename] === undefined && !localPaths.has(f.filename);
    if (!hunks.length) {
      const v = st.viewed[f.filename] ?? seeded;
      return { hunks, hunkViewed: [], viewed: v, gh };
    }
    const hunkViewed = hunks.map((h) => seeded || !!st.viewedChanges[h.fingerprint!]);
    return { hunks, hunkViewed, viewed: hunkViewed.every(Boolean), gh };
  }
  const localPathsOf = (st: ReturnType<StateStore["read"]>) => new Set(Object.values(st.viewedChanges).map((v) => v.path));
  function progressOf(models: FileModel[]): ViewedProgress {
    let viewed = 0;
    let total = 0;
    for (const m of models) {
      if (!m.hunks.length) {
        total += 1;
        viewed += m.viewed ? 1 : 0;
      } else {
        total += m.hunks.length;
        viewed += m.hunkViewed.filter(Boolean).length;
      }
    }
    return { viewed, total };
  }

  async function buildState(): Promise<ApiState> {
    const d = await deps();
    // reads never wait on GitHub for the head: the last status (at most 30 s old) is served, a stale one is refreshed in the background.
    // Every write re-checks the heads itself, synchronously (assertCanCreate / freshHead / check), so this cannot let a write through.
    const drift = await d.drift.cached();
    if (drift.prHead && !sameSha(drift.prHead, d.pr.headRefOid)) {
      drift.indexStale = true;
      drift.indexedHead = d.pr.headRefOid;
    }
    const st = d.store.read();
    const slug = `${d.repo.owner}/${d.repo.name}`;
    const localPaths = localPathsOf(st);
    const models = new Map(d.files.map((f) => [f.filename, fileModel(d, st, f, localPaths)]));
    const files = await mapPool(d.files, 8, async (f): Promise<ApiFile> => {
      const model = models.get(f.filename)!;
      const page = isPagePath(f.filename, prefix) && f.status !== "removed";
      const info = page ? await pageInfo(d, f) : undefined;
      const fh = d.index.get(f.filename);
      const dh = fh?.hunks.length ? await diffHunks(d, f) : [];
      const fm = dh.some((x) => x.region === "frontmatter") ? await fmInfo(d, f) : undefined;
      const hunks: ApiHunk[] = (fh?.hunks ?? []).map((h: Hunk) => {
        const region = dh[h.index]?.region ?? "body";
        const keys = region === "frontmatter" && fm ? changedFrontmatterKeys(dh[h.index]!, fm.base, fm.head) : undefined;
        const sec = info ? sectionFor(info.headings, h.newStart) : null;
        return {
          index: h.index,
          newStart: h.newStart,
          newEnd: h.newEnd,
          addedLines: h.addedLines,
          removed: h.removed.map((r) => ({ afterNewLine: r.afterNewLine, oldStart: r.oldStart, count: r.lines.length })),
          sectionHeadingLine: sec?.line ?? null,
          sectionTitle: sec?.title ?? null,
          fingerprint: h.fingerprint ?? "",
          viewed: model.hunkViewed[h.index] ?? false,
          region,
          ...(keys?.length ? { frontmatterKeys: keys } : {}),
        };
      });
      const isPage = isPagePath(f.filename, prefix);
      const title = isPage ? (info?.title ?? titleFromPath(f.filename, prefixOf())) : undefined;
      const section = isPage ? await sectionOf(d, f.filename) : undefined;
      let previousTitle: string | undefined;
      if (isPage && f.status === "renamed" && f.previous_filename && isPagePath(f.previous_filename, prefix)) {
        const pt = await baseTitle(d, f.previous_filename);
        if (pt !== undefined && pt !== title) previousTitle = pt;
      }
      const url = isPage ? urlForPath(f.filename, { prefix, frontmatterSlug: info?.slug }) : undefined;
      const kind = binaryKind(f);
      const binary = kind ? await binaryInfo(d, f, kind) : undefined;
      const patch = !isPage && !kind && f.patch ? (f.patch.length > MAX_PATCH_CHARS ? f.patch.slice(0, f.patch.lastIndexOf("\n", MAX_PATCH_CHARS)) : f.patch) : undefined;
      const prevUrl = f.previous_filename && isPagePath(f.previous_filename, prefix) ? urlForPath(f.previous_filename, { prefix }) : undefined;
      return {
        path: f.filename,
        ...(f.previous_filename ? { previousPath: f.previous_filename } : {}),
        status: f.status,
        additions: f.additions,
        deletions: f.deletions,
        isPage,
        ...(title !== undefined ? { title } : {}),
        ...(previousTitle !== undefined ? { previousTitle } : {}),
        ...(section ? { section } : {}),
        ...(url ? { url } : {}),
        ...(prevUrl && prevUrl !== url ? { previousUrl: prevUrl } : {}),
        diffUrl: `https://github.com/${slug}/pull/${d.pr.number}/files#diff-${createHash("sha256").update(f.filename).digest("hex")}`,
        hunks,
        ...(binary ? { binary } : {}),
        ...(patch ? { patch } : {}),
        ...(f.status === "removed" ? { disabled: "deleted" as const } : {}),
        viewed: model.viewed,
        githubViewed: model.gh,
      };
    });
    return {
      binding: bindingOf(d),
      status: (channel.status?.() ?? { enabled: true }) as ApiState["status"],
      repo: slug,
      contentPrefix: prefix,
      pr: d.pr,
      prAuthor: { login: d.pr.author, avatarUrl: d.avatars?.author ?? "" },
      viewer: { login: d.viewer, avatarUrl: d.avatars?.viewer ?? "" },
      dryRun: d.dryRun,
      drift,
      files,
      drafts: st.drafts,
      reviewId: st.reviewId,
      rounds: st.rounds,
      progress: progressOf([...models.values()]),
      viewedEpoch: casOf(d).epoch,
      viewedVersions: Object.fromEntries([...casOf(d).ver].filter(([, v]) => v > 0)),
    };
  }

  // ---- body building (server is the single place) ----
  function buildBody(d: ApiDeps, draft: Pick<Draft, "side" | "kind" | "body" | "suggestion" | "quote" | "path" | "startLine" | "endLine" | "commitSha" | "draftId">): string {
    if (draft.side === "LEFT" && draft.suggestion !== undefined) throw new HttpError(422, "GitHub does not allow suggestions on removed lines");
    const text =
      draft.kind === "reply"
        ? draft.body
        : draft.kind === "line"
        ? formatLineBody({ body: draft.body, suggestion: draft.suggestion })
        : formatFileBody({ body: draft.body, quote: draft.quote, suggestion: draft.suggestion, owner: d.repo.owner, repo: d.repo.name, sha: draft.commitSha, path: draft.path, startLine: draft.startLine, endLine: draft.endLine });
    if (!text.trim()) throw new HttpError(422, "comment is empty");
    if (withMarker(draft.draftId, text).length > MAX_COMMENT_CHARS) {
      throw new HttpError(422, `comment body exceeds GitHub's ${MAX_COMMENT_CHARS} character limit`);
    }
    return text;
  }

  /**
   * Push one draft to the pending review (create review if needed). Must run inside exclusive().
   * `head` must be a PR head the caller has just verified (drift check); there is deliberately no default, because the
   * head cached in `d.pr` at startup can be stale in a server that kept running across a --refresh.
   */
  async function syncDraft(d: ApiDeps, draftId: string, head: string): Promise<Draft> {
    const cur = d.store.read().drafts.find((x) => x.draftId === draftId);
    if (!cur) throw new HttpError(404, "unknown draft");
    await d.store.update((s) => {
      const x = s.drafts.find((y) => y.draftId === draftId)!;
      x.status = "syncing";
      delete x.error;
    });
    try {
      const body = buildBody(d, cur);
      const review = await d.client.getOrCreatePendingReview(head);
      await d.store.update((s) => void (s.reviewId = review.id)); // so a failed/timed-out add can be looked up by marker
      if (cur.kind === "reply") {
        const r = await d.client.addReply({ draftId, threadId: cur.threadId!, body });
        return await d.store.update((s) => {
          const x = s.drafts.find((y) => y.draftId === draftId)!;
          x.status = "synced";
          x.ghCommentId = r.commentId;
          x.ghThreadId = cur.threadId;
          s.reviewId = review.id;
          return { ...x };
        });
      }
      const t = await d.client.addThread({
        draftId,
        path: cur.path,
        body,
        subjectType: cur.kind === "line" ? "LINE" : "FILE",
        ...(cur.kind === "line" ? { line: cur.endLine, startLine: cur.startLine, ...(cur.side === "LEFT" ? { side: "LEFT" as const } : {}) } : {}),
      });
      return await d.store.update((s) => {
        const x = s.drafts.find((y) => y.draftId === draftId)!;
        x.status = "synced";
        x.ghCommentId = t.commentId;
        x.ghThreadId = t.threadId;
        s.reviewId = review.id;
        return { ...x };
      });
    } catch (e) {
      const err = mapGitHubError(e);
      const draft = await d.store.update((s) => {
        const x = s.drafts.find((y) => y.draftId === draftId)!;
        x.status = "error";
        x.error = err.message;
        return { ...x };
      });
      throw new HttpError(err.status, err.message, { ...(err.details as object), draft });
    }
  }

  /**
   * Remote reconciliation: which synced drafts no longer have their marker on the remote pending review?
   * Comment ids that moved are corrected in state. Not available in DRY_RUN (the synthetic review has no remote state).
   */
  async function findMissing(d: ApiDeps): Promise<{ missing: MissingDraft[]; reviewStale: boolean }> {
    const st = d.store.read();
    const synced = st.drafts.filter((x) => x.status === "synced");
    const { review, comments } = await d.client.readPending().catch((e) => {
      const err = mapGitHubError(e);
      throw new HttpError(err.status, `Cannot verify the pending review on GitHub: ${err.message}`);
    });
    const byMarker = new Map<string, string>();
    for (const c of comments) {
      const id = extractDraftId(c.body);
      if (id) byMarker.set(id, c.id);
    }
    const missing: MissingDraft[] = [];
    const moved: Array<[string, string]> = [];
    for (const x of synced) {
      const remoteId = byMarker.get(x.draftId);
      if (!remoteId) missing.push({ draftId: x.draftId, path: x.path, line: x.endLine });
      else if (remoteId !== x.ghCommentId) moved.push([x.draftId, remoteId]);
    }
    if (moved.length) {
      await d.store.update((s) => {
        for (const [id, cid] of moved) Object.assign(s.drafts.find((x) => x.draftId === id)!, { ghCommentId: cid });
      });
    }
    return { missing, reviewStale: !review && synced.length > 0 };
  }

  const shortPath = (p: string) => (p.startsWith(prefixOf()) ? p.slice(prefixOf().length) : p);
  const sameSha = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  /**
   * Freshly checked PR head (drift check = local HEAD equals PR head, else 409). The head cached in `d.pr` at startup is
   * never trusted for submit/repair: after a --refresh and restart it can differ from what drafts were made on.
   */
  async function freshHead(d: ApiDeps): Promise<string> {
    const s = await d.drift.assertCanCreate();
    return s.prHead!;
  }
  const toStale = (x: Draft): StaleDraft => ({ draftId: x.draftId, path: x.path, line: x.endLine, commitSha: x.commitSha });

  /** What a page is bound to: the PR it was loaded for. Not a secret; it only has to match the server's active PR. */
  const bindingOf = (d: ApiDeps): string => `${d.repo.owner}/${d.repo.name}#${d.pr.number}`;
  const reloadRequired = (pr: number | null): HttpError =>
    new HttpError(409, pr === null ? "This review has no PR now. Reload." : `This review is now for PR #${pr}. Reload.`, { code: "reload-required", pr });
  /** Writes: the dependency instance the request captured must still be the active one once it holds the mutex. Nothing is written otherwise. */
  const current = async (d: ApiDeps): Promise<void> => {
    const active = depsP ? await depsP.catch(() => undefined) : undefined;
    if (active !== d) throw reloadRequired(active ? active.pr.number : null);
  };
  /** Pages send the binding they got from GET /state; routes called without `headers` (in-process callers, tests) are not bound. */
  const route = (spec: string, h: (ctx: RouteCtx) => Promise<RouteResult>) => {
    const [m, p] = spec.split(" ") as [string, string];
    channel.route(m, p, async (ctx) => {
      const headers = ctx.headers;
      if (headers) {
        const given = headers[BINDING_HEADER];
        const firstLoad = spec === "GET /state" || spec === "POST /redetect";
        if (typeof given === "string" || !firstLoad) {
          const d = await deps();
          if (given !== bindingOf(d)) throw reloadRequired(d.pr.number);
        } else if (spec === "POST /redetect" && depsP && (await depsP.catch(() => undefined))) {
          // an unbound page may only ask for detection while there is no PR (the "no PR" Retry)
          throw reloadRequired((await deps()).pr.number);
        }
      }
      return h(ctx);
    });
  };

  route("GET /state", async () => ({ body: await buildState() }));

  route("GET /checkout", async () => {
    const d = await deps();
    const body: CheckoutStatus = d.checkout
      ? await d.checkout.status()
      : { branch: null, head: null, changed: false, pr: null, reviewing: d.pr.number, pinned: true, checkedAt: new Date().toISOString() };
    return { body };
  });

  // Detection is throttled: one real run at a time, and at most one per checkout fingerprint (branch + HEAD) per window.
  // Retry and Reload both end up here; inside the window they get the answer already known, without running gh.
  const REDETECT_WINDOW_MS = 10_000;
  const nowMs = () => (opts.now ? opts.now().getTime() : Date.now());
  let redetecting: Promise<RouteResult> | undefined;
  let lastDetect: { fp: string; at: number } | undefined;
  /** Drop the PR data (and a remembered "no PR") and detect again for the checkout as it is now. Nothing is written to GitHub. */
  route("POST /redetect", async () => {
    if (redetecting) return redetecting;
    const run_ = async (): Promise<RouteResult> => {
      const co = await readCheckout(run, opts.root);
      const fp = `${co.branch ?? "(detached)"}@${co.sha ?? "?"}`;
      if (lastDetect && lastDetect.fp === fp && nowMs() - lastDetect.at < REDETECT_WINDOW_MS) return { body: await buildState() };
      return exclusive(async () => {
        if (submitting) throw new HttpError(409, "a submit is in flight; try again when it has finished");
        lastDetect = { fp, at: nowMs() };
        const old = await depsP?.catch(() => undefined);
        old?.drift.stop();
        depsP = undefined;
        noPr = undefined;
        threadsCache = undefined;
        return { body: await buildState() };
      });
    };
    const p = run_();
    redetecting = p;
    try {
      return await p;
    } finally {
      redetecting = undefined;
    }
  });

  const rangeOf = (q: URLSearchParams) => {
    const start = int(q.get("start"), "start");
    const end = q.get("end") === null ? start : int(q.get("end"), "end");
    if (end < start) throw new HttpError(422, "end must be >= start");
    return { start, end };
  };

  route("GET /classify", async ({ query }) => {
    const d = await deps();
    const path = str(query.get("path"), "path");
    const { start, end } = rangeOf(query);
    const sideQ = query.get("side");
    if (sideQ !== null && sideQ !== "LEFT" && sideQ !== "RIGHT") throw new HttpError(422, "side must be LEFT or RIGHT");
    const c = sideQ === "LEFT" ? d.index.classifyLeft(path, start, end) : d.index.classify(path, start, end);
    const body: ClassifyResponse = c.kind === "line" ? { kind: "line" } : { kind: c.kind, reason: c.reason };
    return { body };
  });

  route("GET /source", async ({ query }) => {
    const d = await deps();
    const f = inPr(d, str(query.get("path"), "path"));
    if (f.status === "removed") throw new HttpError(422, "file is deleted in this PR");
    const { start, end } = rangeOf(query);
    const text = (await source(d, f.filename)).replace(/\r\n/g, "\n").replace(/\n$/, "");
    const all = text.split("\n");
    if (end > all.length) throw new HttpError(422, `range ${start}-${end} is beyond the end of the file (${all.length} lines)`);
    const body: SourceResponse = { path: f.filename, start, end, lines: all.slice(start - 1, end) };
    return { body };
  });

  route("GET /source/enclosing", async ({ query }) => {
    const d = await deps();
    const f = inPr(d, str(query.get("path"), "path"));
    if (f.status === "removed") throw new HttpError(422, "file is deleted in this PR");
    if (!/\.mdx?$/i.test(f.filename)) throw new HttpError(422, "only .md/.mdx files have enclosing blocks");
    const line = int(query.get("line"), "line");
    const e = await findEnclosing(f.filename, await source(d, f.filename), line);
    const body: EnclosingResponse = { path: f.filename, ...e };
    return { body };
  });

  const MAX_DIFF_BYTES = 1_000_000;
  route("GET /diff", async ({ query }) => {
    const d = await deps();
    const f = inPr(d, str(query.get("path"), "path"));
    const hunks = await diffHunks(d, f);
    const body: DiffResponse = { path: f.filename, ...(f.previous_filename ? { previousPath: f.previous_filename } : {}), hunks };
    if (Buffer.byteLength(JSON.stringify(body)) > MAX_DIFF_BYTES) {
      const slug = `${d.repo.owner}/${d.repo.name}`;
      throw new HttpError(413, "this diff is too large to show here; open it on GitHub", {
        diffUrl: `https://github.com/${slug}/pull/${d.pr.number}/files#diff-${createHash("sha256").update(f.filename).digest("hex")}`,
      });
    }
    return { body };
  });

  route("GET /blob", async ({ query }) => {
    const d = await deps();
    const f = inPr(d, str(query.get("path"), "path"));
    const side = query.get("side");
    if (side !== "head" && side !== "base") throw new HttpError(422, "side must be head or base");
    const type = imageMime(f.filename);
    if (!type) throw new HttpError(415, "only allowlisted image types are served (svg, png, jpg, gif, webp, avif)");
    const at = side === "head" ? headSide(f) : baseSide(f);
    if (!at) throw new HttpError(404, side === "head" ? "the file is deleted in this PR: no head version" : "the file is added in this PR: no base version");
    if (!d.blobs) throw new HttpError(404, "file contents are not available");
    // renames: the base side keeps the old path, whose type must be allowlisted too
    const typeAt = imageMime(at);
    if (!typeAt) throw new HttpError(415, "only allowlisted image types are served");
    const size = await d.blobs.size(side as BlobSide, at);
    if (size === null) throw new HttpError(404, `no ${side} version of this file`);
    if (size > MAX_BLOB_BYTES) throw new HttpError(413, `file is larger than ${MAX_BLOB_BYTES / 1024 / 1024} MB`, { size });
    const data = await d.blobs.read(side as BlobSide, at);
    if (!data) throw new HttpError(404, `no ${side} version of this file`);
    if (data.length > MAX_BLOB_BYTES) throw new HttpError(413, `file is larger than ${MAX_BLOB_BYTES / 1024 / 1024} MB`);
    return { raw: { contentType: typeAt, data } };
  });

  route("POST /drafts", async ({ body }) => {
    const d = await deps();
    const b = obj(body) as Partial<CreateDraftRequest>;
    const f = inPr(d, str(b.path, "path"));
    if (b.subject !== undefined && b.subject !== "file") throw new HttpError(422, 'subject must be "file" when given');
    const wholeFile = b.subject === "file";
    if (b.side !== undefined && b.side !== "LEFT") throw new HttpError(422, 'side must be "LEFT" when given (omit it for the default RIGHT side)');
    const left = b.side === "LEFT";
    if (left && wholeFile) throw new HttpError(422, "side applies to line comments, not whole-file comments");
    if (left && b.suggestion !== undefined) throw new HttpError(422, "GitHub does not allow suggestions on removed lines");
    // whole-file comments are not line-anchored: the range is ignored (stored as 0) and the hunk index is not consulted
    const startLine = wholeFile ? 0 : int(b.startLine, "startLine");
    const endLine = wholeFile ? 0 : int(b.endLine, "endLine");
    if (endLine < startLine) throw new HttpError(422, "endLine must be >= startLine");
    const comment = str(b.body, "body", b.suggestion !== undefined);
    const suggestion = optStr(b.suggestion, "suggestion");
    const quote = optStr(b.quote, "quote");
    const cls: { kind: "line" | "file" | "disabled"; reason?: string } = wholeFile ? (f.status === "removed" ? { kind: "disabled", reason: "deleted" } : { kind: "file", reason: "whole-file" }) : left ? d.index.classifyLeft(f.filename, startLine, endLine) : d.index.classify(f.filename, startLine, endLine);
    if (cls.kind === "disabled") throw new HttpError(422, cls.reason === "deleted" ? "deleted files cannot take comments" : "path is not part of the PR");

    if (left && cls.kind !== "line") {
      throw new HttpError(422, cls.reason === "spans-hunks" ? "old-side range spans more than one change; pick lines inside one change" : "old-side lines must be deleted or context lines inside one change of the diff");
    }
    return exclusive(async () => { await current(d);
      // 409 on drift, or when the head cached at startup is no longer the PR head; `head` is the freshly verified one
      const head = (await d.drift.assertCanCreate(d.pr.headRefOid)).prHead!;
      const kind = cls.kind === "line" ? "line" : "file";
      const draft: Draft = {
        draftId: randomUUID(),
        path: f.filename,
        startLine,
        endLine,
        kind,
        ...(left ? { side: "LEFT" as const } : {}),
        body: comment,
        ...(suggestion !== undefined ? { suggestion } : {}),
        ...(quote !== undefined ? { quote } : {}),
        commitSha: head,
        createdAt: (opts.now ? localIso(opts.now()) : localIso()),
        status: "syncing",
      };
      buildBody(d, draft); // 422 before anything is persisted
      await d.store.update((s) => void s.drafts.push(draft));
      const synced = await syncDraft(d, draft.draftId, head);
      const resp: CreateDraftResponse = { draft: synced, classification: cls.kind === "line" ? { kind: "line" } : { kind: "file", reason: cls.reason }, ...(d.dryRun ? { dryRun: true } : {}) };
      return { status: 200, body: resp };
    });
  });

  route("POST /drafts/update", async ({ body }) => {
    const d = await deps();
    const b = obj(body) as Partial<UpdateDraftRequest>;
    const id = str(b.draftId, "draftId");
    const suggestion = optStr(b.suggestion, "suggestion");
    const comment = str(b.body, "body", suggestion !== undefined);
    return exclusive(async () => { await current(d);
      const cur = d.store.read().drafts.find((x) => x.draftId === id);
      if (!cur) throw new HttpError(404, "unknown draft");
      if (cur.side === "LEFT" && suggestion !== undefined) throw new HttpError(422, "GitHub does not allow suggestions on removed lines"); // before any state change or GitHub call
      const next: Draft = { ...cur, body: comment, suggestion };
      if (suggestion === undefined) delete next.suggestion;
      const text = buildBody(d, next);
      if (!cur.ghCommentId) {
        // never reached GitHub (local/error): retrying the sync creates a new thread, so it is held to the same rule as
        // submit/repair: only on the freshly verified PR head, never on the head cached at startup.
        const isReply = cur.kind === "reply";
        // replies are not anchored to lines: no drift check, and the commit they were made on is irrelevant
        const head = isReply ? ((await d.drift.check()).prHead ?? (() => { throw new HttpError(502, "cannot determine the PR head commit"); })()) : await freshHead(d); // 409 on drift, before any write
        if (!isReply && cur.commitSha.toLowerCase() !== head.toLowerCase()) {
          throw new HttpError(
            409,
            `this draft was made on an older commit (${cur.commitSha.slice(0, 7)}); delete it and add it again on the current commit`,
            { stale: [toStale(cur)] },
          );
        }
        // store the edit and retry the sync
        await d.store.update((s) => void Object.assign(s.drafts.find((x) => x.draftId === id)!, { body: next.body, suggestion: next.suggestion }));
        const synced = await syncDraft(d, id, head);
        return { body: { draft: synced, ...(d.dryRun ? { dryRun: true } : {}) } satisfies UpdateDraftResponse };
      }
      try {
        await d.client.updateComment(cur.ghCommentId, id, text);
      } catch (e) {
        const err = mapGitHubError(e);
        throw new HttpError(err.status, err.message);
      }
      const draft = await d.store.update((s) => {
        const x = s.drafts.find((y) => y.draftId === id)!;
        x.body = next.body;
        if (suggestion === undefined) delete x.suggestion;
        else x.suggestion = suggestion;
        x.status = "synced";
        delete x.error;
        return { ...x };
      });
      if (draft.kind === "reply") {
        await patchThreads(d, (r) => {
          for (const t of r.threads) for (const c of t.comments) if (c.id === draft.ghCommentId) c.body = draft.body;
        });
      }
      return { body: { draft, ...(d.dryRun ? { dryRun: true } : {}) } satisfies UpdateDraftResponse };
    });
  });

  route("POST /drafts/delete", async ({ body }) => {
    const d = await deps();
    const id = str((obj(body) as Partial<DeleteDraftRequest>).draftId, "draftId");
    return exclusive(async () => { await current(d);
      const st = d.store.read();
      const cur = st.drafts.find((x) => x.draftId === id);
      if (!cur) throw new HttpError(404, "unknown draft");
      try {
        let commentId = cur.ghCommentId;
        if (!commentId && st.reviewId) {
          // a failed/timed-out create may still have produced the thread: look it up by marker
          (d.client as any).reviewId = st.reviewId;
          commentId = (await d.client.findCommentByMarker(id))?.id;
        }
        if (commentId) await d.client.deleteComment(commentId);
      } catch (e) {
        const err = mapGitHubError(e);
        throw new HttpError(err.status, err.message);
      }
      await d.store.update((s) => void (s.drafts = s.drafts.filter((x) => x.draftId !== id)));
      if (cur.kind === "reply" && cur.ghCommentId) {
        await patchThreads(d, (r) => {
          for (const t of r.threads) t.comments = t.comments.filter((c) => c.id !== cur.ghCommentId);
        });
      }
      return { body: { ok: true, ...(d.dryRun ? { dryRun: true } : {}) } };
    });
  });

  route("POST /submit", async ({ body }) => {
    const d = await deps();
    const b = obj(body) as Partial<SubmitRequest>;
    const event = b.event as ReviewEvent;
    if (!DOCS_STATUS.includes(event as any)) throw new HttpError(422, "event must be COMMENT, APPROVE or REQUEST_CHANGES");
    const text = str(b.body ?? "", "body", true);
    if (submitting) throw new HttpError(409, "a submit is already in flight");
    submitting = true;
    try {
      return await exclusive(async () => { await current(d);
        // GitHub does not allow suggestions on removed lines: refuse before ANY GitHub call, whatever the draft's sync status
        // (a draft stored before the update path refused them may be marked synced and would otherwise go out untouched).
        const badLeft = d.store.read().drafts.filter((x) => x.side === "LEFT" && x.suggestion !== undefined);
        if (badLeft.length) {
          throw new HttpError(
            409,
            `${badLeft.length} comment(s) on removed lines carry a suggestion, which GitHub does not allow: ${badLeft.map((x) => `${shortPath(x.path)} line ${x.endLine} (removed)`).join("; ")}. Nothing was submitted. Edit each one and save it without a suggestion, or delete it.`,
            { leftSuggestions: badLeft.map((x) => ({ draftId: x.draftId, path: x.path, line: x.endLine })) },
          );
        }
        const head = await freshHead(d); // 409 on drift; the PR head as just verified
        const all = d.store.read().drafts;
        const stale = all.filter((x) => x.kind !== "reply" && !sameSha(x.commitSha, head)); // replies are not anchored: any commit is fine
        // unsynced drafts on an older commit are never synced: block, no write
        const staleUnsynced = stale.filter((x) => x.status !== "synced");
        if (staleUnsynced.length) {
          const failed = staleUnsynced.map((x) => ({ draftId: x.draftId, error: "draft was made on an older commit" }));
          throw new HttpError(409, `${failed.length} draft(s) were made on an older commit and are not synced to GitHub; delete or recreate them, then submit again`, { failed });
        }
        // synced drafts on an older commit: only with explicit consent (they stay on their original commit)
        const staleSynced = stale.filter((x) => x.status === "synced");
        if (staleSynced.length && b.acknowledgeStale !== true) {
          const details: SubmitBlockedDetails = { missing: [], reviewStale: false, repair: "POST /submit/repair", stale: staleSynced.map(toStale), acknowledge: "resubmit with acknowledgeStale: true" };
          throw new HttpError(
            409,
            `${staleSynced.length} comment(s) were made on an older commit than the PR head. Nothing was submitted. They stay on their original commit and GitHub may show them as outdated.`,
            details,
          );
        }
        // reconcile: retry unsynced drafts (all are on the current head here), or block
        const pending = all.filter((x) => x.status !== "synced");
        const failed: Array<{ draftId: string; error: string }> = [];
        for (const x of pending) {
          try {
            await syncDraft(d, x.draftId, head);
          } catch (e) {
            failed.push({ draftId: x.draftId, error: (e as Error).message });
          }
        }
        if (failed.length) throw new HttpError(409, `${failed.length} draft(s) are not synced to GitHub; fix or delete them, then submit again`, { failed });

        // remote reconciliation: every synced draft must still exist on the pending review. Block (nothing posted) otherwise.
        if (!d.dryRun) {
          const { missing, reviewStale } = await findMissing(d);
          if (missing.length) {
            const details: SubmitBlockedDetails = { missing, reviewStale, repair: "POST /submit/repair" };
            throw new HttpError(
              409,
              `${missing.length} comment(s) no longer exist on your pending GitHub review${reviewStale ? " (the review itself was deleted)" : ""}. Nothing was submitted. Repair them (re-adds from your drafts), review, then submit again.`,
              details,
            );
          }
        }

        const st = d.store.read();
        const review = await d.client.getOrCreatePendingReview(head);
        let result;
        try {
          result = await d.client.submit(event, text);
        } catch (e) {
          const err = mapGitHubError(e); // e.g. "Can not approve your own pull request"; the review stays PENDING
          throw new HttpError(err.status, err.message, { reviewStillPending: true });
        }
        const round = { reviewId: review.id, event, submittedAt: opts.now ? localIso(opts.now()) : localIso(), url: result.url, draftIds: st.drafts.map((x) => x.draftId) };
        await d.store.update((s) => {
          s.rounds.push(round);
          s.drafts = [];
          s.reviewId = null;
        });
        threadsCache = undefined; // the submitted comments are no longer pending: refetch on the next GET /threads
        const resp: SubmitResponse = { round, url: result.url, remoteCheck: d.dryRun ? "skipped-dry-run" : "ok", ...(d.dryRun ? { dryRun: true } : {}) };
        return { body: resp };
      });
    } finally {
      submitting = false;
    }
  });

  route("GET /threads", async ({ query }) => {
    const d = await deps();
    const refresh = query.get("refresh") === "1";
    const { data, fresh } = await cachedThreads(d, refresh);
    const body: ThreadsResponse = { ...data, cached: !fresh };
    return { body };
  });

  route("POST /threads/reply", async ({ body }) => {
    const d = await deps();
    const b = obj(body) as Partial<ReplyRequest>;
    const threadId = str(b.threadId, "threadId");
    const text = str(b.body, "body");
    if (!text.trim()) throw new HttpError(422, "reply is empty");
    return exclusive(async () => { await current(d);
      const t = await threadOf(d, threadId);
      if (!t.viewerCanReply) throw new HttpError(422, "you cannot reply to this thread");
      // The pending review (if it has to be created) needs a commit: use the PR head as GitHub reports it right now. Replies are not anchored to lines, so there is no drift check.
      const head = (await d.drift.check()).prHead;
      if (!head) throw new HttpError(502, "cannot determine the PR head commit");
      const line = t.line ?? t.originalLine ?? 0;
      const draft: Draft = {
        draftId: randomUUID(), path: t.path, startLine: t.startLine ?? line, endLine: line, kind: "reply", body: text, threadId,
        commitSha: head, createdAt: opts.now ? localIso(opts.now()) : localIso(), status: "syncing",
      };
      buildBody(d, draft); // 422 (length) before anything is persisted
      await d.store.update((s) => void s.drafts.push(draft));
      const synced = await syncDraft(d, draft.draftId, head);
      await patchThreads(d, (r) => {
        r.threads.find((x) => x.id === threadId)?.comments.push({
          id: synced.ghCommentId!, author: { login: d.viewer, avatarUrl: d.avatars?.viewer ?? "", type: "User" }, body: text, createdAt: new Date().toISOString(), url: "", pending: true,
        });
      });
      const resp: ReplyResponse = { draft: synced, ...(d.dryRun ? { dryRun: true } : {}) };
      return { body: resp };
    });
  });

  route("POST /threads/resolve", async ({ body }) => {
    const d = await deps();
    const b = obj(body) as Partial<ResolveRequest>;
    const threadId = str(b.threadId, "threadId");
    if (typeof b.resolved !== "boolean") throw new HttpError(422, "resolved must be a boolean");
    const want = b.resolved;
    return exclusive(async () => { await current(d);
      const t = await threadOf(d, threadId);
      if (t.isResolved === want) return { body: { threadId, isResolved: want, changed: false, ...(d.dryRun ? { dryRun: true } : {}) } satisfies ResolveResponse };
      if (want ? !t.viewerCanResolve : !t.viewerCanUnresolve) throw new HttpError(422, `you are not allowed to ${want ? "resolve" : "unresolve"} this thread`);
      let isResolved: boolean;
      try {
        isResolved = await d.client.setThreadResolved(threadId, want);
      } catch (e) {
        throw mapGitHubError(e);
      }
      await patchThreads(d, (r) => {
        const x = r.threads.find((y) => y.id === threadId);
        if (x) x.isResolved = isResolved;
      });
      return { body: { threadId, isResolved, changed: true, ...(d.dryRun ? { dryRun: true } : {}) } satisfies ResolveResponse };
    });
  });

  route("POST /viewed", async ({ body }) => {
    const d = await deps();
    const b = obj(body) as Partial<ViewedRequest>;
    if (typeof b.viewed !== "boolean") throw new HttpError(422, "viewed must be a boolean");
    const arr = (v: unknown, name: string): string[] => {
      if (v === undefined) return [];
      if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new HttpError(422, `${name} must be an array of strings`);
      return v as string[];
    };
    const fps = arr(b.fingerprints, "fingerprints");
    const paths = arr(b.paths, "paths");
    if (!fps.length && !paths.length) throw new HttpError(422, "fingerprints or paths required");
    if (fps.length + paths.length > 5000) throw new HttpError(422, "too many entries");
    const owner = new Map<string, string>(); // fingerprint -> path
    for (const f of d.files) for (const h of d.index.get(f.filename)?.hunks ?? []) owner.set(h.fingerprint!, f.filename);
    const unknownFps = fps.filter((x) => !owner.has(x));
    const unknownPaths = paths.filter((x) => !d.files.some((f) => f.filename === x));
    if (unknownFps.length || unknownPaths.length) {
      throw new HttpError(422, "unknown fingerprint or path: not part of this PR", { unknownFingerprints: unknownFps, unknownPaths });
    }
    const want = b.viewed;
    // Compare-and-set data (see ViewedRequest.cas), validated as input: an object with exactly one entry per unit this request touches (a
    // change per fingerprint, every change of a path, or the file itself when it has no changes) and nothing else; every value
    // { base: integer 0..2^31, epoch: integer 1..2^31, id: short token }.
    const unitsOfPath = (p: string) => {
      const hs = (d.index.get(p)?.hunks ?? []).map((h) => `f:${h.fingerprint!}`);
      return hs.length ? hs : [`p:${p}`];
    };
    let cas: Map<string, { base: number; epoch: number; id: string; supersedes?: string[] }> | null = null;
    if (b.cas !== undefined) {
      const o = b.cas as unknown;
      if (!o || typeof o !== "object" || Array.isArray(o)) throw new HttpError(422, "cas must be an object");
      const wantUnits = new Set([...fps.map((x) => `f:${x}`), ...paths.flatMap(unitsOfPath)]);
      cas = new Map();
      for (const k of Object.keys(o)) {
        const v = (o as Record<string, any>)[k];
        if (!wantUnits.has(k)) throw new HttpError(422, "cas has a key that is not a unit of this request");
        const int = (x: unknown, lo: number) => typeof x === "number" && Number.isSafeInteger(x) && x >= lo && x <= 2 ** 31;
        const idOk = (x: unknown): x is string => typeof x === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(x);
        if (!v || typeof v !== "object" || !int(v.base, 0) || !int(v.epoch, 1) || !idOk(v.id)) throw new HttpError(422, "cas entries must be { base, epoch, id }");
        if (v.supersedes !== undefined) {
          const sup = v.supersedes as unknown;
          if (!Array.isArray(sup) || sup.length < 1 || sup.length > 8 || !sup.every(idOk) || new Set(sup).size !== sup.length || sup.includes(v.id)) {
            throw new HttpError(422, "cas supersedes must be 1 to 8 distinct ids other than the entry's own");
          }
        }
        if (Object.keys(v).some((x) => !["base", "epoch", "id", "supersedes"].includes(x))) throw new HttpError(422, "cas entries must be { base, epoch, id, supersedes? }");
        cas.set(k, { base: v.base, epoch: v.epoch, id: v.id, ...(v.supersedes !== undefined ? { supersedes: v.supersedes } : {}) });
      }
      if (cas.size !== wantUnits.size) throw new HttpError(422, "cas must have one entry per unit");
    }

    return exclusive(async () => { await current(d);
      // Checked here, after the mutex is acquired and immediately before the first write: a request that queued behind a slow
      // write must not act on a head verified before the wait. Viewed is not line-anchored, so local checkout drift is
      // irrelevant, but old fingerprints stay "known" after a push, so a newer remote head than the indexed one means
      // unseen changes could be marked Viewed on GitHub: 409 / 502 before any write.
      const verifyHead = async () => {
        const prHead = (await d.drift.check()).prHead;
        if (!prHead) throw new HttpError(502, "Cannot verify the PR head on GitHub; nothing was changed");
        if (!sameSha(prHead, d.pr.headRefOid)) {
          throw new HttpError(409, "The PR was updated since this review was loaded. Reload (npm run review -- <n> --refresh); nothing was marked.", { reason: "pr-updated", indexedHead: d.pr.headRefOid, prHead });
        }
      };
      await verifyHead();
      const affectedAll = [...new Set([...fps.map((x) => owner.get(x)!), ...paths])];
      const at = opts.now ? localIso(opts.now()) : localIso();

      // Optimistic concurrency (compare-and-set), decided here inside the mutex. Every Viewed unit has a server-side version that grows by
      // one with each applied write. An intent carries the version and epoch the client last saw plus a unique id. It is applied only when the
      // epoch is this server's and the base equals the unit's current version. An id this server already applied is a replay: acknowledged,
      // not applied again. Anything else is a CONFLICT: nothing is written, the page is told, the current version comes back. No client
      // clock is involved, so delayed or reordered requests can never win over a newer write.
      const cs = casOf(d);
      const conflicts = new Set<string>();
      const dupAt = new Map<string, number>(); // replayed ids: the version each was applied at
      const badUnits = new Set<string>(); // conflicting or cancelled units: no version is handed out for them
      const cancelled = new Set<string>(); // paths with an entry whose id was cancelled by a newer intent (it never applied and never will)
      const tombstones: Array<[string, string]> = []; // [unit, id]: recorded together with the write that cancels it
      const verdict = (unit: string, path: string): "apply" | "dup" | "conflict" | "cancelled" => {
        if (!cas) return "apply";
        const c = cas.get(unit)!;
        if (c.epoch !== cs.epoch) return conflicts.add(path), badUnits.add(unit), "conflict";
        if (cs.tomb.get(unit)?.includes(c.id)) return cancelled.add(path), badUnits.add(unit), "cancelled"; // superseded before it ever arrived: writes nothing
        const was = cs.applied.get(unit)?.find((x) => x.id === c.id);
        if (was) return dupAt.set(unit, was.at), "dup";
        // Every listed earlier request this server has NOT applied (lost, or still on its way) never will be: expect the version without each of
        // them, and cancel them together with this write.
        const unapplied = (c.supersedes ?? []).filter((x) => !cs.applied.get(unit)?.some((a) => a.id === x));
        if ((cs.ver.get(unit) ?? 0) !== c.base - unapplied.length) return conflicts.add(path), badUnits.add(unit), "conflict";
        for (const x of unapplied) if (!cs.tomb.get(unit)?.includes(x)) tombstones.push([unit, x]);
        return "apply";
      };
      const applyFps: string[] = [];
      const applyPaths: string[] = [];
      const record: string[] = []; // units that were applied: their version grows after the write succeeded
      const skippedBy = new Map<string, number>();
      const totalBy = new Map<string, number>();
      const tally = (p: string, ok: boolean) => {
        totalBy.set(p, (totalBy.get(p) ?? 0) + 1);
        if (!ok) skippedBy.set(p, (skippedBy.get(p) ?? 0) + 1);
      };
      for (const fp of fps) {
        const ok = verdict(`f:${fp}`, owner.get(fp)!) === "apply";
        tally(owner.get(fp)!, ok);
        if (ok) {
          applyFps.push(fp);
          record.push(`f:${fp}`);
        }
      }
      const pathUnits = new Map<string, string[]>(); // path entry -> the units it applies to (hunk fingerprints, or itself)
      for (const p of paths) {
        const units = unitsOfPath(p);
        const okUnits = units.filter((u) => verdict(u, p) === "apply");
        tally(p, okUnits.length > 0);
        if (okUnits.length) {
          applyPaths.push(p);
          pathUnits.set(p, okUnits);
          record.push(...okUnits);
        }
      }
      const superseded = new Set([...totalBy].filter(([p, n]) => skippedBy.get(p) === n).map(([p]) => p));
      const affected = affectedAll.filter((p) => !superseded.has(p));

      if (applyFps.length || applyPaths.length) await d.store.update((s) => {
        const local = localPathsOf(s);
        // materialise GitHub-seeded state first, so unchecking ONE change of a seeded file keeps the others checked
        for (const p of affected) {
          const f = d.files.find((x) => x.filename === p)!;
          const m = fileModel(d, s, f, local);
          if (m.hunks.length && m.hunkViewed.every(Boolean) && !m.hunks.every((h) => s.viewedChanges[h.fingerprint!])) {
            for (const h of m.hunks) s.viewedChanges[h.fingerprint!] = { path: p, at };
          }
        }
        const set = (fp: string, path: string) => {
          if (want) s.viewedChanges[fp] = s.viewedChanges[fp] ?? { path, at };
          else delete s.viewedChanges[fp];
        };
        for (const fp of applyFps) set(fp, owner.get(fp)!);
        for (const p of applyPaths) {
          const hs = d.index.get(p)?.hunks ?? [];
          const mine = new Set(pathUnits.get(p));
          if (hs.length) for (const h of hs) { if (mine.has(`f:${h.fingerprint!}`)) set(h.fingerprint!, p); }
          else s.viewed[p] = want;
        }
        // remember the explicit file-level outcome so a failed GitHub sync can never re-seed a change the user unchecked
        const after = localPathsOf(s);
        for (const p of affected) {
          const f = d.files.find((x) => x.filename === p)!;
          s.viewed[p] = fileModel(d, { ...s, viewed: { ...s.viewed, [p]: s.viewed[p] ?? false } }, f, after).viewed;
        }
      });

      for (const unit of record) {
        const after = (cs.ver.get(unit) ?? 0) + 1;
        cs.ver.set(unit, after);
        if (cas) cs.applied.set(unit, [...(cs.applied.get(unit) ?? []), { id: cas.get(unit)!.id, at: after }].slice(-8)); // remember the version it applied AT
      }
      // tombstones only for writes that really happened (a conflicting request cancels nothing); bounded
      for (const [unit, id] of tombstones) {
        if (!record.includes(unit)) continue;
        cs.tomb.set(unit, [...(cs.tomb.get(unit) ?? []), id].slice(-16));
      }
      const st = d.store.read();
      const local = localPathsOf(st);
      const results: ViewedFileResult[] = [];
      // GitHub only has per-file Viewed: sync on transitions only (no redundant calls). All transitions of this request go out
      // as ONE GraphQL request (aliased mutations); failures come back per file, local state is kept either way.
      const models = new Map(affected.map((p) => [p, fileModel(d, st, d.files.find((x) => x.filename === p)!, local)] as const));
      const flips = affected.flatMap((p) => {
        const m = models.get(p)!;
        const gh = d.viewedStates?.get(p) ?? null;
        return (m.viewed && gh !== "VIEWED") || (!m.viewed && gh === "VIEWED") ? [{ path: p, viewed: m.viewed }] : [];
      });
      let failed = new Map<string, string>();
      let aborted: unknown;
      if (flips.length) {
        try {
          // The head was verified just above (chunk 0). Every further chunk (more than 50 files) re-checks the head AND that this
          // request still belongs to the active review, inside the mutex, before it is sent. A failed check stops the batch: chunks
          // already sent keep their outcome, unsent files come back failed, and the 409 is then answered below.
          ({ failed, aborted } = await d.client.setFilesViewed(flips, async () => {
            await current(d);
            await verifyHead();
          }));
        } catch (e) {
          const msg = mapGitHubError(e).message;
          failed = new Map(flips.map((x) => [x.path, msg]));
        }
        for (const x of flips) if (!failed.has(x.path)) d.viewedStates?.set(x.path, x.viewed ? "VIEWED" : "UNVIEWED");
      }
      if (aborted) throw aborted;
      for (const p of affectedAll) {
        const syncError = failed.get(p);
        const viewed = models.get(p)?.viewed ?? fileModel(d, st, d.files.find((x) => x.filename === p)!, local).viewed;
        results.push({ path: p, viewed, githubViewed: d.viewedStates?.get(p) ?? null, ...(syncError ? { syncError } : {}), ...(conflicts.has(p) ? { conflict: true } : {}), ...(cancelled.has(p) ? { cancelled: true } : {}) });
      }
      const all = d.files.map((f) => fileModel(d, st, f, local));
      const touched = new Set([...fps.map((x) => `f:${x}`), ...paths.flatMap(unitsOfPath)]);
      const versions: Record<string, number> = {};
      // A version is handed out only where it is THIS request's own outcome: the version right after its write, or, for a replay, the version
      // that id applied at (never the current one: a newer version means someone else wrote since). Conflicting and cancelled units get none,
      // so the page can never take a base from a response that does not confirm its own write.
      for (const u of touched) if (!badUnits.has(u)) versions[u] = dupAt.get(u) ?? cs.ver.get(u) ?? 0;
      const resp: ViewedResponse = { files: results, progress: progressOf(all), epoch: cs.epoch, versions, ...(d.dryRun ? { dryRun: true } : {}) };
      return { body: resp };
    });
  });

  /**
   * What happened to intents whose answer was lost: for each { unit, id }, whether this server APPLIED the id, CANCELLED it (a newer intent
   * superseded it before it arrived) or has not seen it, plus the unit's current version. Read-only, but it runs behind the write mutex so
   * it sees every request that arrived before it. Same auth and page binding as every other route.
   */
  route("POST /viewed/status", async ({ body }) => {
    const d = await deps();
    const b = obj(body) as Partial<ViewedStatusRequest>;
    if (!Array.isArray(b.queries) || !b.queries.length || b.queries.length > 500) throw new HttpError(422, "queries must be a non-empty array (at most 500)");
    const known = new Set<string>();
    for (const f of d.files) {
      const hs = d.index.get(f.filename)?.hunks ?? [];
      if (hs.length) hs.forEach((h) => known.add(`f:${h.fingerprint!}`));
      else known.add(`p:${f.filename}`);
    }
    const seenUnits = new Set<string>();
    for (const q of b.queries) {
      if (!q || typeof q !== "object" || typeof q.unit !== "string" || !known.has(q.unit)) throw new HttpError(422, "unknown unit: not part of this PR");
      if (typeof q.id !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(q.id)) throw new HttpError(422, "id must be a token of 8 to 64 letters, digits, - or _");
      if (seenUnits.has(q.unit)) throw new HttpError(422, "one query per unit");
      seenUnits.add(q.unit);
    }
    return exclusive(async () => {
      await current(d);
      const cs = casOf(d);
      const units: ViewedStatusResponse["units"] = {};
      for (const q of b.queries!) {
        units[q.unit] = {
          state: cs.tomb.get(q.unit)?.includes(q.id) ? "cancelled" : cs.applied.get(q.unit)?.some((x) => x.id === q.id) ? "applied" : "unapplied",
          version: cs.ver.get(q.unit) ?? 0,
          ...(cs.applied.get(q.unit)?.find((x) => x.id === q.id) ? { appliedAt: cs.applied.get(q.unit)!.find((x) => x.id === q.id)!.at } : {}),
        };
      }
      return { body: { epoch: cs.epoch, units } satisfies ViewedStatusResponse };
    });
  });

  /** Re-add drafts that went missing remotely (or all synced drafts when the review was deleted). Does not submit. */
  route("POST /submit/repair", async () => {
    const d = await deps();
    return exclusive(async () => { await current(d);
      const head = await freshHead(d); // 409 on drift, before any write
      if (d.dryRun) throw new HttpError(409, "nothing to repair in DRY_RUN: the remote pending review is not read");
      const { missing } = await findMissing(d);
      const byId = new Map(d.store.read().drafts.map((x) => [x.draftId, x]));
      const repaired: MissingDraft[] = [];
      const skipped: NonNullable<RepairResponse["skipped"]> = [];
      for (const m of missing) {
        const md = byId.get(m.draftId)!;
        if (md.kind !== "reply" && !sameSha(md.commitSha, head)) {
          skipped.push({ ...m, reason: "made on an older commit" }); // never re-add onto a new head
          continue;
        }
        await d.store.update((s) => {
          const x = s.drafts.find((y) => y.draftId === m.draftId)!;
          delete x.ghCommentId;
          delete x.ghThreadId;
          x.status = "local";
        });
        await syncDraft(d, m.draftId, head); // getOrCreatePendingReview (recreates a deleted review) + addThread
        repaired.push(m);
      }
      const reviewId = d.store.read().reviewId;
      const body: RepairResponse = { repaired, ...(skipped.length ? { skipped } : {}), reviewId: reviewId ?? "" };
      return { body };
    });
  });

  return { reset: () => void ((depsP = undefined), (threadsCache = undefined)) };
}
