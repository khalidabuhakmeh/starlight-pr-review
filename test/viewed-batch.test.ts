import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ViewedResponse } from "../src/shared/api.js";
import type { PrFile } from "../src/shared/types.js";
import { registerApi, type ApiDeps } from "../src/server/api.js";
import type { RouteCtx, RouteHandler } from "../src/server/channel.js";
import { HttpError } from "../src/server/errors.js";
import { GitHubClient } from "../src/server/github/client.js";
import { aliasedFields, isGraphqlMutation, mutationName, syntheticGraphql } from "../src/server/github/dry-run.js";
import { viewedBatch } from "../src/server/github/queries.js";
import { createTransport } from "../src/server/github/transport.js";
import { DriftGuard } from "../src/server/pr/drift.js";
import { HunkIndex } from "../src/server/pr/hunks.js";
import { StateStore } from "../src/server/state.js";
import { ghFromFetch } from "./helpers/gh-fake.js";

const HEAD = "a".repeat(40);
const NEWER = "b".repeat(40);
const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200, headers: { "content-type": "application/json" } });

/** A GitHub whose every request is one `gh` process: `calls` is the process count. */
function fakeGithub(onMutation?: (vars: Record<string, any>, query: string) => unknown) {
  const calls: { url: string; query?: string; vars?: Record<string, any> }[] = [];
  const fetchMock = vi.fn(async (url: string, init: { body?: string }) => {
    const b = init.body ? JSON.parse(init.body) : {};
    calls.push({ url, query: b.query, vars: b.variables });
    if (b.query && /^\s*query/.test(b.query) && b.query.includes("viewer")) return json({ data: { viewer: { login: "me", avatarUrl: "" }, repository: { pullRequest: { id: "PR_NODE", headRefOid: HEAD, baseRefOid: "x", author: { login: "me" }, title: "T", url: "u" } } } });
    if (b.query?.includes("mutation")) {
      const custom = onMutation?.(b.variables, b.query);
      if (custom instanceof Response) return custom;
      return json(onMutation ? custom : { data: Object.fromEntries(Object.keys(b.variables).filter((k) => /^p\d+$/.test(k)).map((k) => [`m${k.slice(1)}`, { pullRequest: { id: b.variables.pr } }])) });
    }
    return json({});
  });
  return { calls, ghRun: ghFromFetch(fetchMock as any), mutations: () => calls.filter((c) => c.query?.includes("mutation")) };
}
const mkClient = (gh: ReturnType<typeof fakeGithub>, dryRun = false, root = realpathSync(mkdtempSync(join(tmpdir(), "prr-vb-")))) => {
  const transport = createTransport({ root, pr: 1, dryRun, ghRun: gh.ghRun, host: "github.com" });
  const client = new GitHubClient({ transport, repo: { owner: "o", name: "r" }, pr: 1, maxRetries: 0, sleep: async () => {} });
  return { client, root };
};

describe("viewedBatch: the GraphQL document", () => {
  it("is built from fixed names and alias indexes; paths are only ever variables", () => {
    const q = viewedBatch([{ viewed: true }, { viewed: false }]);
    expect(q).toBe("mutation($pr:ID!,$p0:String!,$p1:String!){ m0: markFileAsViewed(input:{pullRequestId:$pr,path:$p0}){ pullRequest{ id } } m1: unmarkFileAsViewed(input:{pullRequestId:$pr,path:$p1}){ pullRequest{ id } } }");
  });
  it("is classified as a write, and so dry-run intercepts it", () => {
    const q = viewedBatch([{ viewed: true }, { viewed: true }]);
    expect(isGraphqlMutation(q)).toBe(true);
    expect(mutationName(q)).toBe("markFileAsViewed-batch");
    expect(aliasedFields(q)).toEqual([{ alias: "m0", field: "markFileAsViewed" }, { alias: "m1", field: "markFileAsViewed" }]);
    expect(syntheticGraphql(q, { pr: "P", p0: "a", p1: "b" })).toEqual({ data: { m0: { pullRequest: { id: "P" } }, m1: { pullRequest: { id: "P" } } } });
  });
  it("a batch containing anything but the viewed mutations gets no special synthetic answer (still a write, recorded generically)", () => {
    const q = "mutation($pr:ID!){ m0: deletePullRequestReview(input:{pullRequestReviewId:$pr}){ pullRequestReview{ id } } }";
    expect(isGraphqlMutation(q)).toBe(true);
    expect(syntheticGraphql(q, { pr: "P" }).data).not.toHaveProperty("m0.pullRequest");
  });
});

describe("GitHubClient.setFilesViewed", () => {
  it("sends N flips as ONE gh request, in order, with paths as variables", async () => {
    const gh = fakeGithub();
    const { client } = mkClient(gh);
    await client.loadPullRequest();
    gh.calls.length = 0;
    const { failed } = await client.setFilesViewed([{ path: "a.md", viewed: true }, { path: "b.md", viewed: false }, { path: "c.md", viewed: true }]);
    expect(failed.size).toBe(0);
    expect(gh.calls).toHaveLength(1);
    expect(gh.calls[0]!.vars).toEqual({ pr: "PR_NODE", p0: "a.md", p1: "b.md", p2: "c.md" });
    expect(gh.calls[0]!.query).not.toContain("a.md");
    expect(gh.calls[0]!.query!.match(/\w*markFileAsViewed/g)).toEqual(["markFileAsViewed", "unmarkFileAsViewed", "markFileAsViewed"]);
  });
  it("last write wins per path inside one batch", async () => {
    const gh = fakeGithub();
    const { client } = mkClient(gh);
    await client.loadPullRequest();
    gh.calls.length = 0;
    await client.setFilesViewed([{ path: "a.md", viewed: true }, { path: "a.md", viewed: false }]);
    expect(gh.mutations()).toHaveLength(1);
    expect(gh.mutations()[0]!.vars).toEqual({ pr: "PR_NODE", p0: "a.md" });
    expect(gh.mutations()[0]!.query).toContain("unmarkFileAsViewed");
  });
  it("a failure on one alias fails only that path", async () => {
    const gh = fakeGithub((vars) => ({ data: { m0: { pullRequest: { id: "x" } }, m1: null, m2: { pullRequest: { id: "x" } } }, errors: [{ message: "Could not resolve path", type: "NOT_FOUND", path: ["m1"] }] }));
    const { client } = mkClient(gh);
    const { failed } = await client.setFilesViewed([{ path: "a", viewed: true }, { path: "b", viewed: true }, { path: "c", viewed: true }]);
    expect([...failed.keys()]).toEqual(["b"]);
    expect(failed.get("b")).toMatch(/Could not resolve/);
  });
  it("a null payload without errors[] fails that path; a request-level error fails the whole batch", async () => {
    const nul = mkClient(fakeGithub(() => ({ data: { m0: { pullRequest: null }, m1: { pullRequest: { id: "x" } } } })));
    expect([...(await nul.client.setFilesViewed([{ path: "a", viewed: true }, { path: "b", viewed: true }])).failed.keys()]).toEqual(["a"]);
    const all = mkClient(fakeGithub(() => ({ errors: [{ message: "Bad credentials" }] })));
    expect([...(await all.client.setFilesViewed([{ path: "a", viewed: true }, { path: "b", viewed: true }])).failed.keys()]).toEqual(["a", "b"]);
  });
  it("fails closed: a non-2xx status fails the whole chunk even when errors[] is alias-scoped", async () => {
    for (const status of [400, 403, 422, 500, 502]) {
      const body = { data: { m0: { pullRequest: { id: "x" } }, m1: { pullRequest: { id: "x" } } }, errors: [{ message: "scoped", path: ["m1"] }] };
      const { client } = mkClient(fakeGithub(() => new Response(JSON.stringify(body), { status })));
      const { failed } = await client.setFilesViewed([{ path: "a", viewed: true }, { path: "b", viewed: true }]);
      expect([...failed.keys()], `status ${status}`).toEqual(["a", "b"]);
    }
  });
  it("fails closed: an error whose path is not an alias of this chunk fails the whole chunk", async () => {
    for (const path of [["m99"], ["m2"], ["m00"], ["m01"], ["m1x"], ["M0"], ["m-1"], ["other"], [], undefined, [0]]) {
      const { client } = mkClient(fakeGithub(() => ({ data: { m0: { pullRequest: { id: "x" } }, m1: { pullRequest: { id: "x" } } }, errors: [{ message: "stray", ...(path ? { path } : {}) }] })));
      const { failed } = await client.setFilesViewed([{ path: "a", viewed: true }, { path: "b", viewed: true }]);
      expect([...failed.keys()], JSON.stringify(path)).toEqual(["a", "b"]);
    }
  });
  it("success needs a data payload for the alias: missing data, null data or an unknown-alias-only payload fail that file", async () => {
    const miss = mkClient(fakeGithub(() => ({ data: { m0: { pullRequest: { id: "x" } } } })));
    expect([...(await miss.client.setFilesViewed([{ path: "a", viewed: true }, { path: "b", viewed: true }])).failed.keys()]).toEqual(["b"]);
    const nul = mkClient(fakeGithub(() => ({ data: null })));
    expect([...(await nul.client.setFilesViewed([{ path: "a", viewed: true }, { path: "b", viewed: true }])).failed.keys()]).toEqual(["a", "b"]);
    const wrong = mkClient(fakeGithub(() => ({ data: { m7: { pullRequest: { id: "x" } } } })));
    expect([...(await wrong.client.setFilesViewed([{ path: "a", viewed: true }])).failed.keys()]).toEqual(["a"]);
  });
  it("beforeChunk runs before every chunk after the first; when it throws nothing more is sent and unsent paths fail", async () => {
    const gh = fakeGithub();
    const { client } = mkClient(gh);
    await client.loadPullRequest();
    gh.calls.length = 0;
    const seen: number[] = [];
    const boom = new Error("stale");
    const r = await client.setFilesViewed(names.map((path) => ({ path, viewed: true })), async (i) => { seen.push(i); if (i === 2) throw boom; });
    expect(seen).toEqual([1, 2]);
    expect(gh.mutations()).toHaveLength(2); // chunks 0 and 1 went out, chunk 2 did not
    expect(r.aborted).toBe(boom);
    expect([...r.failed.keys()]).toEqual(names.slice(100));
  });
  it("large batches are split at 50 paths per request", async () => {
    const gh = fakeGithub();
    const { client } = mkClient(gh);
    await client.loadPullRequest();
    gh.calls.length = 0;
    await client.setFilesViewed(Array.from({ length: 120 }, (_, i) => ({ path: `f${i}.md`, viewed: true })));
    expect(gh.mutations().map((m) => Object.keys(m.vars!).length - 1)).toEqual([50, 50, 20]);
  });
  it("dry run: zero gh processes, one recorded write, every path reports success", async () => {
    const gh = fakeGithub();
    const { client, root } = mkClient(gh, true);
    // prNodeId is needed; load it through the (read) transport first
    await client.loadPullRequest();
    gh.calls.length = 0;
    const { failed } = await client.setFilesViewed([{ path: "a.md", viewed: true }, { path: "b.md", viewed: false }]);
    expect(failed.size).toBe(0);
    expect(gh.calls).toHaveLength(0);
    const dir = join(root, ".astro", "pr-review", "1", "dry-run");
    const files = existsSync(dir) ? readdirSync(dir) : [];
    expect(files).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(dir, files[0]!), "utf8")).variables).toMatchObject({ p0: "a.md", p1: "b.md" });
  });
});

// ---- the route ----
class Fake {
  routes = new Map<string, RouteHandler>();
  route(m: string, p: string, h: RouteHandler) { this.routes.set(`${m} ${p}`, h); }
  status() { return { enabled: true }; }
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
/** Barrier: resolves once every promise-only continuation has run (all of this is promise-based, no timers or I/O), i.e. when each request is parked at its next real wait. Not a time-based wait. */
const settle = () => new Promise<void>((r) => setImmediate(r));
const N = 10;
const M = 120;
const names = Array.from({ length: M }, (_, i) => `src/content/docs/f${i}.md`);
const mkFiles = (): PrFile[] => names.slice(0, M).map((filename, i) => ({ filename, status: "modified", additions: 1, deletions: 1, patchSource: "api", patch: `@@ -1,2 +1,2 @@\n ctx\n-old ${i}\n+new ${i}` }));

function build(opts: { dryRun?: boolean; heads?: { pr: string }; gh?: ReturnType<typeof fakeGithub> } = {}) {
  const gh = opts.gh ?? fakeGithub();
  const { client, root } = mkClient(gh, !!opts.dryRun);
  const heads = opts.heads ?? { pr: HEAD };
  const files = mkFiles();
  // the head check is one `gh api` request per call, exactly like the real drift guard
  const drift = new DriftGuard({ getLocalHead: async () => HEAD, getPrHead: async () => { gh.calls.push({ url: "https://api.example/repos/o/r/pulls/1" }); return heads.pr; } });
  const deps: ApiDeps = {
    repo: { owner: "o", name: "r" }, pr: { number: 1, headRefOid: HEAD, baseRefName: "main", url: "u", labels: [], title: "T", author: "me" }, viewer: "me", dryRun: !!opts.dryRun,
    files, index: new HunkIndex(files), store: new StateStore({ root: realpathSync(mkdtempSync(join(tmpdir(), "prr-vbs-"))), repo: "o/r", pr: 1 }), drift, client: client as any, viewedStates: new Map(), readSource: async () => "# T\n",
  };
  const fake = new Fake();
  registerApi(fake as any, { root, contentPrefix: "src/content/docs/", loadDeps: async () => deps });
  return { fake, deps, gh, client, heads, post: (b: object) => fake.call("POST /viewed", b) };
}

describe("POST /viewed ordered intents (ords)", () => {
  const key = (n: string) => `p:${n}`;
  it("an unmark that arrives BEFORE its earlier mark ends with the later intent's state; the late mark is superseded and touches nothing", async () => {
    const t = build();
    await t.client.loadPullRequest();
    t.gh.calls.length = 0;
    const unmark = await t.post({ paths: [names[0]!], viewed: false, ords: { [key(names[0]!)]: 200 } });
    expect(unmark.status).toBe(200);
    const mark = await t.post({ paths: [names[0]!], viewed: true, ords: { [key(names[0]!)]: 100 } }); // made earlier, arrives later
    expect(mark.status).toBe(200);
    expect((mark.body as ViewedResponse).files[0]).toMatchObject({ path: names[0], viewed: false, superseded: true });
    expect(t.gh.mutations()).toHaveLength(0); // nothing to sync: it was never marked
    expect(t.deps.store.read().viewedChanges).toEqual({});
  });
  it("mark then unmark in order still applies both (the mark reaches GitHub, then the unmark)", async () => {
    const t = build();
    await t.client.loadPullRequest();
    t.gh.calls.length = 0;
    await t.post({ paths: [names[0]!], viewed: true, ords: { [key(names[0]!)]: 100 } });
    const r = await t.post({ paths: [names[0]!], viewed: false, ords: { [key(names[0]!)]: 200 } });
    expect((r.body as ViewedResponse).files[0]).toMatchObject({ viewed: false, githubViewed: "UNVIEWED" });
    expect(t.gh.mutations().map((m) => /unmark/.test(m.query!))).toEqual([false, true]);
  });
  it("a replay of an already applied intent is a no-op: no write, no GitHub call, and not reported as lost", async () => {
    const t = build();
    await t.client.loadPullRequest();
    const body = { paths: [names[0]!, names[1]!], viewed: true, ords: { [key(names[0]!)]: 100, [key(names[1]!)]: 101 } };
    await t.post(body);
    const stored = JSON.stringify(t.deps.store.read());
    t.gh.calls.length = 0;
    const r = (await t.post(body)).body as ViewedResponse;
    expect(r.files.every((f) => f.superseded === undefined && f.viewed)).toBe(true); // the same intent again: applied already, nothing was lost
    expect(t.gh.mutations()).toHaveLength(0);
    expect(JSON.stringify(t.deps.store.read())).toBe(stored);
  });
  it("a stored key far AHEAD of this machine's clock is stale (the clock went back): it is discarded and the later intent applies", async () => {
    const T = 1_900_000_000_000;
    const now = vi.spyOn(Date, "now");
    try {
      for (const back of [45_000, 300_000]) {
        const t = build();
        await t.client.loadPullRequest();
        now.mockReturnValue(T + back);
        expect((await t.post({ paths: [names[0]!], viewed: true, ords: { [key(names[0]!)]: T + back } })).status).toBe(200);
        now.mockReturnValue(T); // the clock moves back by `back`
        const r = (await t.post({ paths: [names[0]!], viewed: false, ords: { [key(names[0]!)]: T } })).body as ViewedResponse;
        expect(r.files[0], `back ${back}`).toMatchObject({ viewed: false });
        expect(r.files[0]!.superseded).toBeUndefined();
      }
    } finally {
      now.mockRestore();
    }
  });
  it("a small rollback (within the 5 s allowance) keeps the client's growing key accepted; a genuinely older key is reported as lost", async () => {
    const T = 1_900_000_000_000;
    const now = vi.spyOn(Date, "now");
    try {
      const t = build();
      await t.client.loadPullRequest();
      now.mockReturnValue(T + 3_000);
      await t.post({ paths: [names[0]!], viewed: true, ords: { [key(names[0]!)]: T + 3_000 } });
      now.mockReturnValue(T);
      expect(((await t.post({ paths: [names[0]!], viewed: false, ords: { [key(names[0]!)]: T + 3_001 } })).body as ViewedResponse).files[0]).toMatchObject({ viewed: false });
      const lost = (await t.post({ paths: [names[0]!], viewed: true, ords: { [key(names[0]!)]: T + 2_000 } })).body as ViewedResponse;
      expect(lost.files[0]).toMatchObject({ viewed: false, superseded: true });
    } finally {
      now.mockRestore();
    }
  });
  it("keys are per change: an older key on one change is skipped while a newer one on another applies, in the same request", async () => {
    const t = build();
    const fp = (n: number) => t.deps.index.get(names[n]!)!.hunks[0]!.fingerprint!;
    await t.client.loadPullRequest();
    await t.post({ fingerprints: [fp(0)], viewed: true, ords: { [`f:${fp(0)}`]: 500 } });
    const r = (await t.post({ fingerprints: [fp(0), fp(1)], viewed: false, ords: { [`f:${fp(0)}`]: 400, [`f:${fp(1)}`]: 400 } })).body as ViewedResponse;
    const [a, b] = r.files;
    expect(a).toMatchObject({ path: names[0], viewed: true, superseded: true }); // 400 < 500: ignored, and reported as not applied
    expect(b!.superseded).toBeUndefined(); // fp(1) was never seen
  });
  it("without ords the request is applied as before (unordered callers)", async () => {
    const t = build();
    await t.client.loadPullRequest();
    await t.post({ paths: [names[0]!], viewed: true });
    const r = (await t.post({ paths: [names[0]!], viewed: false })).body as ViewedResponse;
    expect(r.files[0]).toMatchObject({ viewed: false });
  });
  it("validates ords: object, one key per entry and no others, positive safe integers, not more than a minute ahead", async () => {
    const t = build();
    const p = names[0]!;
    const bad = (ords: unknown) => t.post({ paths: [p], viewed: true, ords });
    for (const ords of [null, [], "x", {}, { [key(p)]: "1" }, { [key(p)]: 0 }, { [key(p)]: -3 }, { [key(p)]: 1.5 }, { [key(p)]: Number.MAX_SAFE_INTEGER + 2 }, { [key(p)]: Date.now() + 10 * 86_400_000 }, { [key(p)]: Date.now() + 120_000 }, { [key(p)]: 5, [key(names[1]!)]: 6 }, { [`f:${p}`]: 5 }]) {
      expect((await bad(ords)).status, JSON.stringify(ords)).toBe(422);
    }
    expect((await bad({ [key(p)]: 5 })).status).toBe(200);
    expect((await bad({ [key(p)]: Date.now() + 30_000 })).status).toBe(200); // small skew is fine
  });
  it("a head that moved still answers 409 for an ordered request; the key is not consumed", async () => {
    const t = build({ heads: { pr: NEWER } });
    const body = { paths: [names[0]!], viewed: true, ords: { [key(names[0]!)]: 100 } };
    expect((await t.post(body)).status).toBe(409);
    t.heads.pr = HEAD;
    expect((await t.post(body)).status).toBe(200); // the same intent applies once the head matches again
  });
  it("after a restart (empty map) the first intent per unit applies", async () => {
    const t = build();
    await t.client.loadPullRequest();
    const r = (await t.post({ paths: [names[0]!], viewed: true, ords: { [key(names[0]!)]: 1 } })).body as ViewedResponse;
    expect(r.files[0]!.superseded).toBeUndefined();
  });
});

describe("POST /viewed with batching", () => {
  it("10 files in one request: one head check + ONE mutation request (was 1 + 10)", async () => {
    const t = build();
    await t.client.loadPullRequest();
    t.gh.calls.length = 0;
    const r = await t.post({ paths: names.slice(0, N), viewed: true });
    expect(r.status).toBe(200);
    expect((r.body as ViewedResponse).files.map((f) => f.githubViewed)).toEqual(Array(N).fill("VIEWED"));
    expect(t.gh.calls.map((c) => (c.query ? "graphql" : "head"))).toEqual(["head", "graphql"]);
    expect(t.gh.mutations()[0]!.vars).toMatchObject({ p0: names[0], p9: names[9] });
  });
  it("only transitions are sent: files GitHub already has are left out", async () => {
    const t = build();
    await t.client.loadPullRequest();
    t.deps.viewedStates!.set(names[0]!, "VIEWED");
    t.gh.calls.length = 0;
    await t.post({ paths: [names[0]!, names[1]!], viewed: true });
    expect(t.gh.mutations()).toHaveLength(1);
    expect(t.gh.mutations()[0]!.vars).toEqual({ pr: "PR_NODE", p0: names[1] });
  });
  it("partial failure: failed files report syncError and keep GitHub state; the others succeed; local state is kept", async () => {
    const gh = fakeGithub(() => ({ data: { m0: { pullRequest: { id: "x" } }, m1: null, m2: { pullRequest: { id: "x" } } }, errors: [{ message: "denied", path: ["m1"] }] }));
    const t = build({ gh });
    await t.client.loadPullRequest();
    const r = (await t.post({ paths: names.slice(0, 3), viewed: true })).body as ViewedResponse;
    expect(r.files.map((f) => [f.path.slice(-5), f.githubViewed, !!f.syncError])).toEqual([["f0.md", "VIEWED", false], ["f1.md", null, true], ["f2.md", "VIEWED", false]]);
    expect(r.files.every((f) => f.viewed)).toBe(true);
    expect(t.deps.viewedStates!.has(names[1]!)).toBe(false);
    // the retry sends only the file that is still not synced
    gh.calls.length = 0;
    await t.post({ paths: names.slice(0, 3), viewed: true });
    expect(gh.mutations()).toHaveLength(1);
    expect(gh.mutations()[0]!.vars).toEqual({ pr: "PR_NODE", p0: names[1] });
  });
  it("a request-level failure marks every file syncError (nothing claims to be synced)", async () => {
    const t = build({ gh: fakeGithub(() => ({ errors: [{ message: "nope" }] })) });
    await t.client.loadPullRequest();
    const r = (await t.post({ paths: names.slice(0, 2), viewed: true })).body as ViewedResponse;
    expect(r.files.every((f) => f.syncError && f.githubViewed === null)).toBe(true);
  });
  it("ordering: queued requests are applied in arrival order, one mutation request each", async () => {
    const t = build();
    await t.client.loadPullRequest();
    t.gh.calls.length = 0;
    const a = t.post({ paths: [names[0]!], viewed: true });
    const b = t.post({ paths: [names[0]!], viewed: false });
    const c = t.post({ paths: [names[0]!], viewed: true });
    await Promise.all([a, b, c]);
    expect(t.gh.mutations().map((m) => /unmark/.test(m.query!))).toEqual([false, true, false]);
    expect(t.deps.viewedStates!.get(names[0]!)).toBe("VIEWED");
  });
  it("the head is re-checked inside the mutex, right before the batch: a head that moved while queued writes nothing", async () => {
    const t = build();
    await t.client.loadPullRequest();
    let release!: () => void;
    const slow = new Promise<void>((r) => (release = r));
    // the first request holds the mutex (its mutation is slow); the second queues behind it
    const orig = t.client.setFilesViewed.bind(t.client);
    t.client.setFilesViewed = (async (...a: [any, any]) => { await slow; return orig(...a); }) as any;
    const first = t.post({ paths: [names[0]!, names[1]!], viewed: true });
    await settle(); // the first holds the mutex, parked inside its mutation
    const second = t.post({ paths: [names[2]!, names[3]!], viewed: true });
    await settle(); // the second has passed validation and is queued on the mutex
    t.heads.pr = NEWER; // the PR moves while the second waits
    t.gh.calls.length = 0;
    release();
    expect((await first).status).toBe(200);
    const r2 = await second;
    expect(r2.status).toBe(409);
    expect(r2.body.details).toMatchObject({ reason: "pr-updated", prHead: NEWER });
    expect(t.gh.mutations().map((m) => m.vars)).toEqual([{ pr: "PR_NODE", p0: names[0], p1: names[1] }]); // only the first batch went out
    expect(t.deps.viewedStates!.has(names[2]!)).toBe(false);
  });
  it("more than 50 files: the head is re-checked before each further chunk; a move between chunk 1 and 2 answers 409 and sends no stale chunk", async () => {
    const heads = { pr: HEAD };
    let sent = 0;
    const gh = fakeGithub((vars) => {
      if (++sent === 1) heads.pr = NEWER; // the PR is pushed right after the first chunk went out
      return { data: Object.fromEntries(Object.keys(vars).filter((k) => /^p\d+$/.test(k)).map((k) => [`m${k.slice(1)}`, { pullRequest: { id: "x" } }])) };
    });
    const t = build({ gh, heads });
    await t.client.loadPullRequest();
    gh.calls.length = 0;
    const r = await t.post({ paths: names.slice(0, 120), viewed: true });
    expect(r.status).toBe(409);
    expect(r.body.details).toMatchObject({ reason: "pr-updated", prHead: NEWER });
    expect(gh.mutations()).toHaveLength(1); // only chunk 0
    // chunk 0's files keep their outcome; the unsent ones are not claimed as synced
    expect(names.slice(0, 50).every((n) => t.deps.viewedStates!.get(n) === "VIEWED")).toBe(true);
    expect(names.slice(50).some((n) => t.deps.viewedStates!.has(n))).toBe(false);
  });
  it("more than 50 files, head stable: 1 + 1 (+1 re-check) per further chunk, all files synced", async () => {
    const t = build();
    await t.client.loadPullRequest();
    t.gh.calls.length = 0;
    const r = await t.post({ paths: names.slice(0, 120), viewed: true });
    expect(r.status).toBe(200);
    expect(t.gh.calls.map((c) => (c.query ? "m" : "h")).join("")).toBe("hmhmhm");
  });
  it("a head that moved: 409 and no mutation request at all", async () => {
    const t = build({ heads: { pr: NEWER } });
    await t.client.loadPullRequest();
    t.gh.calls.length = 0;
    const r = await t.post({ paths: names.slice(0, N), viewed: true });
    expect(r.status).toBe(409);
    expect(t.gh.mutations()).toHaveLength(0);
  });
  it("dry run: the batch is intercepted (no mutation reaches gh), progress and results are normal", async () => {
    const t = build({ dryRun: true });
    await t.client.loadPullRequest();
    t.gh.calls.length = 0;
    const r = (await t.post({ paths: names.slice(0, N), viewed: true })).body as ViewedResponse;
    expect(r.dryRun).toBe(true);
    expect(r.files.every((f) => f.githubViewed === "VIEWED" && !f.syncError)).toBe(true);
    expect(t.gh.mutations()).toHaveLength(0);
    expect(t.gh.calls).toHaveLength(1); // the head check only
  });
});
