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

describe("POST /viewed compare-and-set (versions, no client clock)", () => {
  type T = ReturnType<typeof build>;
  const fpOf = (t: T, i: number) => t.deps.index.get(names[i]!)!.hunks[0]!.fingerprint!;
  const unit = (t: T, i: number) => `f:${fpOf(t, i)}`;
  const epochOf = async (t: T) => ((await t.fake.call("GET /state")).body as any).viewedEpoch as number;
  const versionsOf = async (t: T) => ((await t.fake.call("GET /state")).body as any).viewedVersions as Record<string, number>;
  /** A path entry for file i, based on `base`. */
  const send = (t: T, i: number, viewed: boolean, base: number, epoch: number, id: string) => t.post({ paths: [names[i]!], viewed, cas: { [unit(t, i)]: { base, epoch, id } } });
  const file = (r: { body: any }) => (r.body as ViewedResponse).files[0]!;

  it("GET /state carries the epoch and the versions of written units only; a write raises the version by one and the response says so", async () => {
    const t = build();
    await t.client.loadPullRequest();
    const e = await epochOf(t);
    expect(Number.isInteger(e) && e > 0).toBe(true);
    expect(await versionsOf(t)).toEqual({});
    const r = await send(t, 0, true, 0, e, "intent-0001");
    expect(file(r)).toMatchObject({ viewed: true });
    expect(file(r).conflict).toBeUndefined();
    expect((r.body as ViewedResponse).epoch).toBe(e);
    expect((r.body as ViewedResponse).versions).toEqual({ [unit(t, 0)]: 1 });
    expect(await versionsOf(t)).toEqual({ [unit(t, 0)]: 1 });
  });
  it("the reviewer's scenario: a DELAYED old mark delivered after a newer unmark is a conflict and changes nothing; the newer intent stands", async () => {
    const t = build();
    await t.client.loadPullRequest();
    const e = await epochOf(t);
    // the old mark (base 0) is held up on the network; the user's later unmark (also based on version 0, e.g. made on a restored page) arrives first
    const unmarkFirst = await send(t, 0, false, 0, e, "unmark-0001");
    expect(file(unmarkFirst).conflict).toBeUndefined(); // applied (no-op on the value, but it is the newest write)
    t.gh.calls.length = 0;
    const late = await send(t, 0, true, 0, e, "oldmark-001");
    expect(file(late)).toMatchObject({ viewed: false, conflict: true }); // not applied, and the page is told
    expect(t.gh.mutations()).toHaveLength(0);
    expect(t.deps.store.read().viewedChanges).toEqual({});
    expect((late.body as ViewedResponse).versions).toEqual({}); // a conflicting unit gets no version: a page can never take a base from it
    expect(await versionsOf(t)).toEqual({ [unit(t, 0)]: 1 });
  });
  it("mark (v0->1) then a delayed ORIGINAL mark again is a replay by id, not a conflict; then an unmark based on v1 applies; the same replay later is still harmless", async () => {
    const t = build();
    await t.client.loadPullRequest();
    const e = await epochOf(t);
    await send(t, 0, true, 0, e, "intent-aaaa");
    await send(t, 0, false, 1, e, "intent-bbbb");
    const replay = await send(t, 0, true, 0, e, "intent-aaaa"); // the first request, delivered a second time (keepalive + replay)
    expect(file(replay)).toMatchObject({ viewed: false });
    expect(file(replay).conflict).toBeUndefined();
    expect(await versionsOf(t)).toEqual({ [unit(t, 0)]: 2 }); // not applied again
  });
  it("a stale base conflicts even when the value would be the same; a correct base after the response's version applies", async () => {
    const t = build();
    await t.client.loadPullRequest();
    const e = await epochOf(t);
    await send(t, 0, true, 0, e, "intent-0001");
    expect(file(await send(t, 0, true, 0, e, "intent-0002")).conflict).toBe(true);
    expect(file(await send(t, 0, false, 1, e, "intent-0003")).conflict).toBeUndefined();
  });
  it("another epoch (a restarted server, a re-detected review) conflicts for every unit", async () => {
    const t = build();
    await t.client.loadPullRequest();
    const e = await epochOf(t);
    const r = await send(t, 0, true, 0, e + 1, "intent-0001");
    expect(file(r)).toMatchObject({ viewed: false, conflict: true });
    expect(t.deps.store.read().viewedChanges).toEqual({});
  });
  it("a replayed id reports the version it applied AT, not the current one; /viewed/status gives both", async () => {
    const t = build();
    await t.client.loadPullRequest();
    const e = await epochOf(t);
    await send(t, 0, true, 0, e, "intent-aaaa"); // applied at version 1
    await send(t, 0, false, 1, e, "intent-bbbb"); // someone else: version 2
    const replay = await send(t, 0, true, 0, e, "intent-aaaa"); // the first request again
    expect(file(replay).conflict).toBeUndefined();
    expect((replay.body as ViewedResponse).versions).toEqual({ [unit(t, 0)]: 1 }); // where it applied, not 2
    const st = await t.fake.call("POST /viewed/status", { queries: [{ unit: unit(t, 0), id: "intent-aaaa" }] });
    expect((st.body as any).units[unit(t, 0)]).toEqual({ state: "applied", version: 2, appliedAt: 1 });
    expect((await t.fake.call("POST /viewed/status", { queries: [{ unit: unit(t, 0), id: "intent-bbbb" }] }).then((r) => r.body as any)).units[unit(t, 0)]).toEqual({ state: "applied", version: 2, appliedAt: 2 });
  });
  it("units are independent: a conflict on one change does not block another in the same request", async () => {
    const t = build();
    await t.client.loadPullRequest();
    const e = await epochOf(t);
    await send(t, 0, true, 0, e, "intent-0001"); // unit 0 -> v1
    const r = (await t.post({ fingerprints: [fpOf(t, 0), fpOf(t, 1)], viewed: false, cas: { [unit(t, 0)]: { base: 0, epoch: e, id: "intent-0002" }, [unit(t, 1)]: { base: 0, epoch: e, id: "intent-0002" } } })).body as ViewedResponse;
    expect(r.files.map((f) => [f.path === names[0], f.conflict === true])).toEqual([[true, true], [false, false]]);
    expect(await versionsOf(t)).toEqual({ [unit(t, 0)]: 1, [unit(t, 1)]: 1 });
  });
  it("without cas the request is applied unconditionally (in-process callers)", async () => {
    const t = build();
    await t.client.loadPullRequest();
    await t.post({ paths: [names[0]!], viewed: true });
    expect(file(await t.post({ paths: [names[0]!], viewed: false })).viewed).toBe(false);
  });
  it("validates cas: an object with exactly one { base, epoch, id } per unit and nothing else, with sane types and ranges", async () => {
    const t = build();
    await t.client.loadPullRequest();
    const e = await epochOf(t);
    const u = unit(t, 0);
    const good = { base: 0, epoch: e, id: "intent-0001" };
    const bad = (cas: unknown) => t.post({ paths: [names[0]!], viewed: true, cas });
    for (const cas of [null, [], "x", {}, { [u]: null }, { [u]: { ...good, base: -1 } }, { [u]: { ...good, base: 1.5 } }, { [u]: { ...good, base: 2 ** 40 } }, { [u]: { ...good, base: "0" } }, { [u]: { ...good, epoch: 0 } }, { [u]: { ...good, epoch: 2 ** 40 } }, { [u]: { ...good, id: "short" } }, { [u]: { ...good, id: "has space!!" } }, { [u]: { ...good, id: 12345678 } }, { [u]: good, [unit(t, 1)]: good }, { [`p:${names[0]}`]: good }]) {
      expect((await bad(cas)).status, JSON.stringify(cas)).toBe(422);
    }
    expect((await bad({ [u]: good })).status).toBe(200);
  });
  /** An entry that supersedes `sup` (queued behind it), based on the version expected after `sup` applies. */
  const sendSup = (t: T, i: number, viewed: boolean, base: number, epoch: number, id: string, sup: string | string[]) =>
    t.post({ paths: [names[i]!], viewed, cas: { [unit(t, i)]: { base, epoch, id, supersedes: Array.isArray(sup) ? sup : [sup] } } });

  it("supersedes, the superseded request NOT applied: the newer intent applies on base - 1, cancels it, and when it arrives later it writes nothing", async () => {
    const t = build();
    await t.client.loadPullRequest();
    const e = await epochOf(t);
    const u = await sendSup(t, 0, false, 1, e, "unmark-0001", "oldmark-001"); // the mark (base 0) has not arrived; the unmark expects version 1 after it
    expect(file(u).conflict).toBeUndefined();
    expect(file(u)).toMatchObject({ viewed: false });
    expect(await versionsOf(t)).toEqual({ [unit(t, 0)]: 1 });
    t.gh.calls.length = 0;
    const late = await send(t, 0, true, 0, e, "oldmark-001"); // the delayed mark finally arrives
    expect(file(late)).toMatchObject({ viewed: false, cancelled: true });
    expect(file(late).conflict).toBeUndefined();
    expect(t.gh.mutations()).toHaveLength(0);
    expect(t.deps.store.read().viewedChanges).toEqual({});
    expect(await versionsOf(t)).toEqual({ [unit(t, 0)]: 1 });
  });
  it("supersedes, the superseded request WAS applied: normal compare-and-set on base", async () => {
    const t = build();
    await t.client.loadPullRequest();
    const e = await epochOf(t);
    await send(t, 0, true, 0, e, "oldmark-001"); // arrived first: version 1, marked
    const u = await sendSup(t, 0, false, 1, e, "unmark-0001", "oldmark-001");
    expect(file(u)).toMatchObject({ viewed: false });
    expect(file(u).conflict).toBeUndefined();
    expect(await versionsOf(t)).toEqual({ [unit(t, 0)]: 2 });
    expect(file(await send(t, 0, true, 0, e, "oldmark-001")).conflict).toBeUndefined(); // the same id again: a replay, not cancelled
  });
  it("supersedes with a wrong expectation is a conflict that cancels nothing", async () => {
    const t = build();
    await t.client.loadPullRequest();
    const e = await epochOf(t);
    await send(t, 0, true, 0, e, "someone-else"); // another writer: version 1
    await send(t, 0, false, 1, e, "someone-els2"); // version 2
    const u = await sendSup(t, 0, false, 1, e, "unmark-0001", "oldmark-001"); // expects version 0 without the mark: it is 2
    expect(file(u).conflict).toBe(true);
    expect(await versionsOf(t)).toEqual({ [unit(t, 0)]: 2 });
    expect(file(await send(t, 0, true, 2, e, "oldmark-001")).cancelled).toBeUndefined(); // not cancelled: it was never tombstoned
  });
  it("tombstones and applied ids are bounded (16 / 8 per unit); /viewed/status reports applied, cancelled and unapplied by id", async () => {
    const t = build();
    await t.client.loadPullRequest();
    const e = await epochOf(t);
    const id = (p: string, n: number) => `${p}-${String(n).padStart(4, "0")}`;
    for (let i = 0; i < 20; i++) expect(file(await sendSup(t, 0, i % 2 === 0, i + 1, e, id("apply", i), id("lost", i))).conflict).toBeUndefined();
    const q = (ids: string[]) => t.fake.call("POST /viewed/status", { queries: ids.map((x) => ({ unit: unit(t, 0), id: x })).slice(0, 1) });
    const state = async (x: string) => ((await q([x])).body as any).units[unit(t, 0)];
    expect(await state(id("apply", 19))).toEqual({ state: "applied", version: 20, appliedAt: 20 });
    expect(await state(id("apply", 12))).toMatchObject({ state: "applied" }); // the last 8 applied ids are 12..19
    expect((await state(id("apply", 11))).state).toBe("unapplied"); // ...so 11 is out of the window
    expect(await state(id("lost", 19))).toMatchObject({ state: "cancelled" });
    expect(await state(id("lost", 4))).toMatchObject({ state: "cancelled" }); // the last 16 tombstones are 4..19
    expect((await state(id("lost", 3))).state).toBe("unapplied"); // 3 aged out
  });
  it("validates supersedes: 1 to 8 distinct ids, none the entry's own, and nothing else in the entry", async () => {
    const t = build();
    await t.client.loadPullRequest();
    const e = await epochOf(t);
    const u = unit(t, 0);
    const good = { base: 1, epoch: e, id: "intent-0001", supersedes: ["intent-0000"] };
    const bad = (c: unknown) => t.post({ paths: [names[0]!], viewed: true, cas: { [u]: c } });
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `earlier-${String(i).padStart(3, "0")}`);
    for (const c of [{ ...good, supersedes: "intent-0000" }, { ...good, supersedes: [] }, { ...good, supersedes: ["short"] }, { ...good, supersedes: [12345678] }, { ...good, supersedes: ["has space!!"] }, { ...good, supersedes: [good.id] }, { ...good, supersedes: ["intent-0000", "intent-0000"] }, { ...good, supersedes: ids(9) }, { ...good, extra: 1 }, { ...good, supersedes: null }]) {
      expect((await bad(c)).status, JSON.stringify(c).slice(0, 80)).toBe(422);
    }
    expect((await bad(good)).status).toBe(200);
    expect((await bad({ ...good, id: "intent-0002", base: 9, supersedes: ids(8) })).status).toBe(200); // 8 is the limit (accepted as input; here it is a conflict answer, still 200)
  });
  it("a chain: an intent that supersedes TWO earlier unapplied requests applies on base - 2 and cancels both; one applied, one not: base - 1", async () => {
    const t = build();
    await t.client.loadPullRequest();
    const e = await epochOf(t);
    // X1 (base 0) and X2 (base 1, superseding X1) never arrive; U (base 2) was queued behind X2 and lists both
    const u = await sendSup(t, 0, false, 2, e, "unmark-0001", ["chain-x2-01", "chain-x1-01"]);
    expect(file(u).conflict).toBeUndefined();
    expect(await versionsOf(t)).toEqual({ [unit(t, 0)]: 1 }); // 0 -> 1: one write, both predecessors cancelled
    expect(file(await send(t, 0, true, 0, e, "chain-x1-01")).cancelled).toBe(true);
    expect(file(await sendSup(t, 0, true, 1, e, "chain-x2-01", ["chain-x1-01"])).cancelled).toBe(true);
    // X1 applied (version 1), X2 not: U2 (base 3, lists X2 and X1) expects 3 - 1 = 2... here the version is 1 after X1 so it conflicts; with the right base it applies
    const t2 = build();
    await t2.client.loadPullRequest();
    const e2 = await epochOf(t2);
    await send(t2, 0, true, 0, e2, "chain-x1-02"); // X1 applied: version 1
    expect(file(await sendSup(t2, 0, false, 3, e2, "unmark-0002", ["chain-x2-02", "chain-x1-02"])).conflict).toBe(true); // expects 3 - 1 = 2, has 1
    expect(file(await sendSup(t2, 0, false, 2, e2, "unmark-0003", ["chain-x2-02", "chain-x1-02"])).conflict).toBeUndefined(); // expects 2 - 1 = 1: applies
    expect(await versionsOf(t2)).toEqual({ [unit(t2, 0)]: 2 });
  });
  it("POST /viewed/status validates its input and answers for the current epoch", async () => {
    const t = build();
    await t.client.loadPullRequest();
    const e = await epochOf(t);
    const call = (b: unknown) => t.fake.call("POST /viewed/status", b);
    const u = unit(t, 0);
    for (const b of [{}, { queries: [] }, { queries: "x" }, { queries: [{ unit: "f:nope", id: "intent-0001" }] }, { queries: [{ unit: u, id: "bad" }] }, { queries: [{ unit: u, id: "intent-0001" }, { unit: u, id: "intent-0002" }] }, { queries: [null] }, { queries: Array.from({ length: 501 }, (_, i) => ({ unit: u, id: `intent-${i}00` })) }]) {
      expect((await call(b)).status, JSON.stringify(b).slice(0, 60)).toBe(422);
    }
    const ok = await call({ queries: [{ unit: u, id: "intent-0001" }] });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ epoch: e, units: { [u]: { state: "unapplied", version: 0 } } });
  });
  it("a head that moved still answers 409 for a versioned request and consumes nothing", async () => {
    const t = build({ heads: { pr: NEWER } });
    const e = await epochOf(t);
    expect((await send(t, 0, true, 0, e, "intent-0001")).status).toBe(409);
    t.heads.pr = HEAD;
    expect((await send(t, 0, true, 0, e, "intent-0001")).status).toBe(200);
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
