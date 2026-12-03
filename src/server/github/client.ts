import type { RepoRef, ReviewEvent } from "../../shared/types.js";
import { createLogger, redactString, type Logger } from "../log.js";
import type { ApiIssueComment, ApiReviewSummary, ApiReviewThread } from "../../shared/api.js";
import * as Q from "./queries.js";
import { mapIssueComment, mapReview, mapThread } from "./threads.js";
import type { GraphqlBody, GraphqlError, HttpResult, Transport } from "./transport.js";

// ---- idempotency marker ----
// Verified 2026-12-02 with the render-only `gh api markdown -f text='a <!-- pr-review:draft:x --> b' -f mode=gfm`:
// GitHub renders `<p>a  b</p>`, so the HTML comment is invisible to readers.
const MARKER_RE = /<!--\s*pr-review:draft:([0-9a-fA-F-]+)\s*-->/;
export const draftMarker = (draftId: string) => `<!-- pr-review:draft:${draftId} -->`;
export const extractDraftId = (body: string | null | undefined) => (body ? MARKER_RE.exec(body)?.[1] : undefined);
export const stripMarker = (body: string) => body.replace(new RegExp(MARKER_RE.source, "g"), "").replace(/\n+$/, "");
/** Hidden marker appended (once) to the body. */
export function withMarker(draftId: string, body: string): string {
  return `${stripMarker(body)}\n\n${draftMarker(draftId)}`;
}

export class GitHubError extends Error {
  constructor(
    message: string,
    public info: { status?: number; type?: string; transient?: boolean; messages?: string[] } = {},
  ) {
    super(redactString(message));
    this.name = "GitHubError";
  }
}

export const PENDING_EXISTS = /only have one pending review/i;

export interface ClientOptions {
  transport: Transport;
  repo: RepoRef;
  pr: number;
  logger?: Logger;
  maxRetries?: number;
  baseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface AddThreadInput {
  draftId: string;
  path: string;
  body: string;
  /** LINE (default) or FILE */
  subjectType?: "LINE" | "FILE";
  line?: number;
  startLine?: number;
  /** Default RIGHT. LEFT = old-side line numbers. */
  side?: "LEFT" | "RIGHT";
}
export interface ThreadResult {
  threadId: string;
  commentId: string;
  databaseId?: number | null;
  adopted: boolean;
  /** Adopted thread whose body differed from the current draft, so the comment was updated before returning. */
  bodyUpdated?: boolean;
}
export interface PendingReview {
  id: string;
  commitOid: string | null;
  adopted: boolean;
}

interface Failure {
  transient: boolean;
  delayMs?: number;
}

export class GitHubClient {
  private t: Transport;
  private log: Logger;
  private maxRetries: number;
  private baseDelay: number;
  private sleep: (ms: number) => Promise<void>;
  private now: () => number;
  private prNodeId?: string;
  private viewerLogin?: string;
  viewerAvatarUrl = "";
  authorAvatarUrl = "";
  reviewId?: string;

  constructor(private o: ClientOptions) {
    this.t = o.transport;
    this.log = o.logger ?? createLogger();
    this.maxRetries = o.maxRetries ?? 3;
    this.baseDelay = o.baseDelayMs ?? 500;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = o.now ?? Date.now;
  }

  private vars(extra: Record<string, unknown> = {}) {
    return { owner: this.o.repo.owner, name: this.o.repo.name, number: this.o.pr, ...extra };
  }

  /** Is this response/error worth retrying, and how long to wait? 4xx validation errors are never retried. */
  private failure(res: HttpResult<GraphqlBody> | undefined, err: unknown, attempt: number): Failure {
    const backoff = Math.min(this.baseDelay * 2 ** attempt, 30_000);
    if (!res) return { transient: true, delayMs: backoff }; // network error / timeout
    const h = res.headers;
    const msgs = (res.body?.errors ?? []).map((e) => `${e.type ?? ""} ${e.message}`).join(" ");
    const secondary = /secondary rate limit|abuse detection|RATE_LIMITED/i.test(msgs) || (typeof res.body === "object" && /secondary rate limit/i.test(String((res.body as any)?.message ?? "")));
    const limited = res.status === 429 || (res.status === 403 && (h["retry-after"] !== undefined || h["x-ratelimit-remaining"] === "0" || secondary));
    if (res.status >= 500 || limited || secondary) {
      let delay = backoff;
      const ra = Number(h["retry-after"]);
      if (Number.isFinite(ra) && h["retry-after"] !== undefined) delay = ra * 1000;
      else if (h["x-ratelimit-remaining"] === "0" && h["x-ratelimit-reset"]) delay = Math.max(0, Number(h["x-ratelimit-reset"]) * 1000 - this.now()) + 1000;
      return { transient: true, delayMs: Math.min(delay, 120_000) };
    }
    void err;
    return { transient: false };
  }

  /** One GraphQL call with retry/backoff. `retry:false` is for non-idempotent mutations that handle retries themselves. */
  private async call<D = any>(query: string, variables: Record<string, unknown>, retry = true): Promise<HttpResult<GraphqlBody<D>>> {
    for (let attempt = 0; ; attempt++) {
      let res: HttpResult<GraphqlBody<D>> | undefined;
      let err: unknown;
      try {
        res = await this.t.graphql<D>(query, variables);
      } catch (e) {
        err = e;
      }
      const f = this.failure(res as any, err, attempt);
      if (retry && f.transient && attempt < this.maxRetries) {
        this.log.warn(`transient GitHub failure (attempt ${attempt + 1}); retrying in ${f.delayMs}ms`);
        await this.sleep(f.delayMs ?? 0);
        continue;
      }
      if (!res) throw new GitHubError(`GitHub request failed: ${(err as Error)?.message ?? err}`, { transient: true });
      return res;
    }
  }

  /** Unwrap `data[field]`; GraphQL errors[] first (even on non-200), then HTTP status, then all-null payloads. */
  private unwrap<T = any>(res: HttpResult<GraphqlBody>, field: string, nonNullKey?: string): T {
    const errs = res.body?.errors;
    if (errs?.length) {
      throw new GitHubError(errs.map((e) => e.message).join("; "), { status: res.status, type: errs[0]!.type, messages: errs.map((e) => e.message) });
    }
    if (res.status >= 400) throw new GitHubError(`GitHub HTTP ${res.status}`, { status: res.status, transient: res.status >= 500 });
    const payload = (res.body?.data as any)?.[field];
    if (payload === null || payload === undefined) throw new GitHubError(`GitHub returned null for ${field}`, { status: res.status });
    if (nonNullKey && (payload[nonNullKey] === null || payload[nonNullKey] === undefined)) {
      // S-3: out-of-hunk lines and paths outside the PR return HTTP 200 with a null thread and NO errors[]
      throw new GitHubError(`GitHub rejected the request (${field}.${nonNullKey} is null): the line is outside the diff or the path is not part of the PR`, { status: res.status, type: "NULL_PAYLOAD" });
    }
    return payload as T;
  }

  async loadPullRequest(): Promise<{ id: string; headRefOid: string; baseRefOid: string; viewer: string }> {
    const res = await this.call(Q.Q_VIEWER_PR, this.vars());
    if (res.body.errors?.length) throw new GitHubError(res.body.errors.map((e) => e.message).join("; "), { status: res.status });
    const pr = (res.body.data as any)?.repository?.pullRequest;
    if (!pr) throw new GitHubError(`PR ${this.o.repo.owner}/${this.o.repo.name}#${this.o.pr} not found`, { status: res.status });
    this.prNodeId = pr.id;
    this.viewerLogin = (res.body.data as any).viewer.login;
    this.viewerAvatarUrl = (res.body.data as any).viewer.avatarUrl ?? "";
    this.authorAvatarUrl = pr.author?.avatarUrl ?? "";
    return { id: pr.id, headRefOid: pr.headRefOid, baseRefOid: pr.baseRefOid, viewer: this.viewerLogin! };
  }

  /** Per-file GitHub "Viewed" state for every file of the PR (paginated). */
  async listViewedStates(): Promise<Map<string, "VIEWED" | "UNVIEWED" | "DISMISSED">> {
    const out = new Map<string, "VIEWED" | "UNVIEWED" | "DISMISSED">();
    let after: string | null = null;
    for (;;) {
      const res: HttpResult<GraphqlBody> = await this.call(Q.Q_FILE_VIEWED, this.vars({ after }));
      if (res.body.errors?.length) throw new GitHubError(res.body.errors.map((e) => e.message).join("; "), { status: res.status });
      const f = (res.body.data as any)?.repository?.pullRequest?.files;
      if (!f) throw new GitHubError("PR files not returned", { status: res.status });
      for (const n of f.nodes ?? []) out.set(n.path, n.viewerViewedState);
      if (!f.pageInfo?.hasNextPage) return out;
      after = f.pageInfo.endCursor;
    }
  }

  /** markFileAsViewed / unmarkFileAsViewed (go through the transport, so DRY_RUN records them). */
  async setFileViewed(path: string, viewed: boolean): Promise<void> {
    if (!this.prNodeId) await this.loadPullRequest();
    const res = await this.call(viewed ? Q.M_MARK_VIEWED : Q.M_UNMARK_VIEWED, { pr: this.prNodeId, path });
    this.unwrap(res, viewed ? "markFileAsViewed" : "unmarkFileAsViewed", "pullRequest");
  }

  /**
   * Several Viewed flips as aliased GraphQL mutations, 50 paths per request (usually exactly one request = one `gh` process).
   * A path is sent once (last value wins). Returns an error message per path that did NOT succeed; the rest succeeded.
   *
   * Fail closed: a path succeeds only when its chunk came back with a 2xx status AND a data payload for that path's alias. Any non-2xx
   * status, any error without an alias of THIS chunk (no path, or e.g. `["m99"]`), or a thrown request fails the whole chunk. Only an
   * alias-scoped error on an otherwise healthy 2xx response fails just its own path.
   *
   * `beforeChunk(i)` runs before every chunk after the first (the caller has verified the head just before calling this for chunk 0). If
   * it throws, nothing further is sent: the chunks already sent keep their outcome, every unsent path is reported failed, and the error
   * is returned as `aborted` for the caller to surface.
   */
  async setFilesViewed(items: { path: string; viewed: boolean }[], beforeChunk?: (chunk: number) => Promise<void>): Promise<{ failed: Map<string, string>; aborted?: unknown }> {
    const failed = new Map<string, string>();
    const last = new Map<string, boolean>();
    for (const it of items) last.set(it.path, it.viewed); // last-write-wins per path
    const uniq = [...last].map(([path, viewed]) => ({ path, viewed }));
    if (!uniq.length) return { failed };
    if (!this.prNodeId) await this.loadPullRequest();
    for (let at = 0, i = 0; at < uniq.length; at += 50, i++) {
      const chunk = uniq.slice(at, at + 50);
      if (i > 0 && beforeChunk) {
        try {
          await beforeChunk(i);
        } catch (e) {
          for (const c of uniq.slice(at)) failed.set(c.path, "not sent: the PR changed or the review was switched while the batch was being sent");
          return { failed, aborted: e };
        }
      }
      const vars: Record<string, unknown> = { pr: this.prNodeId };
      chunk.forEach((c, k) => (vars[`p${k}`] = c.path));
      const failAll = (msg: string) => chunk.forEach((c) => failed.set(c.path, msg));
      let res: HttpResult<GraphqlBody>;
      try {
        res = await this.call(Q.viewedBatch(chunk), vars);
      } catch (e) {
        failAll((e as Error).message);
        continue;
      }
      const errs = res.body?.errors ?? [];
      // exact alias strings emitted for THIS chunk: `m00`, `m01`, `m1x`, `m50` (when 50 are not sent) are not aliases of it
      const aliases = chunk.map((_, k) => `m${k}`);
      const aliasOf = (e: GraphqlError): number | null => {
        const seg = e.path?.[0];
        const k = typeof seg === "string" ? aliases.indexOf(seg) : -1;
        return k >= 0 ? k : null;
      };
      if (res.status < 200 || res.status >= 300) {
        failAll(errs.length ? errs.map((e) => e.message).join("; ") : `GitHub HTTP ${res.status}`);
        continue;
      }
      const stray = errs.filter((e) => aliasOf(e) === null);
      if (stray.length) {
        failAll(stray.map((e) => e.message).join("; "));
        continue;
      }
      chunk.forEach((c, k) => {
        const mine = errs.filter((e) => aliasOf(e) === k);
        const payload = (res.body?.data as any)?.[`m${k}`];
        if (mine.length) failed.set(c.path, mine.map((e) => e.message).join("; "));
        else if (!payload?.pullRequest) failed.set(c.path, `GitHub returned no result for ${c.viewed ? "markFileAsViewed" : "unmarkFileAsViewed"}`);
      });
    }
    return { failed };
  }

  /** The viewer's own PENDING review on this PR, if any (read only). */
  async findPendingReview(): Promise<PendingReview | null> {
    if (!this.prNodeId || !this.viewerLogin) await this.loadPullRequest();
    const res = await this.call(Q.Q_PENDING, this.vars());
    if (res.body.errors?.length) throw new GitHubError(res.body.errors.map((e) => e.message).join("; "), { status: res.status });
    const nodes: any[] = (res.body.data as any)?.repository?.pullRequest?.reviews?.nodes ?? [];
    const mine = nodes.find((r) => r.state === "PENDING" && r.author?.login === this.viewerLogin);
    return mine ? { id: mine.id, commitOid: mine.commit?.oid ?? null, adopted: true } : null;
  }

  /** All comments of a review (paginated). */
  async listReviewComments(reviewId: string): Promise<Array<{ id: string; databaseId?: number | null; body: string; path?: string }>> {
    const out: Array<{ id: string; databaseId?: number | null; body: string; path?: string }> = [];
    let after: string | null = null;
    for (;;) {
      const res: HttpResult<GraphqlBody> = await this.call(Q.Q_REVIEW_COMMENTS, { id: reviewId, after });
      if (res.body.errors?.length) throw new GitHubError(res.body.errors.map((e) => e.message).join("; "), { status: res.status });
      const c = (res.body.data as any)?.node?.comments;
      out.push(...(c?.nodes ?? []));
      if (!c?.pageInfo?.hasNextPage) return out;
      after = c.pageInfo.endCursor;
    }
  }

  /**
   * Read-only snapshot of the remote pending review for pre-submit reconciliation. When the review no longer exists
   * the cached review id is dropped, so the next getOrCreatePendingReview() starts a fresh one.
   */
  async readPending(): Promise<{ review: PendingReview | null; comments: Array<{ id: string; body: string }> }> {
    const review = await this.findPendingReview();
    if (!review) {
      this.reviewId = undefined;
      return { review: null, comments: [] };
    }
    this.reviewId = review.id;
    return { review, comments: await this.listReviewComments(review.id) };
  }

  /** Adopt the viewer's existing PENDING review (GitHub allows one per PR) or create one at `commitOid`. */
  async getOrCreatePendingReview(commitOid: string): Promise<PendingReview> {
    // DRY_RUN: the synthetic review is remembered so the "create" is recorded once per round, not per draft
    if (this.reviewId?.startsWith("DRY_")) return { id: this.reviewId, commitOid, adopted: true };
    if (!this.prNodeId || !this.viewerLogin) await this.loadPullRequest();
    const existing = await this.findPendingReview();
    if (existing) {
      this.reviewId = existing.id;
      return existing;
    }
    const res = await this.call(Q.M_ADD_REVIEW, { input: { pullRequestId: this.prNodeId, commitOID: commitOid } });
    try {
      const r = this.unwrap(res, "addPullRequestReview", "pullRequestReview");
      this.reviewId = r.pullRequestReview.id;
      return { id: r.pullRequestReview.id, commitOid: r.pullRequestReview.commit?.oid ?? commitOid, adopted: false };
    } catch (e) {
      if (e instanceof GitHubError && PENDING_EXISTS.test(e.message)) {
        const raced = await this.findPendingReview(); // lost a race with another request: adopt
        if (raced) {
          this.reviewId = raced.id;
          return raced;
        }
      }
      throw e;
    }
  }

  private requireReview(): string {
    if (!this.reviewId) throw new GitHubError("no pending review: call getOrCreatePendingReview first");
    return this.reviewId;
  }

  /** Comment in the pending review carrying this draft's marker, if any. */
  async findCommentByMarker(draftId: string): Promise<{ id: string; databaseId?: number | null; body: string; path?: string } | null> {
    const reviewId = this.requireReview();
    if (reviewId.startsWith("DRY_")) return null; // synthetic review: nothing to read
    return (await this.listReviewComments(reviewId)).find((n) => extractDraftId(n.body) === draftId) ?? null;
  }

  private async threadIdForComment(commentId: string): Promise<string | null> {
    let after: string | null = null;
    for (;;) {
      const res: HttpResult<GraphqlBody> = await this.call(Q.Q_REVIEW_THREADS, this.vars({ after }));
      if (res.body.errors?.length) throw new GitHubError(res.body.errors.map((e) => e.message).join("; "), { status: res.status });
      const rt = (res.body.data as any)?.repository?.pullRequest?.reviewThreads;
      const hit = (rt?.nodes ?? []).find((t: any) => t.comments?.nodes?.some((c: any) => c.id === commentId));
      if (hit) return hit.id;
      if (!rt?.pageInfo?.hasNextPage) return null;
      after = rt.pageInfo.endCursor;
    }
  }

  /**
   * Adopt the thread a previous (timed-out) attempt created. The draft may have been edited since, so the adopted
   * comment's body is compared with the body we would send now and updated when it differs.
   */
  private async adopt(draftId: string, wantedBody: string): Promise<ThreadResult | null> {
    const hit = await this.findCommentByMarker(draftId);
    if (!hit) return null;
    const threadId = await this.threadIdForComment(hit.id);
    if (!threadId) throw new GitHubError(`found comment ${hit.id} for draft ${draftId} but not its thread`);
    const norm = (t: string) => t.replace(/\r\n/g, "\n").replace(/\s+$/, "");
    let bodyUpdated = false;
    if (norm(hit.body ?? "") !== norm(wantedBody)) {
      await this.updateComment(hit.id, draftId, stripMarker(wantedBody));
      bodyUpdated = true;
    }
    return { threadId, commentId: hit.id, databaseId: hit.databaseId, adopted: true, ...(bodyUpdated ? { bodyUpdated } : {}) };
  }

  /**
   * Add a LINE (RIGHT, single or multi-line within one hunk) or FILE thread. Idempotent per draftId: the pending
   * review is re-read for the hidden marker before every attempt, so a retry after a timeout adopts the thread that
   * the first attempt created instead of duplicating it.
   */
  async addThread(input: AddThreadInput): Promise<ThreadResult> {
    const reviewId = this.requireReview();
    if (!this.prNodeId) await this.loadPullRequest();
    const subject = input.subjectType ?? "LINE";
    const gql: Record<string, unknown> = { pullRequestId: this.prNodeId, pullRequestReviewId: reviewId, path: input.path, body: withMarker(input.draftId, input.body) };
    if (subject === "FILE") gql.subjectType = "FILE";
    else {
      if (!input.line) throw new GitHubError("LINE thread needs a line");
      gql.line = input.line;
      gql.side = input.side ?? "RIGHT";
      if (input.startLine !== undefined && input.startLine < input.line) {
        gql.startLine = input.startLine;
        gql.startSide = input.side ?? "RIGHT";
      }
    }
    for (let attempt = 0; ; attempt++) {
      const existing = await this.adopt(input.draftId, gql.body as string);
      if (existing) return existing;
      let res: HttpResult<GraphqlBody> | undefined;
      let err: unknown;
      try {
        res = await this.t.graphql(Q.M_ADD_THREAD, { input: gql });
      } catch (e) {
        err = e;
      }
      const f = this.failure(res as any, err, attempt);
      if (f.transient && attempt < this.maxRetries) {
        this.log.warn(`addThread transient failure (attempt ${attempt + 1}); re-checking for the marker, then retrying`);
        await this.sleep(f.delayMs ?? 0);
        continue;
      }
      if (!res) throw new GitHubError(`GitHub request failed: ${(err as Error)?.message ?? err}`, { transient: true });
      const out = this.unwrap(res, "addPullRequestReviewThread", "thread");
      const c = out.thread.comments?.nodes?.[0];
      if (!c) throw new GitHubError("thread created without a comment");
      return { threadId: out.thread.id, commentId: c.id, databaseId: c.databaseId, adopted: false };
    }
  }

  async updateComment(commentId: string, draftId: string, body: string): Promise<void> {
    const res = await this.call(Q.M_UPDATE_COMMENT, { id: commentId, body: withMarker(draftId, body) });
    this.unwrap(res, "updatePullRequestReviewComment", "pullRequestReviewComment");
  }

  async deleteComment(commentId: string): Promise<void> {
    const res = await this.call(Q.M_DELETE_COMMENT, { id: commentId });
    this.unwrap(res, "deletePullRequestReviewComment", "pullRequestReviewComment");
  }

  private async pages<T>(query: string, vars: Record<string, unknown>, pick: (data: any) => any): Promise<T[]> {
    const out: T[] = [];
    let after: string | null = null;
    for (;;) {
      const res: HttpResult<GraphqlBody> = await this.call(query, { ...vars, after });
      if (res.body.errors?.length) throw new GitHubError(res.body.errors.map((e) => e.message).join("; "), { status: res.status });
      const conn = pick(res.body.data);
      if (!conn) throw new GitHubError("GitHub returned no data for the PR", { status: res.status });
      out.push(...(conn.nodes ?? []));
      if (!conn.pageInfo?.hasNextPage) return out;
      after = conn.pageInfo.endCursor;
    }
  }

  /** Every review thread (paginated, comments paginated per thread), review summaries and PR conversation comments. */
  async listThreads(): Promise<{ threads: ApiReviewThread[]; reviews: ApiReviewSummary[]; comments: ApiIssueComment[] }> {
    const [rawThreads, rawReviews, rawIssue] = await Promise.all([
      this.pages<any>(Q.Q_THREADS_FULL, this.vars(), (d) => d?.repository?.pullRequest?.reviewThreads),
      this.pages<any>(Q.Q_REVIEW_SUMMARIES, this.vars(), (d) => d?.repository?.pullRequest?.reviews),
      this.pages<any>(Q.Q_ISSUE_COMMENTS, this.vars(), (d) => d?.repository?.pullRequest?.comments),
    ]);
    const threads = await Promise.all(
      rawThreads.map(async (t) => {
        const comments: any[] = [...(t.comments?.nodes ?? [])];
        if (t.comments?.pageInfo?.hasNextPage) {
          let after: string | null = t.comments.pageInfo.endCursor;
          for (;;) {
            const res: HttpResult<GraphqlBody> = await this.call(Q.Q_THREAD_COMMENTS, { id: t.id, after });
            if (res.body.errors?.length) throw new GitHubError(res.body.errors.map((e) => e.message).join("; "), { status: res.status });
            const c = (res.body.data as any)?.node?.comments;
            comments.push(...(c?.nodes ?? []));
            if (!c?.pageInfo?.hasNextPage) break;
            after = c.pageInfo.endCursor;
          }
        }
        return mapThread(t, comments);
      }),
    );
    return {
      threads,
      reviews: rawReviews.map(mapReview).filter((x): x is ApiReviewSummary => !!x),
      comments: rawIssue.map(mapIssueComment).filter((x): x is ApiIssueComment => !!x),
    };
  }

  /**
   * Reply to an existing thread INSIDE the pending review (call getOrCreatePendingReview first). Idempotent per draftId
   * exactly like addThread: the pending review is re-read for the marker before every attempt.
   */
  async addReply(input: { draftId: string; threadId: string; body: string }): Promise<{ commentId: string; databaseId?: number | null; adopted: boolean }> {
    const reviewId = this.requireReview();
    const body = withMarker(input.draftId, input.body);
    const norm = (t: string) => t.replace(/\r\n/g, "\n").replace(/\s+$/, "");
    for (let attempt = 0; ; attempt++) {
      const hit = await this.findCommentByMarker(input.draftId);
      if (hit) {
        if (norm(hit.body ?? "") !== norm(body)) await this.updateComment(hit.id, input.draftId, input.body);
        return { commentId: hit.id, databaseId: hit.databaseId, adopted: true };
      }
      let res: HttpResult<GraphqlBody> | undefined;
      let err: unknown;
      try {
        res = await this.t.graphql(Q.M_REPLY, { input: { pullRequestReviewId: reviewId, pullRequestReviewThreadId: input.threadId, body } });
      } catch (e) {
        err = e;
      }
      const f = this.failure(res as any, err, attempt);
      if (f.transient && attempt < this.maxRetries) {
        this.log.warn(`addReply transient failure (attempt ${attempt + 1}); re-checking for the marker, then retrying`);
        await this.sleep(f.delayMs ?? 0);
        continue;
      }
      if (!res) throw new GitHubError(`GitHub request failed: ${(err as Error)?.message ?? err}`, { transient: true });
      const out = this.unwrap(res, "addPullRequestReviewThreadReply", "comment");
      return { commentId: out.comment.id, databaseId: out.comment.databaseId, adopted: false };
    }
  }

  /** Immediate (not part of the pending review). */
  async setThreadResolved(threadId: string, resolved: boolean): Promise<boolean> {
    const res = await this.call(resolved ? Q.M_RESOLVE : Q.M_UNRESOLVE, { threadId });
    const out = this.unwrap(res, resolved ? "resolveReviewThread" : "unresolveReviewThread", "thread");
    return !!out.thread.isResolved;
  }

  /** On a rejected APPROVE/REQUEST_CHANGES the review stays PENDING and the GitHub message is thrown verbatim. */
  async submit(event: ReviewEvent, body: string): Promise<{ id: string; state: string; url?: string }> {
    const reviewId = this.requireReview();
    const res = await this.call(Q.M_SUBMIT, { input: { pullRequestReviewId: reviewId, event, body } }, false);
    const out = this.unwrap(res, "submitPullRequestReview", "pullRequestReview");
    this.reviewId = undefined; // the pending review is gone; the next draft starts a new one
    return out.pullRequestReview;
  }
}
