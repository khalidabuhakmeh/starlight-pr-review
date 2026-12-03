import { withBatch } from "./helpers/viewed-fake.js";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ApiState } from "../src/shared/api.js";
import { BINDING_HEADER } from "../src/shared/api.js";
import { registerApi, type ApiDeps } from "../src/server/api.js";
import type { RouteCtx, RouteHandler } from "../src/server/channel.js";
import { HttpError } from "../src/server/errors.js";
import { DriftGuard } from "../src/server/pr/drift.js";
import { HunkIndex } from "../src/server/pr/hunks.js";
import { StateStore } from "../src/server/state.js";
import { PrNotFoundError } from "../src/shared/pr-detect.mjs";

// /redetect reads the checkout (git, real I/O) BEFORE it takes the write mutex. Real timing there decided whether a test write queued before or
// after the switch, so the read is replaced by an immediate answer: everything on the path to the mutex is then microtasks only.
vi.mock("../src/server/pr/detect.js", async (orig) => ({ ...(await orig<typeof import("../src/server/pr/detect.js")>()), readCheckout: async () => ({ branch: "b", sha: "s" }) }));
const HEAD = "a".repeat(40);
const P = "src/content/docs/";
const files = [
  { filename: `${P}a.md`, status: "modified", additions: 1, deletions: 0, patchSource: "none" },
  { filename: `${P}b.md`, status: "modified", additions: 1, deletions: 0, patchSource: "none" },
] as any;

class Fake {
  routes = new Map<string, RouteHandler>();
  route(m: string, p: string, h: RouteHandler) {
    this.routes.set(`${m} ${p}`, h);
  }
  status() {
    return { enabled: true, dryRun: false };
  }
  /** Like the channel: always passes the request headers. */
  async call(spec: string, input: { body?: unknown; binding?: string | null } = {}) {
    const [method, path] = spec.split(" ") as [string, string];
    const headers: Record<string, string> = {};
    if (input.binding) headers[BINDING_HEADER] = input.binding;
    try {
      const r = (await this.routes.get(spec)!({ method, path, query: new URLSearchParams(), body: input.body, headers } as RouteCtx)) ?? {};
      return { status: r.status ?? 200, body: r.body as any };
    } catch (e) {
      if (e instanceof HttpError) return { status: e.status, body: { error: e.message, details: e.details } as any };
      throw e;
    }
  }
}

const mkDeps = (pr: number) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "prr-bind-")));
  const client = withBatch({ reviewId: undefined, setFileViewed: vi.fn(async () => undefined), listViewedStates: vi.fn(async () => new Map()) });
  const store = new StateStore({ root, repo: "o/r", pr });
  const drift = new DriftGuard({ getLocalHead: async () => HEAD, getPrHead: async () => HEAD });
  const d = {
    repo: { owner: "o", name: "r" },
    pr: { number: pr, headRefOid: HEAD, baseRefName: "main", url: "u", labels: [], title: `T${pr}`, author: "me" },
    viewer: "me", dryRun: false, viewedStates: null, files, index: new HunkIndex(files), store, drift, client,
    readSource: async () => "",
  } as unknown as ApiDeps;
  return { d, client, store, drift };
};
const setup = (loads: Array<ApiDeps | Error>, extra: Record<string, unknown> = {}) => {
  const f = new Fake();
  const loadDeps = vi.fn(async () => {
    const n = loadDeps.mock.calls.length - 1;
    const x = loads[Math.min(n, loads.length - 1)]!;
    if (x instanceof Error) throw x;
    return x;
  });
  registerApi(f as any, { root: realpathSync(mkdtempSync(join(tmpdir(), "prr-bind-"))), contentPrefix: P, loadDeps, ...extra });
  return { f, loadDeps };
};
/**
 * Barrier, not a delay: a macrotask only starts after every microtask has run, and a request up to its first wait on the mutex (binding check,
 * validation, queueing) is microtasks only. So after `drained()` each request sent so far is parked on the mutex, however slow the machine is.
 */
const drained = async () => {
  for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
};
/** A drift.check replacement that signals when the request holding the mutex has reached it, then blocks until released. */
const gatedCheck = (prHead: string | null) => {
  let release!: () => void;
  let reached!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const atGate = new Promise<void>((r) => (reached = r));
  const fn = vi.fn(async () => {
    reached();
    await gate;
    return { ok: true, localHead: HEAD, prHead: prHead ?? HEAD, checkedAt: null };
  });
  return { fn, release, atGate };
};

describe("page binding", () => {
  it("GET /state hands out the binding; an unbound first load is allowed", async () => {
    const a = mkDeps(1);
    const { f } = setup([a.d]);
    const s = await f.call("GET /state");
    expect(s.status).toBe(200);
    expect((s.body as ApiState).binding).toBe("o/r#1");
  });

  it("a request bound to a different PR is rejected with 409 reload-required, reads and writes alike", async () => {
    const a = mkDeps(1);
    const { f } = setup([a.d]);
    for (const [spec, body] of [["GET /state", undefined], ["GET /checkout", undefined], ["GET /threads", undefined], ["POST /viewed", { paths: [`${P}a.md`], viewed: true }], ["POST /submit", { event: "COMMENT", body: "x" }]] as const) {
      const r = await f.call(spec, { binding: "o/r#2", body });
      expect(r.status, spec).toBe(409);
      expect(r.body.details).toEqual({ code: "reload-required", pr: 1 });
    }
    expect(a.client.setFileViewed).not.toHaveBeenCalled();
  });

  it("without a binding only GET /state (and a Retry while there is no PR) is served", async () => {
    const a = mkDeps(1);
    const { f } = setup([a.d]);
    await f.call("GET /state");
    const w = await f.call("POST /viewed", { body: { paths: [`${P}a.md`], viewed: true } });
    expect(w.status).toBe(409);
    expect(w.body.details.code).toBe("reload-required");
    const r = await f.call("POST /redetect"); // unbound page while a PR is active
    expect(r.status).toBe(409);
    expect((await f.call("GET /checkout", { binding: "o/r#1" })).status).toBe(200);
  });

  it("the page cannot supply the PR: after a server-side switch the old binding is refused and cannot switch back", async () => {
    const a = mkDeps(1);
    const b = mkDeps(2);
    const { f } = setup([a.d, b.d]);
    await f.call("GET /state");
    const sw = await f.call("POST /redetect", { binding: "o/r#1" });
    expect((sw.body as ApiState).binding).toBe("o/r#2");
    const old = await f.call("GET /state", { binding: "o/r#1" });
    expect(old.status).toBe(409);
    expect(old.body.details).toEqual({ code: "reload-required", pr: 2 });
    const w = await f.call("POST /viewed", { binding: "o/r#1", body: { paths: [`${P}a.md`], viewed: true } });
    expect(w.status).toBe(409);
    expect(a.client.setFileViewed).not.toHaveBeenCalled();
    expect(b.client.setFileViewed).not.toHaveBeenCalled();
    // a stale page asking again does not switch anything: its binding no longer matches
    expect((await f.call("POST /redetect", { binding: "o/r#1" })).status).toBe(409);
    // a reloaded page (no binding) binds to the new PR
    expect(((await f.call("GET /state")).body as ApiState).binding).toBe("o/r#2");
  });
});

describe("queued write vs /redetect (re-validated inside the mutex)", () => {
  it("a viewed write queued before a switch writes nothing to either PR and answers 409 reload-required", async () => {
    const a = mkDeps(1);
    const b = mkDeps(2);
    const { f } = setup([a.d, b.d]);
    await f.call("GET /state");
    // A holds the mutex (it blocks in its head check)
    const g = gatedCheck(null);
    a.drift.check = g.fn as any;
    const A = f.call("POST /viewed", { binding: "o/r#1", body: { paths: [`${P}a.md`], viewed: true } });
    await g.atGate;
    // redetect queues behind A; then the write for b.md arrives: it passed the binding check (the server is still on PR 1)
    const R = f.call("POST /redetect", { binding: "o/r#1" });
    await drained();
    const B = f.call("POST /viewed", { binding: "o/r#1", body: { paths: [`${P}b.md`], viewed: true } });
    await drained();
    g.release();
    const [, redetect, queued] = await Promise.all([A, R, B]);
    expect((redetect.body as ApiState).binding).toBe("o/r#2");
    expect(queued.status).toBe(409);
    expect(queued.body.details).toEqual({ code: "reload-required", pr: 2 });
    const wrote = (c: { setFileViewed: ReturnType<typeof vi.fn> }) => JSON.stringify(c.setFileViewed.mock.calls);
    expect(wrote(a.client)).not.toContain("b.md");
    expect(wrote(b.client)).toBe("[]");
    expect(JSON.stringify(a.store.read())).not.toContain("b.md");
    expect(JSON.stringify(b.store.read())).not.toContain("b.md");
  });

});

/**
 * One race per write route. A holds the mutex; the write W is sent while the server is still on PR 1, so it passes the binding check and
 * queues behind A; then the active PR changes; A is released. W must stop at the re-check inside the mutex: 409 reload-required, and
 * neither PR's store nor GitHub client is touched. `current` is the only code that can produce that 409 at that point (W is still pending,
 * i.e. queued, when the switch happens), and the spies prove no later step of the route ran.
 */
describe("every write route re-checks inside the mutex", () => {
  const seedDraft = { draftId: "d1", path: `${P}a.md`, startLine: 1, endLine: 1, kind: "line", body: "x", commitSha: HEAD, createdAt: "t", status: "local" } as any;
  const routes: Array<[string, unknown]> = [
    ["POST /drafts", { path: `${P}a.md`, subject: "file", body: "c" }],
    ["POST /drafts/update", { draftId: "d1", body: "y" }],
    ["POST /drafts/delete", { draftId: "d1" }],
    ["POST /viewed", { paths: [`${P}b.md`], viewed: true }],
    ["POST /threads/reply", { threadId: "t", body: "y" }],
    ["POST /threads/resolve", { threadId: "t", resolved: true }],
    ["POST /submit", { event: "COMMENT", body: "s" }],
    ["POST /submit/repair", {}],
  ];

  async function race(spec: string, body: unknown) {
    const a = mkDeps(1);
    const b = mkDeps(2);
    await a.store.update((st) => void st.drafts.push({ ...seedDraft }));
    const f = new Fake();
    const loadDeps = vi.fn(async () => (loadDeps.mock.calls.length === 1 ? a.d : b.d));
    const reg = registerApi(f as any, { root: realpathSync(mkdtempSync(join(tmpdir(), "prr-bind-"))), contentPrefix: P, loadDeps });
    await f.call("GET /state");
    // A: holds the mutex, then fails its own head check without writing anything
    const g = gatedCheck("f".repeat(40));
    a.drift.check = g.fn as any;
    const release = g.release;
    const A = f.call("POST /viewed", { binding: "o/r#1", body: { paths: [`${P}a.md`], viewed: true } });
    await g.atGate; // A really holds the mutex now
    // from here on, nothing may read or write PR 1's store or client for W's sake
    const storeUpdate = vi.spyOn(a.store, "update");
    const storeRead = vi.spyOn(a.store, "read");
    const checkBefore = g.fn.mock.calls.length;
    let settled = false;
    if (spec === "POST /submit") {
      // a submit in flight makes the real /redetect refuse (it queues first, and sees the flag), so the switch is simulated
      // by dropping the deps, which is what /redetect does to them
      const R = f.call("POST /redetect", { binding: "o/r#1" });
      await drained(); // R is queued on the mutex
      const W = f.call(spec, { binding: "o/r#1", body });
      W.then(() => (settled = true));
      await drained();
      expect(settled).toBe(false); // queued behind A: it passed the binding check
      reg.reset();
      await f.call("GET /state"); // PR 2 is now the active one
      release();
      await A;
      const refused = await R;
      expect(refused.status).toBe(409);
      expect(refused.body.error).toMatch(/submit is in flight/);
      return { a, b, res: await W, checkBefore, storeUpdate, storeRead, settledBefore: settled };
    }
    const switched = f.call("POST /redetect", { binding: "o/r#1" }); // queues behind A
    await drained(); // the switch is queued on the mutex, ahead of W
    const W = f.call(spec, { binding: "o/r#1", body });
    W.then(() => (settled = true));
    await drained();
    expect(settled).toBe(false); // queued: it passed the binding check while the server was still on PR 1
    expect(loadDeps).toHaveBeenCalledTimes(1); // and the switch has not happened yet
    release();
    await A;
    const sw = (await switched) as { status: number; body: ApiState };
    expect(sw.body.binding).toBe("o/r#2");
    return { a, b, res: await W, checkBefore, storeUpdate, storeRead, settledBefore: settled };
  }

  it.each(routes)("%s: 409 reload-required, nothing written to either PR", async (spec, body) => {
    const { a, b, res, storeUpdate, storeRead } = await race(spec, body);
    expect(res.status).toBe(409); // not 404 / 422: those would mean the route did its own lookups first
    expect(res.body.details).toEqual({ code: "reload-required", pr: 2 });
    // the re-check came before every other step of the route
    expect(storeRead).not.toHaveBeenCalled();
    expect(storeUpdate).not.toHaveBeenCalled();
    for (const [name, c] of [["PR1", a.client], ["PR2", b.client]] as const) {
      for (const [m, fn] of Object.entries(c)) if (typeof fn === "function") expect((fn as ReturnType<typeof vi.fn>).mock.calls, `${name} client.${m}`).toEqual([]);
    }
    expect(b.store.read().drafts).toEqual([]);
    expect(a.store.read().drafts.map((d) => d.draftId)).toEqual(["d1"]); // PR 1's drafts are as seeded (nothing added, changed or deleted)
    expect(a.store.read().drafts[0]).toMatchObject({ body: "x", status: "local" });
    expect(JSON.stringify(a.store.read().viewed) + JSON.stringify(b.store.read().viewed)).not.toContain("b.md");
  });
});

describe("/redetect is throttled", () => {
  it("single-flight and one real detection per checkout fingerprint per window; Retry and Reload share it", async () => {
    const a = mkDeps(1);
    let t = 1_000_000;
    const { f, loadDeps } = setup([a.d], { now: () => new Date(t) });
    await f.call("GET /state");
    expect(loadDeps).toHaveBeenCalledTimes(1);
    const burst = await Promise.all(Array.from({ length: 25 }, () => f.call("POST /redetect", { binding: "o/r#1" })));
    expect(burst.every((r) => r.status === 200)).toBe(true);
    expect(loadDeps).toHaveBeenCalledTimes(2); // one real detection for the whole burst
    for (let i = 0; i < 10; i++) await f.call("POST /redetect", { binding: "o/r#1" });
    expect(loadDeps).toHaveBeenCalledTimes(2); // inside the window: the answer already known
    t += 11_000;
    await f.call("POST /redetect", { binding: "o/r#1" });
    expect(loadDeps).toHaveBeenCalledTimes(3); // the window passed
  });

  it("a 'no PR' answer is also served from the window without running detection again", async () => {
    const nf = new PrNotFoundError("none", { branch: "x", sha: HEAD, tried: [], slug: "o/r" });
    const { f, loadDeps } = setup([nf]);
    expect((await f.call("GET /state")).status).toBe(422);
    const rs = await Promise.all(Array.from({ length: 10 }, () => f.call("POST /redetect")));
    expect(rs.every((r) => r.status === 422)).toBe(true);
    expect(loadDeps.mock.calls.length).toBeLessThanOrEqual(2);
    const n = loadDeps.mock.calls.length;
    for (let i = 0; i < 10; i++) await f.call("POST /redetect");
    expect(loadDeps).toHaveBeenCalledTimes(n);
  });
});
