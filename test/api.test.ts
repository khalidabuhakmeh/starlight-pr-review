import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiState, CreateDraftResponse, EnclosingResponse, SourceResponse, SubmitResponse } from "../src/shared/api.js";
import type { PrFile } from "../src/shared/types.js";
import { registerApi, type ApiDeps } from "../src/server/api.js";
import type { RouteCtx, RouteHandler } from "../src/server/channel.js";
import { HttpError } from "../src/server/errors.js";
import { GitHubError, withMarker } from "../src/server/github/client.js";
import { PrNotFoundError } from "../src/shared/pr-detect.mjs";
import { DriftGuard } from "../src/server/pr/drift.js";
import { HunkIndex } from "../src/server/pr/hunks.js";
import { StateStore } from "../src/server/state.js";

const FX = join(import.meta.dirname, "../src/markdown/fixtures");
const BASIC = readFileSync(join(FX, "basic.md"), "utf8");
const COMPONENTS = readFileSync(join(FX, "components.mdx"), "utf8");
const P = "src/content/docs/";
const HEAD = "a".repeat(40);

const ctxLines = (n: number) => Array.from({ length: n }, (_, i) => ` l${i}`).join("\n");
const files: PrFile[] = [
  // hunk 0 covers new lines 3..10, hunk 1 covers 14..16
  { filename: `${P}fx/basic.md`, status: "modified", additions: 2, deletions: 1, patchSource: "api", patch: `@@ -3,8 +3,8 @@\n${ctxLines(8)}\n@@ -14,3 +14,3 @@\n${ctxLines(3)}` },
  { filename: `${P}fx/components.mdx`, status: "modified", additions: 1, deletions: 0, patchSource: "api", patch: `@@ -1,10 +1,10 @@\n${ctxLines(10)}` },
  { filename: `${P}fx/gone.md`, status: "removed", additions: 0, deletions: 3, patchSource: "api", patch: "@@ -1,3 +0,0 @@\n-a\n-b\n-c" },
  { filename: `${P}fx/new-name.md`, status: "renamed", previous_filename: `${P}fx/old-name.md`, additions: 0, deletions: 0, patchSource: "none" },
  { filename: "astro/public/img.png", status: "added", additions: 0, deletions: 0, patchSource: "none" },
  { filename: `${P}fx/crlf.md`, status: "modified", additions: 1, deletions: 0, patchSource: "api", patch: "@@ -1,3 +1,3 @@\n a\n b\n c" },
];
const SOURCES: Record<string, string> = {
  [`${P}fx/basic.md`]: BASIC,
  [`${P}fx/components.mdx`]: COMPONENTS,
  [`${P}fx/crlf.md`]: "one\r\ntwo\r\nthree\r\n",
  [`${P}fx/new-name.md`]: "---\ntitle: x\n---\n# Renamed\n",
};

class Fake {
  routes = new Map<string, RouteHandler>();
  route(m: string, p: string, h: RouteHandler) {
    this.routes.set(`${m} ${p}`, h);
  }
  status() {
    return { enabled: true, dryRun: false };
  }
  async call(spec: string, input: { query?: Record<string, string>; body?: unknown } = {}) {
    const h = this.routes.get(spec);
    if (!h) throw new Error("no route " + spec);
    const [method, path] = spec.split(" ") as [string, string];
    try {
      const r = (await h({ method, path, query: new URLSearchParams(input.query ?? {}), body: input.body } as RouteCtx)) ?? {};
      return { status: r.status ?? 200, body: r.body as any };
    } catch (e) {
      if (e instanceof HttpError) return { status: e.status, body: { error: e.message, details: e.details } as any };
      throw e;
    }
  }
}

describe("no PR / redetect / checkout routes", () => {
  const mkRoot = () => realpathSync(mkdtempSync(join(tmpdir(), "prr-api-")));
  it("no PR: 422 with structured details, remembered briefly, cleared by POST /redetect (which runs detection again)", async () => {
    const f = new Fake();
    const nf = new PrNotFoundError("No open PR found for branch x", { branch: "x", sha: "a".repeat(40), tried: ["t1"], slug: "o/r" });
    const loadDeps = vi.fn().mockRejectedValueOnce(nf).mockRejectedValueOnce(nf).mockResolvedValue({ ...(await fullDeps()), drift: { stop: vi.fn(), cached: async () => ({ ok: true, localHead: "a", prHead: "a", checkedAt: null }) } } as any);
    registerApi(f as any, { root: mkRoot(), contentPrefix: "src/content/docs/", loadDeps });
    const a = await f.call("GET /state");
    expect(a.status).toBe(422);
    expect(a.body.details).toMatchObject({ code: "no-pr", repo: "o/r", branch: "x", tried: ["t1"] });
    await f.call("GET /state");
    expect(loadDeps).toHaveBeenCalledTimes(1); // second navigation does not hit gh again
    const r = await f.call("POST /redetect");
    expect(r.status).toBe(422); // still none: the empty state again
    expect(loadDeps).toHaveBeenCalledTimes(2);
  });
  it("GET /checkout reports the watcher status; a pinned PR is not watched", async () => {
    const f = new Fake();
    const d = await fullDeps();
    const status = vi.fn(async () => ({ branch: "o", head: null, changed: true, pr: null, reviewing: 1, pinned: false, checkedAt: "t" }));
    registerApi(f as any, { root: mkRoot(), contentPrefix: "src/content/docs/", loadDeps: async () => ({ ...d, checkout: { status } }) });
    expect((await f.call("GET /checkout")).body).toMatchObject({ changed: true, branch: "o" });
    const g = new Fake();
    registerApi(g as any, { root: mkRoot(), contentPrefix: "src/content/docs/", loadDeps: async () => d });
    expect((await g.call("GET /checkout")).body).toMatchObject({ pinned: true, changed: false });
  });
  it("POST /redetect after a switch loads the new PR's deps and stops the old drift timer", async () => {
    const f = new Fake();
    const d1 = await fullDeps();
    const d2 = { ...(await fullDeps()), pr: { ...(await fullDeps()).pr, number: 2 } };
    const stop = vi.spyOn(d1.drift, "stop");
    const loadDeps = vi.fn().mockResolvedValueOnce(d1).mockResolvedValueOnce(d2);
    registerApi(f as any, { root: mkRoot(), contentPrefix: "src/content/docs/", loadDeps });
    expect(((await f.call("GET /state")).body as ApiState).pr.number).toBe(1);
    expect(((await f.call("POST /redetect")).body as ApiState).pr.number).toBe(2);
    expect(stop).toHaveBeenCalled();
  });
});

async function fullDeps(): Promise<ApiDeps> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "prr-api-")));
  return {
    repo: { owner: "o", name: "r" },
    pr: { number: 1, headRefOid: HEAD, baseRefName: "main", url: "u", labels: [], title: "T", author: "me" },
    viewer: "me", dryRun: false, viewedStates: null, files: [], index: new HunkIndex([]),
    store: new StateStore({ root, repo: "o/r", pr: 1 }),
    drift: new DriftGuard({ getLocalHead: async () => HEAD, getPrHead: async () => HEAD }),
    client: { reviewId: undefined } as any,
    readSource: async () => "",
  } as ApiDeps;
}

describe("review API", () => {
  let fake: Fake;
  let deps: ApiDeps;
  let client: any;
  let prHead: string;
  let localHead: string;
  let threadSeq: number;
  let remote: { deleted: Set<string>; reviewDeleted: boolean };

  beforeEach(() => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "prr-api-")));
    prHead = HEAD;
    localHead = HEAD;
    threadSeq = 0;
    remote = { deleted: new Set(), reviewDeleted: false };
    client = {
      reviewId: undefined,
      getOrCreatePendingReview: vi.fn(async () => ({ id: "R1", commitOid: HEAD, adopted: false })),
      addThread: vi.fn(async () => ({ threadId: `T${++threadSeq}`, commentId: `C${threadSeq}`, adopted: false })),
      updateComment: vi.fn(async () => undefined),
      deleteComment: vi.fn(async () => undefined),
      submit: vi.fn(async () => ({ id: "R1", state: "COMMENTED", url: "https://github.com/o/r/pull/1#pullrequestreview-1" })),
      findCommentByMarker: vi.fn(async () => null),
      // remote pending review = every locally synced draft, minus anything "deleted on github.com" by the test
      readPending: vi.fn(async () => {
        if (remote.reviewDeleted) return { review: null, comments: [] };
        return {
          review: { id: "R1", commitOid: HEAD, adopted: true },
          comments: deps.store.read().drafts.filter((x) => x.status === "synced" && x.ghCommentId && !remote.deleted.has(x.draftId)).map((x) => ({ id: x.ghCommentId!, body: withMarker(x.draftId, "b") })),
        };
      }),
    };
    deps = {
      repo: { owner: "o", name: "r" },
      pr: { number: 1, headRefOid: HEAD, baseRefName: "main", url: "https://github.com/o/r/pull/1", labels: [], title: "T", author: "me" },
      viewer: "me",
      dryRun: false,
      viewedStates: null,
      files,
      index: new HunkIndex(files),
      store: new StateStore({ root, repo: "o/r", pr: 1 }),
      drift: new DriftGuard({ getLocalHead: async () => localHead, getPrHead: async () => prHead }),
      client,
      readSource: async (p) => {
        if (!(p in SOURCES)) throw new Error("no such file " + p);
        return SOURCES[p]!;
      },
    };
    fake = new Fake();
    registerApi(fake as any, { root, contentPrefix: "src/content/docs/", loadDeps: async () => deps, now: () => new Date("2026-12-02T10:00:00Z") });
  });

  const create = (b: object) => fake.call("POST /drafts", { body: { path: `${P}fx/basic.md`, startLine: 4, endLine: 4, body: "hello", ...b } });

  describe("GET /state", () => {
    it("returns files in order with urls, hunks, sections, diff links and flags", async () => {
      const r = await fake.call("GET /state");
      const s = r.body as ApiState;
      expect(r.status).toBe(200);
      expect(s).toMatchObject({ repo: "o/r", viewer: { login: "me" }, dryRun: false, reviewId: null, drafts: [], rounds: [] });
      expect(s.pr).toMatchObject({ number: 1, title: "T", author: "me", headRefOid: HEAD });
      expect(s.drift).toMatchObject({ ok: true, localHead: HEAD, prHead: HEAD });
      expect(s.files.map((f) => f.path)).toEqual(files.map((f) => f.filename));
      const basic = s.files[0]!;
      expect(basic).toMatchObject({ isPage: true, url: "/fx/basic/", additions: 2 });
      expect(basic.diffUrl).toBe(`https://github.com/o/r/pull/1/files#diff-${createHash("sha256").update(basic.path).digest("hex")}`);
      expect(basic.hunks).toHaveLength(2);
      expect(basic.hunks[0]).toMatchObject({ newStart: 3, newEnd: 10, sectionHeadingLine: 1, sectionTitle: "Title" });
      expect(basic.hunks[1]).toMatchObject({ newStart: 14, sectionHeadingLine: 5, sectionTitle: "Badge heading" }); // badge stripped
      expect(s.files[1]!.hunks[0]!.sectionTitle).toBeNull(); // no headings in components.mdx
      expect(s.files[2]).toMatchObject({ disabled: "deleted", isPage: true });
      expect(s.files[3]).toMatchObject({ status: "renamed", previousPath: `${P}fx/old-name.md`, url: "/fx/new-name/", previousUrl: "/fx/old-name/", hunks: [] });
      expect(s.files[4]).toMatchObject({ isPage: false });
      expect(s.files[4]!.url).toBeUndefined();
    });
  });

  describe("GET /source", () => {
    it("serves lines without a trailing CR when the blob has CRLF endings", async () => {
      const r = await fake.call("GET /source", { query: { path: `${P}fx/crlf.md`, start: "2", end: "3" } });
      expect(r.body.lines).toEqual(["two", "three"]);
    });
    it("serves exact lines at the PR head", async () => {
      const r = await fake.call("GET /source", { query: { path: `${P}fx/basic.md`, start: "5", end: "5" } });
      expect(r.body as SourceResponse).toEqual({ path: `${P}fx/basic.md`, start: 5, end: 5, lines: ["## Badge heading :badge[Optional]"] });
      const many = await fake.call("GET /source", { query: { path: `${P}fx/basic.md`, start: "13", end: "14" } });
      expect(many.body.lines).toEqual(["// Program.cs", "var a = 1;"]);
    });
    it("refuses paths not in the PR, traversal, deleted files and bad ranges", async () => {
      expect((await fake.call("GET /source", { query: { path: "astro/package.json", start: "1" } })).status).toBe(422);
      for (const p of ["../../etc/passwd", "/etc/passwd", `${P}fx/../../../x`, "a\0b"]) {
        expect((await fake.call("GET /source", { query: { path: p, start: "1" } })).status, p).toBe(422);
      }
      expect((await fake.call("GET /source", { query: { path: `${P}fx/gone.md`, start: "1" } })).status).toBe(422);
      expect((await fake.call("GET /source", { query: { path: `${P}fx/basic.md`, start: "0" } })).status).toBe(422);
      expect((await fake.call("GET /source", { query: { path: `${P}fx/basic.md`, start: "5", end: "3" } })).status).toBe(422);
      expect((await fake.call("GET /source", { query: { path: `${P}fx/basic.md`, start: "1", end: "999" } })).status).toBe(422);
      expect((await fake.call("GET /source", { query: { start: "1" } })).status).toBe(422);
    });
  });

  describe("GET /source/enclosing", () => {
    const enc = async (file: string, line: number) => fake.call("GET /source/enclosing", { query: { path: `${P}fx/${file}`, line: String(line) } });
    it(".mdx: innermost JSX element, else the top-level block", async () => {
      expect((await enc("components.mdx", 5)).body as EnclosingResponse).toMatchObject({ kind: "jsx", name: "Version", start: 3, end: 7 });
      expect((await enc("components.mdx", 12)).body).toMatchObject({ kind: "jsx", name: "TabItem", start: 10, end: 14 });
      expect((await enc("components.mdx", 9)).body).toMatchObject({ kind: "jsx", name: "Tabs", start: 9, end: 15 });
      expect((await enc("components.mdx", 1)).body).toMatchObject({ kind: "block", start: 1, end: 1 });
      expect((await enc("components.mdx", 18)).body).toMatchObject({ kind: "block", start: 17, end: 19 });
      expect((await enc("components.mdx", 2)).status).toBe(422); // blank line
    });
    it(".md: top-level blocks (table, code fence), frontmatter-safe", async () => {
      expect((await enc("basic.md", 9)).body).toMatchObject({ kind: "block", start: 7, end: 10 });
      expect((await enc("basic.md", 14)).body).toMatchObject({ kind: "block", start: 12, end: 16 });
      expect((await enc("basic.md", 3)).body).toMatchObject({ kind: "block", start: 3, end: 3 });
    });
    it("frontmatter is blanked without shifting lines", async () => {
      SOURCES[`${P}fx/new-name.md`] = "---\ntitle: a <b> {c}\n---\n# Renamed\n\ntext\n";
      expect((await enc("new-name.md", 4)).body).toMatchObject({ kind: "block", start: 4, end: 4 });
      expect((await enc("new-name.md", 2)).status).toBe(422);
    });
    it("rejects non-markdown and unknown files", async () => {
      expect((await fake.call("GET /source/enclosing", { query: { path: "astro/public/img.png", line: "1" } })).status).toBe(422);
      expect((await fake.call("GET /source/enclosing", { query: { path: "nope.md", line: "1" } })).status).toBe(422);
    });
  });

  describe("GET /classify", () => {
    it("maps hunk classification", async () => {
      const c = (path: string, s: number, e: number) => fake.call("GET /classify", { query: { path, start: String(s), end: String(e) } });
      expect((await c(`${P}fx/basic.md`, 4, 6)).body).toEqual({ kind: "line" });
      expect((await c(`${P}fx/basic.md`, 12, 12)).body).toEqual({ kind: "file", reason: "outside-hunk" });
      expect((await c(`${P}fx/basic.md`, 9, 15)).body).toEqual({ kind: "file", reason: "spans-hunks" });
      expect((await c(`${P}fx/gone.md`, 1, 1)).body).toEqual({ kind: "disabled", reason: "deleted" });
    });
  });

  describe("POST /drafts", () => {
    it("creates a LINE draft with a suggestion on the pending review", async () => {
      const r = await create({ startLine: 4, endLine: 6, body: "tighten", suggestion: "new a\nnew b\nnew c" });
      const resp = r.body as CreateDraftResponse;
      expect(r.status).toBe(200);
      expect(resp.classification).toEqual({ kind: "line" });
      expect(resp.draft).toMatchObject({ kind: "line", status: "synced", ghThreadId: "T1", ghCommentId: "C1", commitSha: HEAD, startLine: 4, endLine: 6 });
      expect(resp.draft.createdAt).toMatch(/^2026-12-02T\d\d:00:00[+-]\d\d:\d\d$/);
      expect(client.getOrCreatePendingReview).toHaveBeenCalledWith(HEAD);
      const arg = client.addThread.mock.calls[0][0];
      expect(arg).toMatchObject({ path: `${P}fx/basic.md`, subjectType: "LINE", line: 6, startLine: 4 });
      expect(arg.body).toBe("tighten\n\n```suggestion\nnew a\nnew b\nnew c\n```");
      expect(arg.draftId).toBe(resp.draft.draftId);
      expect(deps.store.read()).toMatchObject({ reviewId: "R1", drafts: [{ draftId: resp.draft.draftId, status: "synced" }] });
    });

    it("creates a FILE draft (outside any hunk) with quote, permalink and Proposed text", async () => {
      const r = await create({ startLine: 12, endLine: 14, body: "Needs rewording", quote: "var a\nvar b", suggestion: "better" });
      expect(r.status).toBe(200);
      expect(r.body.classification).toEqual({ kind: "file", reason: "outside-hunk" });
      const arg = client.addThread.mock.calls[0][0];
      expect(arg).toMatchObject({ subjectType: "FILE", path: `${P}fx/basic.md` });
      expect(arg.line).toBeUndefined();
      expect(arg.body).toContain("Needs rewording");
      expect(arg.body).toContain("**Quoted text**\n\n```text\nvar a\nvar b\n```");
      expect(arg.body).toContain(`Source: https://github.com/o/r/blob/${HEAD}/${P}fx/basic.md#L12-L14`);
      expect(arg.body).toContain("**Proposed text**");
      expect(arg.body).not.toContain("```suggestion");
    });

    it("a range across two hunks becomes FILE (A7)", async () => {
      const r = await create({ startLine: 9, endLine: 15, body: "x" });
      expect(r.body.classification).toEqual({ kind: "file", reason: "spans-hunks" });
    });

    it("drift: 409, nothing persisted or sent", async () => {
      prHead = "b".repeat(40);
      const r = await create({});
      expect(r.status).toBe(409);
      expect(r.body.details).toMatchObject({ ok: false, localHead: HEAD, prHead });
      expect(client.getOrCreatePendingReview).not.toHaveBeenCalled();
      expect(client.addThread).not.toHaveBeenCalled();
      expect(deps.store.read().drafts).toEqual([]);
    });

    it("GET /state serves the cached drift status without a GitHub call, but a write still checks the head at once (409)", async () => {
      expect((await fake.call("GET /state")).body.drift.ok).toBe(true); // first read: fills the status
      const calls = vi.spyOn(deps.drift, "check");
      prHead = "b".repeat(40); // the PR moved on GitHub; the cached status is still fresh
      const st = await fake.call("GET /state");
      expect(st.body.drift.ok).toBe(true); // served from the cache
      expect(calls).not.toHaveBeenCalled(); // a read never starts a synchronous GitHub check
      const r = await create({});
      expect(r.status).toBe(409); // the write re-checked synchronously
      expect(r.body.details).toMatchObject({ ok: false, prHead });
      expect(calls).toHaveBeenCalled();
      expect(client.addThread).not.toHaveBeenCalled();
    });

    it("a draft commit that is not the PR head is rejected with 409 (stale headRefOid)", async () => {
      // local == PR head, but the server's loaded headRefOid is stale
      deps.pr = { ...deps.pr, headRefOid: "c".repeat(40) };
      expect((await create({})).status).toBe(409);
      expect(client.addThread).not.toHaveBeenCalled();
    });

    it("body over 65,536 chars: 422, nothing persisted or sent", async () => {
      const r = await create({ body: "x".repeat(65_536) });
      expect(r.status).toBe(422);
      expect(r.body.error).toMatch(/65536/);
      const r2 = await create({ body: "ok", suggestion: "y".repeat(70_000) });
      expect(r2.status).toBe(422);
      expect(client.addThread).not.toHaveBeenCalled();
      expect(deps.store.read().drafts).toEqual([]);
    });

    it("validates input and refuses deleted / unknown files", async () => {
      expect((await create({ startLine: 0 })).status).toBe(422);
      expect((await create({ startLine: 5, endLine: 4 })).status).toBe(422);
      expect((await create({ body: "" })).status).toBe(422);
      expect((await create({ path: "nope.md" })).status).toBe(422);
      expect((await create({ path: `${P}fx/gone.md`, startLine: 1, endLine: 1 })).status).toBe(422);
      expect((await fake.call("POST /drafts", { body: "nope" })).status).toBe(422);
      expect((await create({ body: "", suggestion: "" })).status).toBe(200); // a pure deletion suggestion needs no comment
    });

    it("GitHub rejection: draft kept with status error, 422 with GitHub's text", async () => {
      client.addThread.mockRejectedValueOnce(new GitHubError("GitHub rejected the request (addPullRequestReviewThread.thread is null)", { status: 200, type: "NULL_PAYLOAD" }));
      const r = await create({});
      expect(r.status).toBe(422);
      expect(r.body.error).toMatch(/is null/);
      expect(r.body.details.draft).toMatchObject({ status: "error" });
      expect(deps.store.read().drafts[0]).toMatchObject({ status: "error", error: expect.stringMatching(/is null/) });
    });

    it("network/5xx failure maps to 502", async () => {
      client.addThread.mockRejectedValueOnce(new GitHubError("GitHub request failed: timeout", { transient: true }));
      expect((await create({})).status).toBe(502);
    });

    it("serialises concurrent creates: one pending review, all threads added in order", async () => {
      let inFlight = 0;
      let max = 0;
      client.addThread.mockImplementation(async () => {
        max = Math.max(max, ++inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
        return { threadId: `T${++threadSeq}`, commentId: `C${threadSeq}`, adopted: false };
      });
      const rs = await Promise.all([1, 2, 3, 4].map((i) => create({ body: `c${i}` })));
      expect(rs.every((r) => r.status === 200)).toBe(true);
      expect(max).toBe(1);
      expect(deps.store.read().drafts).toHaveLength(4);
    });
  });

  describe("update / delete", () => {
    it("update re-formats and calls updateComment with the draft id", async () => {
      const id = (await create({ body: "one", suggestion: "s1" })).body.draft.draftId;
      const r = await fake.call("POST /drafts/update", { body: { draftId: id, body: "two", suggestion: "s2" } });
      expect(r.status).toBe(200);
      expect(client.updateComment).toHaveBeenCalledWith("C1", id, "two\n\n```suggestion\ns2\n```");
      expect(r.body.draft).toMatchObject({ body: "two", suggestion: "s2", status: "synced" });
      expect(deps.store.read().drafts[0]).toMatchObject({ body: "two", suggestion: "s2" });
      // dropping the suggestion
      await fake.call("POST /drafts/update", { body: { draftId: id, body: "three" } });
      expect(client.updateComment).toHaveBeenLastCalledWith("C1", id, "three");
      expect(deps.store.read().drafts[0]!.suggestion).toBeUndefined();
    });
    it("update of an errored draft retries the sync", async () => {
      client.addThread.mockRejectedValueOnce(new GitHubError("nope", { status: 200, type: "X" }));
      await create({});
      const id = deps.store.read().drafts[0]!.draftId;
      const r = await fake.call("POST /drafts/update", { body: { draftId: id, body: "fixed" } });
      expect(r.status).toBe(200);
      expect(r.body.draft).toMatchObject({ status: "synced", body: "fixed" });
      expect(client.updateComment).not.toHaveBeenCalled();
    });
    it("update/delete unknown draft is 404; update over the limit is 422", async () => {
      expect((await fake.call("POST /drafts/update", { body: { draftId: "nope", body: "x" } })).status).toBe(404);
      expect((await fake.call("POST /drafts/delete", { body: { draftId: "nope" } })).status).toBe(404);
      const id = (await create({})).body.draft.draftId;
      expect((await fake.call("POST /drafts/update", { body: { draftId: id, body: "x".repeat(70_000) } })).status).toBe(422);
      expect(client.updateComment).not.toHaveBeenCalled();
    });
    it("delete removes the comment on GitHub and the draft locally", async () => {
      const id = (await create({})).body.draft.draftId;
      const r = await fake.call("POST /drafts/delete", { body: { draftId: id } });
      expect(r.body).toEqual({ ok: true });
      expect(client.deleteComment).toHaveBeenCalledWith("C1");
      expect(deps.store.read().drafts).toEqual([]);
    });
    it("delete of a draft without ids looks for an orphaned thread by marker first", async () => {
      client.addThread.mockRejectedValueOnce(new GitHubError("timeout", { transient: true }));
      await create({});
      const id = deps.store.read().drafts[0]!.draftId;
      client.findCommentByMarker.mockResolvedValueOnce({ id: "CORPHAN" });
      await fake.call("POST /drafts/delete", { body: { draftId: id } });
      expect(client.findCommentByMarker).toHaveBeenCalledWith(id);
      expect(client.deleteComment).toHaveBeenCalledWith("CORPHAN");
    });
  });

  describe("POST /submit", () => {
    const submit = (b: object = {}) => fake.call("POST /submit", { body: { event: "COMMENT", body: "summary", ...b } });

    it("submits, archives the round, clears drafts and returns the URL", async () => {
      const id = (await create({})).body.draft.draftId;
      const r = await submit();
      const resp = r.body as SubmitResponse;
      expect(r.status).toBe(200);
      expect(client.submit).toHaveBeenCalledWith("COMMENT", "summary");
      expect(resp.url).toMatch(/pullrequestreview/);
      expect(resp.round).toMatchObject({ reviewId: "R1", event: "COMMENT", draftIds: [id] });
      const st = deps.store.read();
      expect(st.drafts).toEqual([]);
      expect(st.rounds).toHaveLength(1);
      expect(st.reviewId).toBeNull();
    });

    it("own-PR APPROVE: 422 with GitHub's text verbatim; review and drafts stay pending", async () => {
      await create({});
      client.submit.mockRejectedValueOnce(new GitHubError("Could not approve for pull request review. Can not approve your own pull request", { status: 200, type: "UNPROCESSABLE" }));
      const r = await submit({ event: "APPROVE" });
      expect(r.status).toBe(422);
      expect(r.body.error).toBe("Could not approve for pull request review. Can not approve your own pull request");
      expect(r.body.details).toMatchObject({ reviewStillPending: true });
      expect(deps.store.read().drafts).toHaveLength(1);
      expect(deps.store.read().rounds).toEqual([]);
      expect((await submit({ event: "COMMENT" })).status).toBe(200); // retry as COMMENT
    });

    it("a second submit while one is in flight gets 409; only one reaches GitHub", async () => {
      await create({});
      client.submit.mockImplementation(async () => {
        await new Promise((r) => setTimeout(r, 20));
        return { id: "R1", state: "COMMENTED", url: "u" };
      });
      const [a, b] = await Promise.all([submit(), submit()]);
      expect([a.status, b.status].sort()).toEqual([200, 409]);
      expect(client.submit).toHaveBeenCalledTimes(1);
    });

    it("re-checks drift (409) and sends nothing", async () => {
      await create({});
      prHead = "d".repeat(40);
      expect((await submit()).status).toBe(409);
      expect(client.submit).not.toHaveBeenCalled();
    });

    it("retries unsynced drafts first; blocks the submit and lists them if they still fail", async () => {
      client.addThread.mockRejectedValueOnce(new GitHubError("bad", { status: 200, type: "X" }));
      await create({});
      const id = deps.store.read().drafts[0]!.draftId;
      // retry succeeds -> submit proceeds
      expect((await submit()).status).toBe(200);
      expect(client.addThread).toHaveBeenCalledTimes(2);
      expect(deps.store.read().rounds[0]!.draftIds).toEqual([id]);

      client.addThread.mockRejectedValue(new GitHubError("still bad", { status: 200, type: "X" }));
      await create({ body: "again" });
      const r = await submit();
      expect(r.status).toBe(409);
      expect(r.body.details.failed).toHaveLength(1);
      expect(r.body.details.failed[0].error).toMatch(/still bad/);
      expect(client.submit).toHaveBeenCalledTimes(1); // only the first, successful submit
    });

    describe("remote reconciliation before submit", () => {
      it("all comments present: submits normally and says the remote check passed", async () => {
        await create({});
        const r = await submit();
        expect(r.status).toBe(200);
        expect(r.body.remoteCheck).toBe("ok");
        expect(client.readPending).toHaveBeenCalledTimes(1);
      });
      it("a comment deleted elsewhere blocks the submit (409) with details.missing; nothing is posted", async () => {
        const a = (await create({ startLine: 4, endLine: 6 })).body.draft.draftId;
        const b = (await create({ body: "second", startLine: 9 , endLine: 9 })).body.draft.draftId;
        remote.deleted.add(a);
        const r = await submit();
        expect(r.status).toBe(409);
        expect(r.body.details).toEqual({ missing: [{ draftId: a, path: `${P}fx/basic.md`, line: 6 }], reviewStale: false, repair: "POST /submit/repair" });
        expect(r.body.error).toMatch(/no longer exist/);
        expect(client.submit).not.toHaveBeenCalled();
        expect(deps.store.read().drafts.map((x) => x.draftId)).toEqual([a, b]); // nothing archived or dropped
        expect(deps.store.read().rounds).toEqual([]);
      });
      it("repair re-adds the missing draft from the stored draft; the next submit succeeds", async () => {
        const a = (await create({ body: "keep me", suggestion: "S" })).body.draft.draftId;
        remote.deleted.add(a);
        expect((await submit()).status).toBe(409);
        client.addThread.mockClear();
        const rep = await fake.call("POST /submit/repair");
        expect(rep.status).toBe(200);
        expect(rep.body.repaired).toEqual([{ draftId: a, path: `${P}fx/basic.md`, line: 4 }]);
        const arg = client.addThread.mock.calls[0][0];
        expect(arg).toMatchObject({ draftId: a, path: `${P}fx/basic.md`, line: 4 });
        expect(arg.body).toBe("keep me\n\n```suggestion\nS\n```");
        remote.deleted.clear(); // the re-added comment exists remotely now (new comment id from the mock)
        const again = await submit();
        expect(again.status).toBe(200);
        expect(client.submit).toHaveBeenCalledTimes(1);
      });
      it("a deleted pending review (stale review id) blocks with reviewStale; repair recreates the review and re-adds every draft", async () => {
        const ids = [(await create({ body: "one" })).body.draft.draftId, (await create({ body: "two", startLine: 5, endLine: 5 })).body.draft.draftId];
        remote.reviewDeleted = true;
        const r = await submit();
        expect(r.status).toBe(409);
        expect(r.body.details.reviewStale).toBe(true);
        expect(r.body.details.missing.map((m: any) => m.draftId)).toEqual(ids);
        expect(client.submit).not.toHaveBeenCalled();
        client.getOrCreatePendingReview.mockClear();
        client.getOrCreatePendingReview.mockImplementation(async () => {
          remote.reviewDeleted = false; // GitHub now has a fresh pending review
          return { id: "R2", commitOid: HEAD, adopted: false };
        });
        const rep = await fake.call("POST /submit/repair");
        expect(rep.body.repaired.map((m: any) => m.draftId)).toEqual(ids);
        expect(client.getOrCreatePendingReview).toHaveBeenCalled();
        expect(deps.store.read().reviewId).toBe("R2");
        expect(deps.store.read().drafts.every((x) => x.status === "synced")).toBe(true);
        expect((await submit()).status).toBe(200); // reviewer confirms: submit now goes through
      });
      it("a pending review that never had synced drafts does not block a body-only submit", async () => {
        remote.reviewDeleted = true;
        expect((await submit()).status).toBe(200);
      });
      it("DRY_RUN: no remote read, and the response says so", async () => {
        deps.dryRun = true;
        await create({});
        remote.deleted.add(deps.store.read().drafts[0]!.draftId);
        const r = await submit();
        expect(r.status).toBe(200);
        expect(r.body.remoteCheck).toBe("skipped-dry-run");
        expect(client.readPending).not.toHaveBeenCalled();
        expect((await fake.call("POST /submit/repair")).status).toBe(409);
      });
      it("a GitHub read failure blocks the submit with a clear message", async () => {
        await create({});
        client.readPending.mockRejectedValueOnce(new GitHubError("GitHub request failed: timeout", { transient: true }));
        const r = await submit();
        expect(r.status).toBe(502);
        expect(r.body.error).toMatch(/Cannot verify the pending review/);
        expect(client.submit).not.toHaveBeenCalled();
      });
    });

    describe("drafts made on an older commit (after --refresh / restart)", () => {
      const OLD = "0".repeat(40);
      const NEW = "e".repeat(40);
      const writes = () => [client.getOrCreatePendingReview, client.addThread, client.updateComment, client.deleteComment, client.submit].map((f: any) => f.mock.calls.length);
      /** persisted state from before the refresh: a draft on OLD; the restarted server now sees NEW everywhere */
      const seed = async (status: "synced" | "local" | "error", commitSha = OLD, id = "dead-01") => {
        await deps.store.update((s) => {
          s.reviewId = "R1";
          s.drafts.push({ draftId: id, path: `${P}fx/basic.md`, startLine: 4, endLine: 4, kind: "line", body: "old comment", commitSha, createdAt: "t", status, ...(status === "synced" ? { ghCommentId: `C-${id}`, ghThreadId: `T-${id}` } : {}) });
        });
      };
      const refreshed = () => {
        prHead = NEW;
        localHead = NEW;
        deps.pr = { ...deps.pr, headRefOid: NEW }; // a freshly started server
      };
      beforeEach(() => {
        client.readPending.mockImplementation(async () => ({
          review: { id: "R1", commitOid: OLD, adopted: true },
          comments: deps.store.read().drafts.filter((x) => x.status === "synced").map((x) => ({ id: x.ghCommentId!, body: withMarker(x.draftId, "b") })),
        }));
      });

      it("a SYNCED draft on the old commit blocks the submit with 409 and zero GitHub writes", async () => {
        await seed("synced");
        refreshed();
        const r = await submit();
        expect(r.status).toBe(409);
        expect(r.body.details).toMatchObject({ stale: [{ draftId: "dead-01", path: `${P}fx/basic.md`, line: 4, commitSha: OLD }], acknowledge: "resubmit with acknowledgeStale: true" });
        expect(writes()).toEqual([0, 0, 0, 0, 0]);
        expect(deps.store.read().rounds).toEqual([]);
        expect(deps.store.read().drafts).toHaveLength(1);
      });

      it("with acknowledgeStale: true the submit proceeds; the comment stays on its original commit", async () => {
        await seed("synced");
        refreshed();
        const r = await submit({ acknowledgeStale: true });
        expect(r.status).toBe(200);
        expect(client.submit).toHaveBeenCalledTimes(1);
        expect(client.addThread).not.toHaveBeenCalled(); // nothing re-added or moved
        expect(r.body.round.draftIds).toEqual(["dead-01"]);
      });

      it("an UNSYNCED draft on the old commit is never synced, even with the acknowledgement", async () => {
        await seed("local");
        refreshed();
        for (const extra of [{}, { acknowledgeStale: true }]) {
          const r = await submit(extra);
          expect(r.status).toBe(409);
          expect(r.body.details.failed).toEqual([{ draftId: "dead-01", error: "draft was made on an older commit" }]);
        }
        await seed("error", OLD, "dead-02");
        expect((await submit({ acknowledgeStale: true })).status).toBe(409);
        expect(writes()).toEqual([0, 0, 0, 0, 0]);
      });

      it("a stale unsynced draft blocks before any fresh draft is synced (no partial writes)", async () => {
        await seed("local", OLD, "5ca1e");
        await seed("local", NEW, "fa57");
        refreshed();
        expect((await submit({ acknowledgeStale: true })).status).toBe(409);
        expect(writes()).toEqual([0, 0, 0, 0, 0]);
      });

      it("the cached head in d.pr is not trusted: a draft matching the stale cache is still stale, and the review is created at the fresh head", async () => {
        await seed("synced", OLD); // matches the startup-cached head...
        prHead = NEW;
        localHead = NEW; // ...but the PR moved on and the local checkout followed
        deps.pr = { ...deps.pr, headRefOid: OLD }; // stale cache
        expect((await submit()).status).toBe(409);
        await deps.store.update((s) => void s.drafts.push({ draftId: "fa57", path: `${P}fx/basic.md`, startLine: 5, endLine: 5, kind: "line", body: "b", commitSha: NEW, createdAt: "t", status: "local" }));
        const r = await submit({ acknowledgeStale: true });
        expect(r.status).toBe(200);
        expect(client.getOrCreatePendingReview).toHaveBeenCalledWith(NEW);
        expect(client.getOrCreatePendingReview).not.toHaveBeenCalledWith(OLD);
      });

      it("drift still wins: local HEAD behind the PR head is a 409 before anything else", async () => {
        await seed("synced");
        prHead = NEW; // local stays HEAD
        const r = await submit({ acknowledgeStale: true });
        expect(r.status).toBe(409);
        expect(r.body.details).toMatchObject({ ok: false, localHead: HEAD, prHead: NEW });
        expect(writes()).toEqual([0, 0, 0, 0, 0]);
      });

      it("update/retry of an UNSYNCED draft made on the old commit is a 409 with zero GitHub writes; the draft is unchanged", async () => {
        await seed("error", OLD, "dead-03");
        refreshed();
        const r = await fake.call("POST /drafts/update", { body: { draftId: "dead-03", body: "edited after refresh" } });
        expect(r.status).toBe(409);
        expect(r.body.details).toMatchObject({ stale: [{ draftId: "dead-03", path: `${P}fx/basic.md`, line: 4, commitSha: OLD }] });
        expect(writes()).toEqual([0, 0, 0, 0, 0]);
        expect(deps.store.read().drafts[0]).toMatchObject({ draftId: "dead-03", body: "old comment", status: "error" });
      });

      it("update/retry of an unsynced draft under drift is a 409 before any write", async () => {
        await seed("local", HEAD, "dead-04");
        prHead = NEW; // local checkout is behind the PR
        const r = await fake.call("POST /drafts/update", { body: { draftId: "dead-04", body: "edited" } });
        expect(r.status).toBe(409);
        expect(r.body.details).toMatchObject({ ok: false, localHead: HEAD, prHead: NEW });
        expect(writes()).toEqual([0, 0, 0, 0, 0]);
        expect(deps.store.read().drafts[0]).toMatchObject({ body: "old comment", status: "local" });
      });

      it("editing a SYNCED draft made on the old commit only updates that comment's body (its anchor is unchanged)", async () => {
        await seed("synced", OLD, "dead-05");
        refreshed();
        const r = await fake.call("POST /drafts/update", { body: { draftId: "dead-05", body: "reworded" } });
        expect(r.status).toBe(200);
        expect(client.updateComment).toHaveBeenCalledTimes(1);
        expect(client.addThread).not.toHaveBeenCalled();
        expect(client.getOrCreatePendingReview).not.toHaveBeenCalled();
      });

      it("update/retry in a still-running server after a refresh creates the pending review at the fresh head, not the cached one", async () => {
        await seed("error", NEW, "fa58");
        prHead = NEW;
        localHead = NEW;
        deps.pr = { ...deps.pr, headRefOid: OLD }; // stale startup cache in a server that kept running
        const r = await fake.call("POST /drafts/update", { body: { draftId: "fa58", body: "retry on the new head" } });
        expect(r.status).toBe(200);
        expect(client.getOrCreatePendingReview).toHaveBeenCalledWith(NEW);
        expect(client.getOrCreatePendingReview).not.toHaveBeenCalledWith(OLD);
        expect(client.addThread).toHaveBeenCalledTimes(1);
        expect(r.body.draft).toMatchObject({ draftId: "fa58", status: "synced", body: "retry on the new head" });
      });

      it("repair under drift is a 409 with no write", async () => {
        await seed("synced");
        remote.deleted.add("dead-01");
        prHead = NEW; // local checkout is behind
        const r = await fake.call("POST /submit/repair");
        expect(r.status).toBe(409);
        expect(writes()).toEqual([0, 0, 0, 0, 0]);
        expect(client.readPending).not.toHaveBeenCalled();
      });

      it("repair skips missing drafts made on an older commit and reports them; fresh ones are re-added at the fresh head", async () => {
        await seed("synced", OLD, "5ca1e");
        await seed("synced", NEW, "fa57");
        refreshed();
        client.readPending.mockResolvedValue({ review: { id: "R1", commitOid: NEW, adopted: true }, comments: [] }); // both deleted remotely
        const r = await fake.call("POST /submit/repair");
        expect(r.status).toBe(200);
        expect(r.body.repaired.map((m: any) => m.draftId)).toEqual(["fa57"]);
        expect(r.body.skipped).toEqual([{ draftId: "5ca1e", path: `${P}fx/basic.md`, line: 4, reason: "made on an older commit" }]);
        expect(client.addThread).toHaveBeenCalledTimes(1);
        expect(client.addThread.mock.calls[0][0].draftId).toBe("fa57");
        expect(client.getOrCreatePendingReview).toHaveBeenCalledWith(NEW);
        expect(deps.store.read().drafts.find((x) => x.draftId === "5ca1e")).toMatchObject({ status: "synced", ghCommentId: "C-5ca1e" }); // untouched
      });
    });

    it("validates the event", async () => {
      expect((await submit({ event: "MERGE" })).status).toBe(422);
    });
  });

  describe("DRY_RUN", () => {
    it("responses carry dryRun", async () => {
      deps.dryRun = true;
      expect(((await fake.call("GET /state")).body as ApiState).dryRun).toBe(true);
      const c = await create({});
      expect(c.body.dryRun).toBe(true);
      expect((await fake.call("POST /drafts/update", { body: { draftId: c.body.draft.draftId, body: "x" } })).body.dryRun).toBe(true);
      expect((await submit()).body.dryRun).toBe(true);
    });
    const submit = () => fake.call("POST /submit", { body: { event: "COMMENT", body: "s" } });
  });

  it("dependency failure is a clear 502 and is retried on the next request", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "prr-api-")));
    const f = new Fake();
    const loadDeps = vi.fn().mockRejectedValueOnce(new Error("gh not authenticated")).mockResolvedValue(deps);
    registerApi(f as any, { root, contentPrefix: "src/content/docs/", loadDeps });
    const bad = await f.call("GET /state");
    expect(bad.status).toBe(502);
    expect(bad.body.error).toMatch(/gh not authenticated/);
    expect((await f.call("GET /state")).status).toBe(200);
  });
});
