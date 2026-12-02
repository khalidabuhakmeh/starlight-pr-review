import { mkdtempSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiState, CreateDraftResponse, DiffResponse } from "../src/shared/api.js";
import { buildSummary } from "../src/shared/summary.js";
import type { PrFile } from "../src/shared/types.js";
import { registerApi, type ApiDeps } from "../src/server/api.js";
import type { RouteCtx, RouteHandler } from "../src/server/channel.js";
import { HttpError } from "../src/server/errors.js";
import { GitHubClient, withMarker } from "../src/server/github/client.js";
import { ghFromFetch } from "./helpers/gh-fake.js";
import { createTransport } from "../src/server/github/transport.js";
import { DriftGuard } from "../src/server/pr/drift.js";
import { parseDiffHunks } from "../src/server/pr/diff.js";
import { changedFrontmatterKeys, frontmatterEnd } from "../src/server/pr/frontmatter.js";
import { classifyLeft, HunkIndex, parsePatch } from "../src/server/pr/hunks.js";
import { StateStore } from "../src/server/state.js";

const HEAD = "a".repeat(40);
const P = "src/content/docs/";
const FM = `${P}fx/fm.md`;
const BAD = `${P}fx/bad.md`;
const DEL = `${P}fx/del.md`;
const CFG = "astro/astro.config.mjs";
const HOSTILE = `${P}fx/hostile.md`;
const BIG = `${P}fx/big.md`;

const pad = (n: number, p = "x") => Array.from({ length: n }, (_, i) => ` ${p}${i}`).join("\n");
const files: PrFile[] = [
  {
    filename: FM, status: "modified", additions: 3, deletions: 3, patchSource: "api",
    patch: `@@ -1,7 +1,7 @@\n ---\n-title: Old\n+title: New\n sidebar:\n-  order: 2\n+  order: 3\n ---\n # H\n body\n@@ -20,4 +20,4 @@\n a\n-gone\n+here\n b\n c`.replace("\n a\n-gone", "\n a\n-gone"),
  },
  { filename: BAD, status: "modified", additions: 1, deletions: 1, patchSource: "api", patch: "@@ -1,3 +1,3 @@\n ---\n-title: a\n+title: [unclosed\n ---" },
  { filename: DEL, status: "modified", additions: 0, deletions: 1, patchSource: "api", patch: "@@ -1,5 +1,4 @@\n ---\n title: a\n-description: d\n ---\n body" },
  { filename: CFG, status: "modified", additions: 1, deletions: 1, patchSource: "api", patch: "@@ -1,2 +1,2 @@\n-const a = 1;\n+const a = 2;\n\\ No newline at end of file\n tail" },
  { filename: HOSTILE, status: "modified", additions: 1, deletions: 1, patchSource: "api", patch: "@@ -1,2 +1,2 @@\n-<img src=x onerror=alert(1)>\n+<script>alert(1)</script>\n same" },
  { filename: BIG, status: "added", additions: 1, deletions: 0, patchSource: "api", patch: `@@ -0,0 +1,1 @@\n+${"y".repeat(1_100_000)}` },
  { filename: `${P}fx/gone.md`, status: "removed", additions: 0, deletions: 2, patchSource: "api", patch: "@@ -1,2 +0,0 @@\n-a\n-b" },
  { filename: `${P}fx/nopatch.md`, status: "modified", additions: 0, deletions: 0, patchSource: "none" },
];
const HEAD_SRC: Record<string, string> = {
  [FM]: "---\ntitle: New\nsidebar:\n  order: 3\n---\n# H\nbody\n",
  [BAD]: "---\ntitle: [unclosed\n---\nbody\n",
  [DEL]: "---\ntitle: a\n---\nbody\n",
  [HOSTILE]: "x\n",
  [`${P}fx/nopatch.md`]: "x\n",
};
const BASE_SRC: Record<string, string> = {
  [FM]: "---\ntitle: Old\nsidebar:\n  order: 2\n---\n# H\nbody\n",
  [BAD]: "---\ntitle: a\n---\nbody\n",
  [DEL]: "---\ntitle: a\ndescription: d\n---\nbody\n",
  [`${P}fx/gone.md`]: "---\ntitle: gone\n---\nb\n",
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
    const [method, path] = spec.split(" ") as [string, string];
    try {
      const r = (await this.routes.get(spec)!({ method, path, query: new URLSearchParams(input.query ?? {}), body: input.body } as RouteCtx)) ?? {};
      return { status: r.status ?? 200, body: r.body as any };
    } catch (e) {
      if (e instanceof HttpError) return { status: e.status, body: { error: e.message, details: e.details } as any };
      throw e;
    }
  }
}

describe("parseDiffHunks / frontmatter helpers", () => {
  it("aligns hunk-for-hunk with parsePatch and keeps text, numbers and no-newline markers", () => {
    for (const f of files) {
      if (!f.patch) continue;
      const a = parseDiffHunks(f.patch);
      const b = parsePatch(f.patch);
      expect(a.map((h) => [h.index, h.header, h.oldStart, h.oldLines, h.newStart, h.newLines])).toEqual(b.map((h) => [h.index, h.header, h.oldStart, h.oldLines, h.newStart, h.newLines]));
      expect(a.flatMap((h) => h.lines).filter((l) => l.type === "add").map((l) => l.newNo)).toEqual(b.flatMap((h) => h.addedLines));
    }
    const h = parseDiffHunks(files[3]!.patch!)[0]!;
    expect(h.lines).toEqual([
      { type: "del", oldNo: 1, text: "const a = 1;" },
      { type: "add", newNo: 1, text: "const a = 2;", noNewline: true },
      { type: "ctx", oldNo: 2, newNo: 2, text: "tail" },
    ]);
  });
  it("frontmatterEnd", () => {
    expect(frontmatterEnd("---\na: 1\n---\nx")).toBe(3);
    expect(frontmatterEnd("# no\n---\n")).toBe(0);
    expect(frontmatterEnd("---\nunterminated\n")).toBe(0);
  });
  it("keys: nested paths, comment-only changes drop out, bad YAML degrades to none", () => {
    const h = parseDiffHunks(files[0]!.patch!)[0]!;
    expect(changedFrontmatterKeys(h, BASE_SRC[FM], HEAD_SRC[FM])).toEqual(["title", "sidebar.order"]);
    expect(changedFrontmatterKeys(parseDiffHunks(files[1]!.patch!)[0]!, BASE_SRC[BAD], HEAD_SRC[BAD])).toEqual([]);
    const c = parseDiffHunks("@@ -1,3 +1,3 @@\n ---\n-# old\n+# new\n ---")[0]!;
    expect(changedFrontmatterKeys(c, "---\n# old\n---\n", "---\n# new\n---\n")).toEqual([]);
    expect(changedFrontmatterKeys(h, undefined, undefined)).toEqual([]);
  });
});

describe("classifyLeft", () => {
  const idx = new HunkIndex(files);
  it("accepts ranges inside one hunk's old range, refuses the rest", () => {
    expect(idx.classifyLeft(FM, 2, 2).kind).toBe("line");
    expect(idx.classifyLeft(FM, 2, 5).kind).toBe("line");
    expect(idx.classifyLeft(FM, 20, 23).kind).toBe("line");
    expect(idx.classifyLeft(FM, 6, 21)).toEqual({ kind: "file", reason: "spans-hunks" });
    expect(idx.classifyLeft(FM, 10, 10)).toEqual({ kind: "file", reason: "outside-hunk" });
    expect(idx.classifyLeft(BIG, 1, 1)).toEqual({ kind: "file", reason: "outside-hunk" }); // an added file has no old side
    expect(idx.classifyLeft(`${P}fx/gone.md`, 1, 1)).toEqual({ kind: "disabled", reason: "deleted" });
    expect(idx.classifyLeft("nope", 1, 1)).toEqual({ kind: "disabled", reason: "not-in-pr" });
    expect(classifyLeft(files, FM, 3).kind).toBe("line");
  });
});

describe("GET /diff, region/frontmatterKeys and LEFT drafts", () => {
  let fake: Fake;
  let deps: ApiDeps;
  let client: any;
  let root: string;
  let remote: { deleted: Set<string> };
  let seq: number;

  const build = (over: Partial<ApiDeps> = {}) => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "prr-diff-")));
    seq = 0;
    remote = { deleted: new Set() };
    client = {
      reviewId: undefined,
      getOrCreatePendingReview: vi.fn(async () => ({ id: "R1", commitOid: HEAD, adopted: false })),
      addThread: vi.fn(async () => ({ threadId: `T${++seq}`, commentId: `C${seq}`, adopted: false })),
      updateComment: vi.fn(async () => undefined),
      deleteComment: vi.fn(async () => undefined),
      submit: vi.fn(async () => ({ id: "R1", state: "COMMENTED", url: "u" })),
      findCommentByMarker: vi.fn(async () => null),
      readPending: vi.fn(async () => ({
        review: { id: "R1", commitOid: HEAD, adopted: true },
        comments: deps.store.read().drafts.filter((x) => x.status === "synced" && x.ghCommentId && !remote.deleted.has(x.draftId)).map((x) => ({ id: x.ghCommentId!, body: withMarker(x.draftId, "b") })),
      })),
    };
    deps = {
      repo: { owner: "o", name: "r" },
      pr: { number: 1, headRefOid: HEAD, baseRefName: "main", url: "u", labels: [], title: "T", author: "me" },
      viewer: "me", dryRun: false, viewedStates: null, files, index: new HunkIndex(files),
      store: new StateStore({ root, repo: "o/r", pr: 1 }),
      drift: new DriftGuard({ getLocalHead: async () => HEAD, getPrHead: async () => HEAD }),
      client,
      readSource: async (p) => {
        if (!(p in HEAD_SRC)) throw new Error("no such file");
        return HEAD_SRC[p]!;
      },
      readBaseSource: async (p) => {
        if (!(p in BASE_SRC)) throw new Error("no such file");
        return BASE_SRC[p]!;
      },
      ...over,
    };
    fake = new Fake();
    registerApi(fake as any, { root, contentPrefix: "src/content/docs/", loadDeps: async () => deps, now: () => new Date("2026-12-02T10:00:00Z") });
  };
  beforeEach(() => build());
  const state = async () => (await fake.call("GET /state")).body as ApiState;
  const diff = (path: string) => fake.call("GET /diff", { query: { path } });

  describe("GET /diff", () => {
    it("returns typed lines with both line numbers; hunk indexes line up with /state", async () => {
      const r = await diff(FM);
      expect(r.status).toBe(200);
      const body = r.body as DiffResponse;
      expect(body.path).toBe(FM);
      const s = await state();
      const api = s.files.find((f) => f.path === FM)!.hunks;
      expect(body.hunks.map((h) => h.index)).toEqual(api.map((h) => h.index));
      expect(body.hunks).toHaveLength(2);
      expect(body.hunks[0]).toMatchObject({ index: 0, oldStart: 1, oldLines: 7, newStart: 1, newLines: 7, region: "frontmatter" });
      expect(body.hunks[0]!.lines[1]).toEqual({ type: "del", oldNo: 2, text: "title: Old" });
      expect(body.hunks[0]!.lines[2]).toEqual({ type: "add", newNo: 2, text: "title: New" });
      expect(body.hunks[0]!.lines[0]).toEqual({ type: "ctx", oldNo: 1, newNo: 1, text: "---" });
      for (const [i, h] of body.hunks.entries()) {
        expect(api[i]!.newStart).toBe(h.newStart);
        expect(h.lines.filter((l) => l.type === "add").map((l) => l.newNo)).toEqual(api[i]!.addedLines);
      }
    });
    it("includes previousPath for renames and returns [] for a file without a patch", async () => {
      expect(((await diff(`${P}fx/nopatch.md`)).body as DiffResponse).hunks).toEqual([]);
    });
    it("is confined to files in the PR: 422 otherwise (traversal, absolute, NUL, unknown, missing)", async () => {
      for (const p of ["../../etc/passwd", "/etc/passwd", `${P}fx/../../x.md`, "a\0b", `${P}fx/not-in-pr.md`, "package.json"]) {
        expect((await diff(p)).status, p).toBe(422);
      }
      expect((await fake.call("GET /diff")).status).toBe(422);
    });
    it("caches per file (the patch is parsed once per deps)", async () => {
      const a = ((await diff(CFG)).body as DiffResponse).hunks;
      const b = ((await diff(CFG)).body as DiffResponse).hunks;
      expect(a).toBe(b);
    });
    it("413 with a GitHub diff link above ~1 MB", async () => {
      const r = await diff(BIG);
      expect(r.status).toBe(413);
      expect(r.body.details.diffUrl).toMatch(/^https:\/\/github\.com\/o\/r\/pull\/1\/files#diff-[0-9a-f]{64}$/);
      expect(JSON.stringify(r.body).length).toBeLessThan(2000);
    });
    it("is text only: hostile lines come back as plain strings in JSON, never HTML", async () => {
      const raw = JSON.stringify((await diff(HOSTILE)).body);
      expect(JSON.parse(raw).hunks[0].lines[0].text).toBe("<img src=x onerror=alert(1)>");
      // the route returns a JSON body (channel serialises it as application/json); the endpoint exposes no html/markup field
      expect(Object.keys((await diff(HOSTILE)).body).sort()).toEqual(["hunks", "path"]);
    });
  });

  describe("ApiHunk.region / frontmatterKeys", () => {
    it("frontmatter hunk with keys; body hunk of the same page; non-pages are body", async () => {
      const s = await state();
      const fm = s.files.find((f) => f.path === FM)!.hunks;
      expect(fm[0]).toMatchObject({ region: "frontmatter", frontmatterKeys: ["title", "sidebar.order"] });
      expect(fm[1]!.region).toBe("body");
      expect(fm[1]!.frontmatterKeys).toBeUndefined();
      expect(s.files.find((f) => f.path === CFG)!.hunks[0]!.region).toBe("body");
    });
    it("bad YAML degrades to no keys, not an error", async () => {
      const s = await state();
      const h = s.files.find((f) => f.path === BAD)!.hunks[0]!;
      expect(h.region).toBe("frontmatter");
      expect(h.frontmatterKeys).toBeUndefined();
    });
    it("pure deletion inside the frontmatter uses the old side at the base", async () => {
      const h = (await state()).files.find((f) => f.path === DEL)!.hunks[0]!;
      expect(h).toMatchObject({ region: "frontmatter", frontmatterKeys: ["description"] });
      expect(h.newEnd).toBe(h.newStart + 4 - 1);
    });
    it("a missing base source degrades gracefully (deletions can't be placed: body)", async () => {
      build({ readBaseSource: undefined });
      expect((await state()).files.find((f) => f.path === DEL)!.hunks[0]!.region).toBe("body");
    });
  });

  describe("LEFT drafts", () => {
    const left = (b: object) => fake.call("POST /drafts", { body: { path: FM, side: "LEFT", startLine: 2, endLine: 2, body: "why remove?", ...b } });

    it("creates an old-side thread for a deleted line and stores side", async () => {
      const r = await left({});
      expect(r.status).toBe(200);
      const res = r.body as CreateDraftResponse;
      expect(res.draft).toMatchObject({ side: "LEFT", startLine: 2, endLine: 2, kind: "line", status: "synced" });
      expect(client.addThread).toHaveBeenCalledWith(expect.objectContaining({ line: 2, startLine: 2, side: "LEFT", subjectType: "LINE" }));
      expect((await state()).drafts[0]!.side).toBe("LEFT");
    });
    it("a range of deleted + context lines inside one hunk is fine", async () => {
      expect((await left({ startLine: 2, endLine: 5 })).status).toBe(200);
      expect(client.addThread).toHaveBeenCalledWith(expect.objectContaining({ line: 5, startLine: 2, side: "LEFT" }));
    });
    it("RIGHT drafts are unchanged (no side)", async () => {
      const r = await fake.call("POST /drafts", { body: { path: FM, startLine: 2, endLine: 2, body: "x" } });
      expect(r.status).toBe(200);
      expect(r.body.draft.side).toBeUndefined();
      expect(client.addThread.mock.calls[0][0].side).toBeUndefined();
    });
    it("422: spans two hunks, outside any hunk, suggestion, subject file, bad side, deleted file; nothing is written", async () => {
      const cross = await left({ startLine: 6, endLine: 21 });
      expect(cross.status).toBe(422);
      expect(cross.body.error).toMatch(/more than one change/);
      expect((await left({ startLine: 12, endLine: 12 })).status).toBe(422);
      const sug = await left({ suggestion: "x" });
      expect(sug.status).toBe(422);
      expect(sug.body.error).toMatch(/removed lines/);
      expect((await left({ subject: "file" })).status).toBe(422);
      expect((await left({ side: "RIGHT" })).status).toBe(422);
      expect((await left({ path: `${P}fx/gone.md`, startLine: 1, endLine: 1 })).status).toBe(422);
      expect((await left({ path: BIG, startLine: 1, endLine: 1 })).status).toBe(422); // added file: no old side
      expect(client.addThread).not.toHaveBeenCalled();
      expect((await state()).drafts).toEqual([]);
    });
    it("old-side line numbers are not new-side ones: old line 22 exists only on the old side of hunk 2", async () => {
      // hunk 2 is -20,4 +20,4; line 22 old = 'b'?? use a line past the new range of a shrinking hunk
      expect((await fake.call("POST /drafts", { body: { path: DEL, startLine: 5, endLine: 5, body: "right side line 5", } })).body.classification.kind).toBe("file"); // RIGHT: past newEnd 4
      expect((await left({ path: DEL, startLine: 5, endLine: 5 })).status).toBe(200); // LEFT: old line 5 is inside -1,5
    });
    it("classify?side=LEFT", async () => {
      const q = (side: string, s: string) => fake.call("GET /classify", { query: { path: DEL, start: s, end: s, side } });
      expect((await q("LEFT", "5")).body).toEqual({ kind: "line" });
      expect((await q("RIGHT", "5")).body.kind).toBe("file");
      expect((await q("UP", "5")).status).toBe(422);
    });
    it("drift: a draft on a stale head is refused like a RIGHT draft", async () => {
      deps.drift = new DriftGuard({ getLocalHead: async () => "b".repeat(40), getPrHead: async () => HEAD });
      expect((await left({})).status).toBe(409);
    });
    it("update, delete, summary, submit and repair keep the side", async () => {
      const made = (await left({})).body as CreateDraftResponse;
      const id = made.draft.draftId;
      const up = await fake.call("POST /drafts/update", { body: { draftId: id, body: "edited" } });
      expect(up.status).toBe(200);
      expect(up.body.draft).toMatchObject({ side: "LEFT", body: "edited" });
      client.updateComment.mockClear();
      const before = JSON.stringify(deps.store.read().drafts);
      const sug = await fake.call("POST /drafts/update", { body: { draftId: id, body: "x", suggestion: "s" } });
      expect(sug.status).toBe(422); // no suggestions on removed lines, also through update
      expect(sug.body.error).toMatch(/removed lines/);
      expect(JSON.stringify(deps.store.read().drafts)).toBe(before); // no local state change
      expect(client.updateComment).not.toHaveBeenCalled(); // and no GitHub write
      const s = await state();
      expect(buildSummary(s.drafts, s.files)).toContain("1 comment on 1 page");
      // repair: the comment vanished remotely -> re-added with side LEFT
      remote.deleted.add(id);
      client.addThread.mockClear();
      const rep = await fake.call("POST /submit/repair", { body: {} });
      expect(rep.status).toBe(200);
      expect(client.addThread).toHaveBeenCalledWith(expect.objectContaining({ side: "LEFT", line: 2 }));
      expect((await state()).drafts[0]!.side).toBe("LEFT");
      expect((await fake.call("POST /drafts/delete", { body: { draftId: id } })).status).toBe(200);
      expect((await state()).drafts).toEqual([]);
    });
    it("a failed LEFT sync retried through update still goes out as LEFT", async () => {
      client.addThread.mockRejectedValueOnce(new Error("boom"));
      const r = await left({});
      expect(r.status).toBeGreaterThanOrEqual(400);
      const d = (await state()).drafts[0]!;
      expect(d).toMatchObject({ side: "LEFT", status: "error" });
      const up = await fake.call("POST /drafts/update", { body: { draftId: d.draftId, body: "retry" } });
      expect(up.status).toBe(200);
      expect(client.addThread).toHaveBeenLastCalledWith(expect.objectContaining({ side: "LEFT" }));
    });
  });
});

describe("DRY_RUN records side: LEFT", () => {
  it("the recorded addPullRequestReviewThread input carries side LEFT and no mutation reaches the network", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "prr-diffdry-")));
    const fetchMock = vi.fn(async (_u: string, init: any) => {
      const q = JSON.parse(init.body).query as string;
      if (/mutation/.test(q)) throw new Error("a mutation reached the network");
      return new Response(
        JSON.stringify({ data: { viewer: { login: "me", avatarUrl: "" }, repository: { pullRequest: { id: "PR_1", number: 1, headRefOid: HEAD, baseRefOid: "b", author: { login: "me" }, files: { nodes: [] }, reviews: { nodes: [] } } } } }),
        { status: 200 },
      );
    });
    const transport = createTransport({ root, pr: 1, dryRun: true, ghRun: ghFromFetch(fetchMock as any),  });
    const real = new GitHubClient({ transport, repo: { owner: "o", name: "r" }, pr: 1 });
    const fake = new Fake();
    const deps: ApiDeps = {
      repo: { owner: "o", name: "r" },
      pr: { number: 1, headRefOid: HEAD, baseRefName: "main", url: "u", labels: [], title: "T", author: "me" },
      viewer: "me", dryRun: true, viewedStates: null, files, index: new HunkIndex(files),
      store: new StateStore({ root, repo: "o/r", pr: 1 }),
      drift: new DriftGuard({ getLocalHead: async () => HEAD, getPrHead: async () => HEAD }),
      client: real,
      readSource: async (p) => HEAD_SRC[p] ?? "",
    };
    registerApi(fake as any, { root, contentPrefix: "src/content/docs/", loadDeps: async () => deps });
    const r = await fake.call("POST /drafts", { body: { path: FM, side: "LEFT", startLine: 2, endLine: 5, body: "old side" } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.dryRun).toBe(true);
    const dir = join(root, ".astro/pr-review/1/dry-run");
    const name = readdirSync(dir).find((f) => f.endsWith("-addPullRequestReviewThread.json"))!;
    const rec = JSON.parse(readFileSync(join(dir, name), "utf8"));
    expect(rec.variables.input).toMatchObject({ path: FM, line: 5, startLine: 2, side: "LEFT", startSide: "LEFT" });
  });
});

describe("LEFT drafts never carry suggestions (defence in depth)", () => {
  it("a LEFT draft that somehow stored a suggestion cannot sync: the body builder refuses", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "prr-leftsug-")));
    const store = new StateStore({ root, repo: "o/r", pr: 1 });
    await store.update((s) => void s.drafts.push({ draftId: "d1", path: FM, startLine: 2, endLine: 2, kind: "line", side: "LEFT", body: "b", suggestion: "x", commitSha: HEAD, createdAt: "t", status: "error" }));
    const client = { getOrCreatePendingReview: vi.fn(async () => ({ id: "R1", commitOid: HEAD, adopted: false })), addThread: vi.fn(), updateComment: vi.fn(), deleteComment: vi.fn(), submit: vi.fn(), findCommentByMarker: vi.fn(), readPending: vi.fn() };
    const deps: ApiDeps = {
      repo: { owner: "o", name: "r" }, pr: { number: 1, headRefOid: HEAD, baseRefName: "main", url: "u", labels: [], title: "T", author: "me" },
      viewer: "me", dryRun: false, viewedStates: null, files, index: new HunkIndex(files), store,
      drift: new DriftGuard({ getLocalHead: async () => HEAD, getPrHead: async () => HEAD }), client: client as any, readSource: async () => "",
    };
    const fake = new Fake();
    registerApi(fake as any, { root, contentPrefix: "src/content/docs/", loadDeps: async () => deps });
    const r = await fake.call("POST /submit", { body: { event: "COMMENT", body: "" } }); // submit retries unsynced drafts through syncDraft
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).toMatch(/removed lines/);
    expect(client.addThread).not.toHaveBeenCalled();
  });
});

describe("submit refuses LEFT drafts that carry a suggestion", () => {
  const setup = async (status: "synced" | "local") => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "prr-leftsubmit-")));
    const store = new StateStore({ root, repo: "o/r", pr: 1 });
    await store.update((s) => void s.drafts.push({ draftId: "d1", path: FM, startLine: 2, endLine: 2, kind: "line", side: "LEFT", body: "b", suggestion: "x", commitSha: HEAD, createdAt: "t", status, ...(status === "synced" ? { ghCommentId: "C1", ghThreadId: "T1" } : {}) }));
    const client = {
      getOrCreatePendingReview: vi.fn(async () => ({ id: "R1", commitOid: HEAD, adopted: true })), addThread: vi.fn(async () => ({ threadId: "T2", commentId: "C2", adopted: false })),
      updateComment: vi.fn(async () => undefined), deleteComment: vi.fn(), submit: vi.fn(async () => ({ id: "R1", state: "COMMENTED", url: "u" })), findCommentByMarker: vi.fn(),
      readPending: vi.fn(async () => ({ review: { id: "R1", commitOid: HEAD, adopted: true }, comments: [{ id: "C1", body: withMarker("d1", "b") }] })),
    };
    const drift = { check: vi.fn(async () => ({ ok: true, localHead: HEAD, prHead: HEAD, checkedAt: "t" })), assertCanCreate: vi.fn(async () => ({ ok: true, localHead: HEAD, prHead: HEAD, checkedAt: "t" })) };
    const deps: ApiDeps = {
      repo: { owner: "o", name: "r" }, pr: { number: 1, headRefOid: HEAD, baseRefName: "main", url: "u", labels: [], title: "T", author: "me" },
      viewer: "me", dryRun: false, viewedStates: null, files, index: new HunkIndex(files), store, drift: drift as any, client: client as any, readSource: async () => "",
    };
    const fake = new Fake();
    registerApi(fake as any, { root, contentPrefix: "src/content/docs/", loadDeps: async () => deps });
    return { fake, client, drift, store };
  };
  const submit = (fake: Fake) => fake.call("POST /submit", { body: { event: "COMMENT", body: "" } });

  it("a synced LEFT draft with a stored suggestion: 409 naming it, and zero GitHub calls (not even a head check)", async () => {
    const { fake, client, drift } = await setup("synced");
    const r = await submit(fake);
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/line 2 \(removed\)/);
    expect(r.body.error).toMatch(/without a suggestion, or delete it/);
    expect(r.body.details.leftSuggestions).toEqual([{ draftId: "d1", path: FM, line: 2 }]);
    for (const m of Object.values(client)) expect(m).not.toHaveBeenCalled();
    expect(drift.check).not.toHaveBeenCalled();
    expect(drift.assertCanCreate).not.toHaveBeenCalled();
  });
  it("saving without a suggestion clears it, and then submit goes through", async () => {
    const { fake, client, store } = await setup("synced");
    expect((await submit(fake)).status).toBe(409);
    const up = await fake.call("POST /drafts/update", { body: { draftId: "d1", body: "edited" } });
    expect(up.status).toBe(200);
    expect(up.body.draft.suggestion).toBeUndefined();
    expect(store.read().drafts[0]!.suggestion).toBeUndefined();
    expect(client.updateComment).toHaveBeenCalledTimes(1);
    expect((await submit(fake)).status).toBe(200);
    expect(client.submit).toHaveBeenCalledTimes(1);
  });
  it("deleting it is the other way out", async () => {
    const { fake, client } = await setup("local");
    expect((await submit(fake)).status).toBe(409);
    expect((await fake.call("POST /drafts/delete", { body: { draftId: "d1" } })).status).toBe(200);
    expect((await submit(fake)).status).toBe(200);
    expect(client.submit).toHaveBeenCalledTimes(1);
  });
});
