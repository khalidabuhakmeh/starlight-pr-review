import { beforeEach, describe, expect, it, vi } from "vitest";
import { draftMarker, extractDraftId, GitHubClient, GitHubError, stripMarker, withMarker } from "../src/server/github/client.js";
import type { HttpResult, Transport } from "../src/server/github/transport.js";
import { detectPr, detectRepo, parseRemoteUrl } from "../src/server/pr/detect.js";
import { loadFiles } from "../src/server/pr/files.js";

const ok = <T,>(body: T, headers: Record<string, string> = {}, status = 200): HttpResult<T> => ({ status, headers, body });

/** In-memory GitHub: just enough of the S-3 behaviour. */
class FakeGitHub {
  reviews: any[] = [];
  threads: any[] = [];
  seq = 0;
  calls: string[] = [];
  /** scripted failures, consumed in order, keyed by operation name */
  script: Record<string, Array<(self: FakeGitHub, vars: any) => HttpResult<any> | never>> = {};
  viewer = "me";

  op(q: string) {
    if (q.includes("reviewThreads")) return "threads";
    if (q.includes("reviews(states")) return "pending";
    return /^\s*(?:query|mutation)[^{]*\{\s*(\w+)/.exec(q)?.[1] ?? "?";
  }
  transport(): Transport & { graphql: ReturnType<typeof vi.fn> } {
    const graphql = vi.fn(async (query: string, vars: any = {}) => {
      const name = this.op(query);
      this.calls.push(name);
      const s = this.script[name]?.shift();
      if (s) return s(this, vars);
      return this.handle(name, query, vars);
    });
    return { dryRun: false, graphql, rest: vi.fn(), gh: vi.fn() } as any;
  }
  addThread(input: any) {
    const id = ++this.seq;
    const review = this.reviews.find((r) => r.id === input.pullRequestReviewId);
    const thread = { id: `T${id}`, path: input.path, line: input.line ?? 1, comments: { nodes: [{ id: `C${id}`, databaseId: id, body: input.body, state: "PENDING", path: input.path }] } };
    if (review) this.threads.push(thread);
    return thread;
  }
  handle(name: string, q: string, v: any): HttpResult<any> {
    switch (name) {
      case "viewer":
        return ok({ data: { viewer: { login: this.viewer }, repository: { pullRequest: { id: "PR1", headRefOid: "head1", baseRefOid: "base1" } } } });
      case "threads":
        return ok({ data: { repository: { pullRequest: { reviewThreads: { nodes: this.threads, pageInfo: { hasNextPage: false, endCursor: null } } } } } });
      case "pending":
        return ok({ data: { viewer: { login: this.viewer }, repository: { pullRequest: { reviews: { nodes: this.reviews.map((r) => ({ ...r, author: { login: this.viewer } })) } } } } });
      case "addPullRequestReview":
        if (this.reviews.length) return ok({ data: { addPullRequestReview: null }, errors: [{ type: "UNPROCESSABLE", message: "User can only have one pending review per pull request" }] });
        this.reviews.push({ id: "R1", state: "PENDING", commit: { oid: v.input.commitOID } });
        return ok({ data: { addPullRequestReview: { pullRequestReview: { id: "R1", state: "PENDING", commit: { oid: v.input.commitOID } } } } });
      case "addPullRequestReviewThread": {
        if (v.input.path === "not-in-pr.md") return ok({ data: { addPullRequestReviewThread: { thread: null } } });
        return ok({ data: { addPullRequestReviewThread: { thread: this.addThread(v.input) } } });
      }
      case "node":
        return ok({ data: { node: { comments: { nodes: this.threads.flatMap((t) => t.comments.nodes), pageInfo: { hasNextPage: false, endCursor: null } } } } });
      case "updatePullRequestReviewComment":
        for (const t of this.threads) for (const c of t.comments.nodes) if (c.id === v.id) c.body = v.body;
        return ok({ data: { updatePullRequestReviewComment: { pullRequestReviewComment: { id: v.id, body: v.body, state: "PENDING" } } } });
      case "deletePullRequestReviewComment":
        this.threads = this.threads.filter((t) => t.comments.nodes[0].id !== v.id);
        return ok({ data: { deletePullRequestReviewComment: { pullRequestReviewComment: { id: v.id } } } });
      case "submitPullRequestReview":
        if (v.input.event === "APPROVE")
          return ok({ data: { submitPullRequestReview: null }, errors: [{ type: "UNPROCESSABLE", message: "Could not approve for pull request review. Can not approve your own pull request" }] });
        return ok({ data: { submitPullRequestReview: { pullRequestReview: { id: "R1", state: "COMMENTED", url: "u" } } } });
    }
    throw new Error("unhandled " + name);
  }
}

const mk = (gh: FakeGitHub, extra: object = {}) => {
  const sleeps: number[] = [];
  const transport = gh.transport();
  const client = new GitHubClient({ transport, repo: { owner: "o", name: "r" }, pr: 1, sleep: async (ms) => void sleeps.push(ms), baseDelayMs: 10, now: () => 1_000_000, ...extra });
  return { client, sleeps, transport };
};
const timeout = () => {
  throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
};

describe("marker", () => {
  it("round-trips and is idempotent", () => {
    const b = withMarker("abc-123", "hello");
    expect(extractDraftId(b)).toBe("abc-123");
    expect(withMarker("abc-123", b)).toBe(b);
    expect(stripMarker(b)).toBe("hello");
    expect(draftMarker("x")).toBe("<!-- pr-review:draft:x -->");
  });
});

describe("pending review", () => {
  let gh: FakeGitHub;
  beforeEach(() => (gh = new FakeGitHub()));

  it("creates one when none exists, then adopts it on the next call", async () => {
    const { client } = mk(gh);
    expect(await client.getOrCreatePendingReview("head1")).toMatchObject({ id: "R1", adopted: false });
    expect(gh.reviews).toHaveLength(1);
    const again = mk(gh).client;
    expect(await again.getOrCreatePendingReview("head1")).toMatchObject({ id: "R1", adopted: true });
    expect(gh.reviews).toHaveLength(1);
  });

  it("adopts when creation loses a race ('one pending review per pull request')", async () => {
    gh.script.pending = [(self) => ok({ data: { viewer: { login: "me" }, repository: { pullRequest: { reviews: { nodes: [] } } } } })];
    gh.reviews.push({ id: "R9", state: "PENDING", commit: { oid: "head1" } });
    const { client } = mk(gh);
    expect(await client.getOrCreatePendingReview("head1")).toMatchObject({ id: "R9", adopted: true });
  });
});

describe("dry-run review", () => {
  it("remembers the synthetic review instead of re-creating it for every draft", async () => {
    const gh = new FakeGitHub();
    const { client, transport } = mk(gh);
    client.reviewId = "DRY_REVIEW_1";
    expect(await client.getOrCreatePendingReview("h")).toMatchObject({ id: "DRY_REVIEW_1", adopted: true });
    expect(transport.graphql).not.toHaveBeenCalled();
  });
});

describe("readPending (pre-submit reconciliation)", () => {
  it("returns the review and its comments; a deleted review yields null and drops the cached id", async () => {
    const gh = new FakeGitHub();
    const { client } = mk(gh);
    await client.getOrCreatePendingReview("head1");
    await client.addThread({ draftId: "d1", path: "a.md", line: 5, body: "one" });
    const snap = await client.readPending();
    expect(snap.review).toMatchObject({ id: "R1" });
    expect(snap.comments.map((c) => extractDraftId(c.body))).toEqual(["d1"]);
    gh.reviews = []; // deleted on github.com
    gh.threads = [];
    expect(await client.readPending()).toEqual({ review: null, comments: [] });
    expect(client.reviewId).toBeUndefined();
    expect(await client.getOrCreatePendingReview("head1")).toMatchObject({ adopted: false }); // a fresh review is created
  });
});

describe("threads", () => {
  let gh: FakeGitHub;
  beforeEach(() => (gh = new FakeGitHub()));
  const ready = async (extra = {}) => {
    const m = mk(gh, extra);
    await m.client.getOrCreatePendingReview("head1");
    return m;
  };

  it("sends LINE, multi-line and FILE inputs in the S-3 shape", async () => {
    const { client, transport } = await ready();
    await client.addThread({ draftId: "d1", path: "a.md", line: 5, body: "one" });
    await client.addThread({ draftId: "d2", path: "a.md", startLine: 5, line: 7, body: "```suggestion\nx\n```" });
    await client.addThread({ draftId: "d3", path: "a.md", subjectType: "FILE", body: "file" });
    const inputs = transport.graphql.mock.calls.filter((c) => /addPullRequestReviewThread\(/.test(c[0])).map((c) => c[1].input);
    expect(inputs[0]).toMatchObject({ pullRequestId: "PR1", pullRequestReviewId: "R1", path: "a.md", line: 5, side: "RIGHT" });
    expect(inputs[0].startLine).toBeUndefined();
    expect(inputs[1]).toMatchObject({ startLine: 5, startSide: "RIGHT", line: 7, side: "RIGHT" });
    expect(inputs[2]).toMatchObject({ subjectType: "FILE" });
    expect(inputs[2].line).toBeUndefined();
    expect(extractDraftId(inputs[0].body)).toBe("d1");
  });

  it("re-adding the same draft adopts the existing thread (no duplicate)", async () => {
    const { client } = await ready();
    const a = await client.addThread({ draftId: "d1", path: "a.md", line: 5, body: "one" });
    const b = await client.addThread({ draftId: "d1", path: "a.md", line: 5, body: "one" });
    expect(b).toMatchObject({ threadId: a.threadId, commentId: a.commentId, adopted: true });
    expect(gh.threads).toHaveLength(1);
  });

  it("retry after a simulated timeout (thread was created server-side) yields exactly one thread", async () => {
    gh.script.addPullRequestReviewThread = [
      (self, v) => {
        self.addThread(v.input); // server committed...
        return timeout(); // ...but the client never saw the response
      },
    ];
    const { client, sleeps } = await ready();
    const r = await client.addThread({ draftId: "d1", path: "a.md", line: 5, body: "one" });
    expect(gh.threads).toHaveLength(1);
    expect(r.adopted).toBe(true);
    expect(r.threadId).toBe(gh.threads[0].id);
    expect(sleeps).toHaveLength(1);
  });

  it("retry after a timeout where the server did NOT commit creates exactly one thread", async () => {
    gh.script.addPullRequestReviewThread = [() => timeout()];
    const { client } = await ready();
    const r = await client.addThread({ draftId: "d1", path: "a.md", line: 5, body: "one" });
    expect(gh.threads).toHaveLength(1);
    expect(r.adopted).toBe(false);
  });

  it("timeout after a server-side create, then an EDIT, then a retry: one thread carrying the edited body", async () => {
    gh.script.addPullRequestReviewThread = [
      (self, v) => {
        self.addThread(v.input); // created with the ORIGINAL body...
        return timeout(); // ...but the client never saw it
      },
    ];
    const { client } = await ready({ maxRetries: 0 });
    await expect(client.addThread({ draftId: "d1", path: "a.md", line: 5, body: "original" })).rejects.toBeInstanceOf(GitHubError);
    expect(gh.threads).toHaveLength(1);
    expect(gh.threads[0].comments.nodes[0].body).toContain("original");
    // the reviewer edits the unsynced draft; the retry sends the new body
    const r = await client.addThread({ draftId: "d1", path: "a.md", line: 5, body: "edited by reviewer" });
    expect(gh.threads).toHaveLength(1);
    expect(r).toMatchObject({ adopted: true, bodyUpdated: true, commentId: gh.threads[0].comments.nodes[0].id });
    const body = gh.threads[0].comments.nodes[0].body as string;
    expect(body).toContain("edited by reviewer");
    expect(body).not.toContain("original");
    expect(extractDraftId(body)).toBe("d1"); // marker preserved
    // an unchanged retry does not issue a pointless update
    const before = gh.calls.filter((c) => c === "updatePullRequestReviewComment").length;
    await client.addThread({ draftId: "d1", path: "a.md", line: 5, body: "edited by reviewer" });
    expect(gh.calls.filter((c) => c === "updatePullRequestReviewComment").length).toBe(before);
  });

  it("treats a null thread with no errors[] as a failure, without retrying", async () => {
    const { client } = await ready();
    await expect(client.addThread({ draftId: "d1", path: "not-in-pr.md", line: 3, body: "x" })).rejects.toMatchObject({ name: "GitHubError", info: { type: "NULL_PAYLOAD" } });
    expect(gh.calls.filter((c) => c === "addPullRequestReviewThread")).toHaveLength(1);
  });

  it("gives up after maxRetries on a persistent timeout", async () => {
    gh.script.addPullRequestReviewThread = [() => timeout(), () => timeout(), () => timeout(), () => timeout()];
    const { client } = await ready({ maxRetries: 2 });
    await expect(client.addThread({ draftId: "d1", path: "a.md", line: 5, body: "x" })).rejects.toBeInstanceOf(GitHubError);
    expect(gh.calls.filter((c) => c === "addPullRequestReviewThread")).toHaveLength(3);
  });

  it("update keeps the marker; delete removes the thread", async () => {
    const { client, transport } = await ready();
    const t = await client.addThread({ draftId: "d1", path: "a.md", line: 5, body: "one" });
    await client.updateComment(t.commentId, "d1", "edited");
    const upd = transport.graphql.mock.calls.find((c) => /updatePullRequestReviewComment/.test(c[0]))![1];
    expect(upd.body).toContain("edited");
    expect(extractDraftId(upd.body)).toBe("d1");
    await client.deleteComment(t.commentId);
    expect(gh.threads).toHaveLength(0);
  });

  it("submit surfaces GitHub's rejection verbatim and does not retry it", async () => {
    const { client } = await ready();
    await expect(client.submit("APPROVE", "lgtm")).rejects.toThrow("Can not approve your own pull request");
    expect(gh.calls.filter((c) => c === "submitPullRequestReview")).toHaveLength(1);
    expect(await client.submit("COMMENT", "ok")).toMatchObject({ state: "COMMENTED" });
  });
});

describe("retry policy", () => {
  let gh: FakeGitHub;
  beforeEach(() => (gh = new FakeGitHub()));

  it("retries 5xx with exponential backoff", async () => {
    gh.script.viewer = [() => ok({}, {}, 502), () => ok({}, {}, 503)];
    const { client, sleeps } = mk(gh);
    expect((await client.loadPullRequest()).id).toBe("PR1");
    expect(sleeps).toEqual([10, 20]);
  });
  it("honours retry-after on a secondary rate limit (403)", async () => {
    gh.script.viewer = [() => ok({ message: "You have exceeded a secondary rate limit" }, { "retry-after": "7" }, 403)];
    const { client, sleeps } = mk(gh);
    await client.loadPullRequest();
    expect(sleeps).toEqual([7000]);
  });
  it("uses x-ratelimit-reset when remaining is 0", async () => {
    gh.script.viewer = [() => ok({}, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1010" }, 403)];
    const { client, sleeps } = mk(gh);
    await client.loadPullRequest();
    expect(sleeps).toEqual([11_000]); // reset(1010s) - now(1000s) + 1s
  });
  it("does not retry 4xx validation errors", async () => {
    gh.script.viewer = [() => ok({ errors: [{ type: "VALIDATION", message: "bad" }] }, {}, 422)];
    const { client, sleeps } = mk(gh);
    await expect(client.loadPullRequest()).rejects.toThrow("bad");
    expect(sleeps).toEqual([]);
    expect(gh.calls.filter((c) => c === "viewer")).toHaveLength(1);
  });
});

describe("detect", () => {
  it("parses SSH and HTTPS remotes", () => {
    for (const u of [
      "git@github.com:acme/docs.git",
      "ssh://git@github.com/acme/docs.git",
      "https://github.com/acme/docs.git",
      "https://github.com/acme/docs",
      "https://user:pw@github.com/acme/docs/",
    ]) expect(parseRemoteUrl(u), u).toEqual({ owner: "acme", name: "docs" });
    expect(parseRemoteUrl("nonsense")).toBeNull();
  });

  const R = (map: Record<string, { code: number; stdout: string }>) =>
    (async (cmd: string, args: string[]) => {
      const k = `${cmd} ${args.slice(0, 2).join(" ")}`;
      const hit = Object.entries(map).find(([p]) => k.startsWith(p))?.[1];
      return { stderr: "", ...(hit ?? { code: 1, stdout: "" }) };
    }) as any;

  it("repo: env, then gh default, then origin", async () => {
    expect(await detectRepo({ env: { PR_REVIEW_REPO: "a/b" }, run: R({}) })).toMatchObject({ owner: "a", name: "b", source: "env" });
    expect(await detectRepo({ env: {}, run: R({ "gh repo": { code: 0, stdout: "c/d\n" } }) })).toMatchObject({ owner: "c", name: "d", source: "gh" });
    expect(await detectRepo({ env: {}, run: R({ "git remote": { code: 0, stdout: "git@github.com:e/f.git\n" } }) })).toMatchObject({ owner: "e", name: "f", source: "origin" });
    await expect(detectRepo({ env: { PR_REVIEW_REPO: "bad repo" }, run: R({}) })).rejects.toThrow();
    await expect(detectRepo({ env: {}, run: R({}) })).rejects.toThrow(/PR_REVIEW_REPO/);
  });

  it("PR: passes --repo to every gh call; PR_REVIEW_PR; REST fallbacks", async () => {
    const calls: string[][] = [];
    const run = (async (cmd: string, args: string[]) => {
      calls.push([cmd, ...args]);
      if (cmd === "gh") return { code: 1, stdout: "", stderr: "" };
      if (args[0] === "symbolic-ref") return { code: 0, stdout: "feature\n", stderr: "" };
      if (args[0] === "rev-parse") return { code: 1, stdout: "", stderr: "" };
      return { code: 0, stdout: "git@github.com:me/r.git", stderr: "" };
    }) as any;
    const pull = { number: 4, head: { sha: "h", ref: "feature" }, base: { ref: "main" }, html_url: "u", labels: [{ name: "preview" }] };
    const rest = vi.fn(async (_m: string, path: string) => ok(path.includes("?head=") ? [pull] : pull));
    const t = { rest } as any;
    const meta = await detectPr({ owner: "o", name: "r" }, t, { env: {}, run });
    expect(meta).toMatchObject({ number: 4, headRefOid: "h", baseRefName: "main", labels: ["preview"] });
    expect(rest.mock.calls.some((c) => String(c[1]).includes("head=o%3Afeature"))).toBe(true);
    const viaNumber = await detectPr({ owner: "o", name: "r" }, t, { env: { PR_REVIEW_PR: "4" }, run });
    expect(viaNumber.number).toBe(4);
    for (const c of calls.filter((c) => c[0] === "gh")) expect(c).toContain("--repo");
    await expect(detectPr({ owner: "o", name: "r" }, t, { env: { PR_REVIEW_PR: "4; rm -rf" }, run })).rejects.toThrow(/number/);
  });

  it("PR: uses gh pr view output when available", async () => {
    const run = (async () => ({ code: 0, stderr: "", stdout: JSON.stringify({ number: 9, headRefOid: "abc", baseRefName: "main", url: "u", labels: [{ name: "x" }] }) })) as any;
    const rest = vi.fn(async () => ok([]));
    expect(await detectPr({ owner: "o", name: "r" }, { rest } as any, { env: {}, run })).toMatchObject({ number: 9, labels: ["x"] });
  });
});

describe("files", () => {
  it("paginates across pages and keeps fields", async () => {
    const mkFile = (i: number) => ({ filename: `f${i}.md`, status: "modified", additions: 1, deletions: 0, patch: "@@ -1 +1 @@\n-a\n+b" });
    const all = Array.from({ length: 250 }, (_, i) => mkFile(i));
    all[3] = { ...all[3]!, status: "renamed", previous_filename: "old.md" } as any;
    const rest = vi.fn(async (_m: string, path: string) => {
      const page = Number(/[?&]page=(\d+)/.exec(path)![1]);
      return ok(all.slice((page - 1) * 100, page * 100));
    });
    const files = await loadFiles({ transport: { rest } as any, repo: { owner: "o", name: "r" }, pr: 1, headSha: "h", baseRef: "main" });
    expect(files).toHaveLength(250);
    expect(rest).toHaveBeenCalledTimes(3);
    expect(files[3]).toMatchObject({ status: "renamed", previous_filename: "old.md", additions: 1, patchSource: "api" });
    expect(files[0]!.filename).toBe("f0.md");
  });

  it("falls back to git diff <merge-base>...<head> when patch is missing", async () => {
    const rest = vi.fn(async () => ok([{ filename: "big.md", status: "modified", additions: 5, deletions: 1 }, { filename: "img.png", status: "added", additions: 0, deletions: 0 }]));
    const run = vi.fn(async (_c: string, args: string[]) =>
      args[0] === "merge-base"
        ? { code: 0, stdout: "mb123\n", stderr: "" }
        : { code: 0, stdout: "diff --git a/big.md b/big.md\nindex 1..2\n--- a/big.md\n+++ b/big.md\n@@ -1 +1 @@\n-a\n+b\n", stderr: "" },
    );
    const files = await loadFiles({ transport: { rest } as any, repo: { owner: "o", name: "r" }, pr: 1, headSha: "head1", baseRef: "main", run: run as any });
    expect(run).toHaveBeenCalledWith("git", ["merge-base", "origin/main", "head1"], expect.anything());
    expect(run).toHaveBeenCalledWith("git", ["diff", "mb123...head1", "--", "big.md"], expect.anything());
    expect(files[0]).toMatchObject({ patchSource: "git" });
    expect(files[0]!.patch!.startsWith("@@ -1 +1 @@")).toBe(true);
    expect(files[1]).toMatchObject({ patchSource: "none" }); // no changes counted: no git call
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("stays patch-less when merge-base fails", async () => {
    const rest = vi.fn(async () => ok([{ filename: "big.md", status: "modified", additions: 5, deletions: 1 }]));
    const run = vi.fn(async () => ({ code: 128, stdout: "", stderr: "" }));
    const files = await loadFiles({ transport: { rest } as any, repo: { owner: "o", name: "r" }, pr: 1, headSha: "h", baseRef: "main", run: run as any });
    expect(files[0]!.patch).toBeUndefined();
  });
});
