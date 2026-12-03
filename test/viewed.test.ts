import { mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withBatch } from "./helpers/viewed-fake.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiState, ViewedResponse } from "../src/shared/api.js";
import type { PrFile } from "../src/shared/types.js";
import { registerApi, type ApiDeps } from "../src/server/api.js";
import type { RouteCtx, RouteHandler } from "../src/server/channel.js";
import { HttpError } from "../src/server/errors.js";
import { GitHubClient } from "../src/server/github/client.js";
import { ghFromFetch } from "./helpers/gh-fake.js";
import { createTransport } from "../src/server/github/transport.js";
import { DriftGuard } from "../src/server/pr/drift.js";
import { HunkIndex, fileHunks, hunkFingerprints, parsePatch } from "../src/server/pr/hunks.js";
import { StateStore } from "../src/server/state.js";

const P = "src/content/docs/";
const HEAD = "a".repeat(40);

describe("hunk fingerprints", () => {
  const patch = (start: number, ctx = "ctx", removed = "old", added = "new") => `@@ -${start},3 +${start},3 @@\n ${ctx}\n-${removed}\n+${added}\n tail`;
  const fp = (path: string, p: string) => hunkFingerprints(path, parsePatch(p));

  it("is 20 hex chars and stable when the hunk shifts or its context changes", () => {
    const a = fp("a.md", patch(10));
    expect(a[0]).toMatch(/^[0-9a-f]{20}$/);
    expect(fp("a.md", patch(250))).toEqual(a); // shifted
    expect(fp("a.md", patch(10, "different context"))).toEqual(a); // context lines are not part of identity
  });
  it("changes when the removed or added text changes, or the path does", () => {
    const a = fp("a.md", patch(10))[0];
    expect(fp("a.md", patch(10, "ctx", "old2"))[0]).not.toBe(a);
    expect(fp("a.md", patch(10, "ctx", "old", "new2"))[0]).not.toBe(a);
    expect(fp("b.md", patch(10))[0]).not.toBe(a);
  });
  it("identical hunks in one file are distinct (duplicate index); the first keeps the plain fingerprint", () => {
    const two = `${patch(1)}\n${patch(40)}\n${patch(80)}`;
    const f = fp("a.md", two);
    expect(new Set(f).size).toBe(3);
    expect(f[0]).toBe(fp("a.md", patch(1))[0]);
    // stable per position across a re-parse
    expect(fp("a.md", two)).toEqual(f);
  });
  it("fileHunks attaches fingerprints and added text", () => {
    const h = fileHunks({ filename: "a.md", status: "modified", patch: patch(3) }).hunks[0]!;
    expect(h.fingerprint).toMatch(/^[0-9a-f]{20}$/);
    expect(h.addedText).toEqual(["new"]);
  });
});

describe("state migration", () => {
  it("an older state file without viewedChanges loads (additive, no data loss) and persists across a reload", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "prr-v-")));
    const dir = join(root, ".astro/pr-review/5");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "state.json"), JSON.stringify({ version: 1, repo: "o/r", pr: 5, reviewId: "R9", drafts: [], viewed: { "a.md": true }, rounds: [], updatedAt: "t" }));
    const a = new StateStore({ root, repo: "o/r", pr: 5 });
    expect(a.read()).toMatchObject({ reviewId: "R9", viewed: { "a.md": true }, viewedChanges: {} });
    await a.update((s) => void (s.viewedChanges["abc"] = { path: "a.md", at: "t" }));
    expect(new StateStore({ root, repo: "o/r", pr: 5 }).read().viewedChanges).toEqual({ abc: { path: "a.md", at: "t" } });
    expect(readdirSync(dir).some((f) => f.includes("corrupt"))).toBe(false);
  });
});

class Fake {
  routes = new Map<string, RouteHandler>();
  route(m: string, p: string, h: RouteHandler) {
    this.routes.set(`${m} ${p}`, h);
  }
  status() {
    return { enabled: true };
  }
  async call(spec: string, body?: unknown) {
    const [method, path] = spec.split(" ") as [string, string];
    try {
      const r = (await this.routes.get(spec)!({ method, path, query: new URLSearchParams(), body } as RouteCtx)) ?? {};
      return { status: r.status ?? 200, body: r.body as any };
    } catch (e) {
      if (e instanceof HttpError) return { status: e.status, body: { error: e.message, details: e.details } as any };
      throw e;
    }
  }
}

const hunk = (start: number, tag: string) => `@@ -${start},2 +${start},2 @@\n ctx\n-old ${tag}\n+new ${tag}`;
const files: PrFile[] = [
  { filename: `${P}fx/a.md`, status: "modified", additions: 3, deletions: 3, patchSource: "api", patch: [hunk(3, "A1"), hunk(30, "A2"), hunk(60, "A3")].join("\n") },
  { filename: `${P}fx/b.md`, status: "modified", additions: 1, deletions: 1, patchSource: "api", patch: hunk(5, "B1") },
  { filename: "astro/public/pic.png", status: "added", additions: 0, deletions: 0, patchSource: "none" },
  { filename: `${P}fx/renamed.md`, status: "renamed", previous_filename: `${P}fx/old.md`, additions: 0, deletions: 0, patchSource: "none" },
];

describe("viewed buckets API", () => {
  let fake: Fake;
  let deps: ApiDeps;
  let client: any;
  let root: string;
  const fps = (path: string) => deps.index.get(path)!.hunks.map((h) => h.fingerprint!);
  const A = `${P}fx/a.md`;
  const B = `${P}fx/b.md`;
  const state = async () => (await fake.call("GET /state")).body as ApiState;
  const post = (b: object) => fake.call("POST /viewed", b);
  const ghCalls = () => client.setFileViewed.mock.calls.map((c: any[]) => `${c[1] ? "mark" : "unmark"} ${c[0].split("/").pop()}`);

  const build = (gh: Record<string, "VIEWED" | "UNVIEWED" | "DISMISSED"> = {}) => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "prr-viewed-")));
    client = withBatch({
      setFileViewed: vi.fn(async () => undefined),
      listViewedStates: vi.fn(async () => new Map()),
      getOrCreatePendingReview: vi.fn(), addThread: vi.fn(), updateComment: vi.fn(), deleteComment: vi.fn(), submit: vi.fn(), findCommentByMarker: vi.fn(), readPending: vi.fn(),
    });
    deps = {
      repo: { owner: "o", name: "r" },
      pr: { number: 1, headRefOid: HEAD, baseRefName: "main", url: "u", labels: [], title: "T", author: "me" },
      viewer: "me",
      dryRun: false,
      files,
      index: new HunkIndex(files),
      store: new StateStore({ root, repo: "o/r", pr: 1 }),
      drift: new DriftGuard({ getLocalHead: async () => HEAD, getPrHead: async () => HEAD }),
      client,
      viewedStates: new Map(Object.entries(gh)) as any,
      readSource: async () => "# T\n",
    };
    fake = new Fake();
    registerApi(fake as any, { root, contentPrefix: "src/content/docs/", loadDeps: async () => deps, now: () => new Date("2026-12-02T10:00:00Z") });
  };
  beforeEach(() => build());

  it("GET /state exposes fingerprints, per-change and per-file viewed, githubViewed and progress", async () => {
    const s = await state();
    const a = s.files[0]!;
    expect(a.hunks.map((h) => h.fingerprint)).toEqual(fps(A));
    expect(a.hunks.every((h) => /^[0-9a-f]{20}$/.test(h.fingerprint) && h.viewed === false)).toBe(true);
    expect(a).toMatchObject({ viewed: false, githubViewed: null });
    expect(s.progress).toEqual({ viewed: 0, total: 3 + 1 + 1 + 1 }); // 3 + 1 hunks, png and rename count as one unit each
  });

  it("seeding: GitHub VIEWED with nothing recorded locally means every change is viewed; DISMISSED seeds nothing", async () => {
    build({ [A]: "VIEWED", [B]: "DISMISSED" });
    const s = await state();
    expect(s.files[0]).toMatchObject({ viewed: true, githubViewed: "VIEWED" });
    expect(s.files[0]!.hunks.every((h) => h.viewed)).toBe(true);
    expect(s.files[1]).toMatchObject({ viewed: false, githubViewed: "DISMISSED" });
    expect(s.progress.viewed).toBe(3);
    // DISMISSED: only locally recorded fingerprints count
    await post({ fingerprints: fps(B), viewed: true });
    expect((await state()).files[1]).toMatchObject({ viewed: true });
  });

  it("a locally recorded change survives a new commit when its text is unchanged; a changed hunk returns to To review", async () => {
    await post({ fingerprints: [fps(A)[0]!, fps(A)[1]!], viewed: true });
    // new commit: hunk 1 shifts (new line numbers), hunk 2's text changes
    const next: PrFile[] = [{ ...files[0]!, patch: [hunk(103, "A1"), hunk(130, "A2-edited"), hunk(160, "A3")].join("\n") }, ...files.slice(1)];
    deps.files = next;
    deps.index = new HunkIndex(next);
    const a = (await state()).files[0]!;
    expect(a.hunks.map((h) => h.viewed)).toEqual([true, false, false]);
  });

  it("marks the file on GitHub only when its last change is checked (transition), and not again on further calls", async () => {
    const [h1, h2, h3] = fps(A) as [string, string, string];
    let r = (await post({ fingerprints: [h1], viewed: true })).body as ViewedResponse;
    expect(ghCalls()).toEqual([]);
    expect(r.files).toEqual([{ path: A, viewed: false, githubViewed: null }]);
    await post({ fingerprints: [h2], viewed: true });
    expect(ghCalls()).toEqual([]);
    r = (await post({ fingerprints: [h3], viewed: true })).body as ViewedResponse;
    expect(ghCalls()).toEqual(["mark a.md"]);
    expect(r.files[0]).toMatchObject({ path: A, viewed: true, githubViewed: "VIEWED" });
    expect(r.progress).toEqual({ viewed: 3, total: 6 });
    await post({ fingerprints: [h3], viewed: true }); // idempotent: no redundant call
    expect(ghCalls()).toEqual(["mark a.md"]);
    r = (await post({ fingerprints: [h2], viewed: false })).body as ViewedResponse; // not all viewed + currently VIEWED -> unmark
    expect(ghCalls()).toEqual(["mark a.md", "unmark a.md"]);
    expect(r.files[0]).toMatchObject({ viewed: false, githubViewed: "UNVIEWED" });
    await post({ fingerprints: [h1], viewed: false }); // still not viewed: no redundant unmark
    expect(ghCalls()).toEqual(["mark a.md", "unmark a.md"]);
  });

  it("batch and path modes: one call marks a whole file; mixed batches sync each affected file once", async () => {
    const r = (await post({ paths: [A], fingerprints: fps(B), viewed: true })).body as ViewedResponse;
    expect(ghCalls().sort()).toEqual(["mark a.md", "mark b.md"]);
    expect(r.files.map((f) => f.path).sort()).toEqual([A, B]);
    expect(r.progress).toEqual({ viewed: 4, total: 6 });
    const un = (await post({ paths: [A], viewed: false })).body as ViewedResponse;
    expect(ghCalls().slice(2)).toEqual(["unmark a.md"]);
    expect(un.files[0]).toMatchObject({ viewed: false, githubViewed: "UNVIEWED" });
    expect((await state()).files[0]!.hunks.every((h) => !h.viewed)).toBe(true);
  });

  it("files without hunks (binary, pure rename) are one unit toggled by path", async () => {
    const png = "astro/public/pic.png";
    const r = (await post({ paths: [png, `${P}fx/renamed.md`], viewed: true })).body as ViewedResponse;
    expect(r.files.every((f) => f.viewed)).toBe(true);
    expect(ghCalls().sort()).toEqual(["mark pic.png", "mark renamed.md"]);
    const s = await state();
    expect(s.files.find((f) => f.path === png)).toMatchObject({ viewed: true, hunks: [] });
    expect(s.progress).toEqual({ viewed: 2, total: 6 });
  });

  it("unchecking one change of a GitHub-seeded file keeps the others checked and unmarks the file", async () => {
    build({ [A]: "VIEWED" });
    const r = (await post({ fingerprints: [fps(A)[1]!], viewed: false })).body as ViewedResponse;
    expect(ghCalls()).toEqual(["unmark a.md"]);
    expect(r.files[0]).toMatchObject({ viewed: false, githubViewed: "UNVIEWED" });
    expect((await state()).files[0]!.hunks.map((h) => h.viewed)).toEqual([true, false, true]);
  });

  it("a GitHub sync failure keeps local state and is reported per file", async () => {
    client.setFileViewed.mockRejectedValueOnce(Object.assign(new Error("boom"), { name: "GitHubError", info: { status: 502 } }));
    const r = (await post({ paths: [B], viewed: true })).body as ViewedResponse;
    expect(r.files[0]).toMatchObject({ path: B, viewed: true, githubViewed: null });
    expect(r.files[0]!.syncError).toMatch(/boom/);
    expect((await state()).files[1]!.viewed).toBe(true); // local mark kept
    await post({ paths: [B], viewed: true }); // retry transitions again
    expect(ghCalls()).toEqual(["mark b.md", "mark b.md"]);
  });

  it("a failed sync cannot re-seed a change the reviewer unchecked", async () => {
    build({ [A]: "VIEWED" });
    client.setFileViewed.mockRejectedValue(Object.assign(new Error("offline"), { name: "GitHubError", info: {} }));
    await post({ paths: [A], viewed: false });
    expect((await state()).files[0]!.hunks.every((h) => !h.viewed)).toBe(true); // GitHub still says VIEWED, local says not
  });

  it("422 for unknown fingerprints or paths, bad input; nothing is written", async () => {
    for (const b of [{ fingerprints: ["deadbeef"], viewed: true }, { paths: ["nope.md"], viewed: true }, { paths: [A], viewed: "yes" }, { viewed: true }, { fingerprints: [1], viewed: true }]) {
      expect((await post(b)).status, JSON.stringify(b)).toBe(422);
    }
    const mixed = await post({ fingerprints: [fps(A)[0]!, "ffffffffffffffffffff"], viewed: true });
    expect(mixed.status).toBe(422);
    expect(mixed.body.details.unknownFingerprints).toEqual(["ffffffffffffffffffff"]);
    expect(deps.store.read().viewedChanges).toEqual({});
    expect(client.setFileViewed).not.toHaveBeenCalled();
  });

  it("viewed marks persist across a reload of the state store", async () => {
    await post({ fingerprints: fps(A), viewed: true });
    deps.store = new StateStore({ root, repo: "o/r", pr: 1 });
    expect((await state()).files[0]).toMatchObject({ viewed: true });
  });

  it("works while the local checkout has drifted (no drift check: viewed state is not line-anchored)", async () => {
    deps.drift = new DriftGuard({ getLocalHead: async () => "b".repeat(40), getPrHead: async () => HEAD });
    expect((await post({ paths: [B], viewed: true })).status).toBe(200);
  });
});

describe("DRY_RUN records the viewed mutations", () => {
  it("mark/unmark go through the transport: recorded, not sent", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "prr-vdry-")));
    const fetchMock = vi.fn(async (_u: string, init: any) => {
      const q = JSON.parse(init.body).query as string;
      if (/mutation/.test(q)) throw new Error("a mutation reached the network");
      return new Response(JSON.stringify({ data: { viewer: { login: "me" }, repository: { pullRequest: { id: "PR_1", headRefOid: HEAD, baseRefOid: "b" } } } }), { status: 200 });
    });
    const transport = createTransport({ root, pr: 1, dryRun: true, ghRun: ghFromFetch(fetchMock as any),  });
    const client = new GitHubClient({ transport, repo: { owner: "o", name: "r" }, pr: 1 });
    await client.setFileViewed(`${P}fx/a.md`, true);
    await client.setFileViewed(`${P}fx/a.md`, false);
    const dir = join(root, ".astro/pr-review/1/dry-run");
    const names = readdirSync(dir).map((f) => f.replace(/^[0-9TZ-]+-/, ""));
    expect(names.sort()).toEqual(["markFileAsViewed.json", "unmarkFileAsViewed.json"]);
    const rec = JSON.parse(readFileSync(join(dir, readdirSync(dir).find((f) => f.endsWith("-markFileAsViewed.json"))!), "utf8"));
    expect(rec.variables).toEqual({ pr: "PR_1", path: `${P}fx/a.md` });
    expect(readdirSync(dir).map((f) => readFileSync(join(dir, f), "utf8")).join("")).not.toMatch(/ghp_/);
  });
});
