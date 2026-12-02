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
  const client = { reviewId: undefined, setFileViewed: vi.fn(async () => undefined), listViewedStates: vi.fn(async () => new Map()) };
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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const orig = a.drift.check.bind(a.drift);
    a.drift.check = vi.fn(async () => {
      await gate;
      return orig();
    }) as any;
    const A = f.call("POST /viewed", { binding: "o/r#1", body: { paths: [`${P}a.md`], viewed: true } });
    await sleep(30);
    // redetect queues behind A; then the write for b.md arrives: it passed the binding check (the server is still on PR 1)
    const R = f.call("POST /redetect", { binding: "o/r#1" });
    await sleep(150);
    const B = f.call("POST /viewed", { binding: "o/r#1", body: { paths: [`${P}b.md`], viewed: true } });
    await sleep(30);
    release();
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

  it.each([
    ["POST /drafts/delete", { draftId: "x" }],
    ["POST /drafts/update", { draftId: "x", body: "y" }],
    ["POST /threads/reply", { threadId: "t", body: "y" }],
    ["POST /threads/resolve", { threadId: "t", resolved: true }],
    ["POST /submit/repair", {}],
  ])("%s also stops at the mutex when the server switched meanwhile", async (spec, body) => {
    const a = mkDeps(1);
    const b = mkDeps(2);
    const { f } = setup([a.d, b.d]);
    await f.call("GET /state");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const orig = a.drift.check.bind(a.drift);
    a.drift.check = vi.fn(async () => { await gate; return orig(); }) as any;
    const A = f.call("POST /viewed", { binding: "o/r#1", body: { paths: [`${P}a.md`], viewed: true } });
    await sleep(30);
    const R = f.call("POST /redetect", { binding: "o/r#1" });
    await sleep(150);
    const W = f.call(spec, { binding: "o/r#1", body });
    await sleep(30);
    release();
    const [, , r] = await Promise.all([A, R, W]);
    // drafts/update|delete 404/422 on an unknown draft happen before the mutex; the mutex re-check must win for the rest
    expect([409, 422, 404]).toContain(r.status);
    if (r.status === 409) expect(r.body.details?.code).toBe("reload-required");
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
