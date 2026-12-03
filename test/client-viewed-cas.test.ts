// @vitest-environment jsdom
// Real ViewedStore + real POST /viewed route: optimistic concurrency (server versions), no client clock anywhere.
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { registerApi } from "../src/server/api.js";
import { DriftGuard } from "../src/server/pr/drift.js";
import { HunkIndex } from "../src/server/pr/hunks.js";
import { StateStore } from "../src/server/state.js";
import type { ApiState, ViewedResponse } from "../src/shared/api.js";

const HEAD = "a".repeat(40);
const holder: { call?: (b: any) => Promise<ViewedResponse>; state?: () => Promise<ApiState>; status?: (b: any) => Promise<any>; keepalive: any[] } = { keepalive: [] };
vi.mock("../src/client/api.js", () => ({
  api: { viewed: (b: any) => holder.call!(b), state: () => holder.state!(), viewedStatus: (b: any) => holder.status!(b) },
  viewedKeepalive: (b: any) => { holder.keepalive.push(b); return false; }, // never "delivered": the durable queue is what counts
  isMock: () => false,
}));
const { ViewedStore } = await import("../src/client/viewed.js");

const names = ["src/content/docs/a.md", "src/content/docs/b.md"];
const QUEUE = "pr-review:viewed-queue";
const queue = () => JSON.parse(sessionStorage.getItem(QUEUE) ?? "null")?.groups?.[0]?.items ?? {};

/** A review server (own epoch). `routes` answers like the real channel. */
function server() {
  const files = names.map((filename, i) => ({ filename, status: "modified", additions: 1, deletions: 1, patchSource: "api", patch: `@@ -1,2 +1,2 @@\n ctx\n-o${i}\n+n${i}` }));
  const deps: any = {
    repo: { owner: "o", name: "r" }, pr: { number: 1, headRefOid: HEAD, baseRefName: "main", url: "u", labels: [], title: "T", author: "me" }, viewer: "me", dryRun: false, files, index: new HunkIndex(files as any),
    store: new StateStore({ root: realpathSync(mkdtempSync(join(tmpdir(), "prr-cas-"))), repo: "o/r", pr: 1 }),
    drift: new DriftGuard({ getLocalHead: async () => HEAD, getPrHead: async () => HEAD }),
    client: { setFilesViewed: vi.fn(async () => ({ failed: new Map() })), listViewedStates: vi.fn(async () => new Map()) }, viewedStates: new Map(), readSource: async () => "",
  };
  const routes = new Map<string, any>();
  registerApi({ route: (m: string, p: string, h: any) => routes.set(`${m} ${p}`, h), status: () => ({ enabled: true }) } as any, { root: realpathSync(mkdtempSync(join(tmpdir(), "prr-casr-"))), contentPrefix: "src/content/docs/", loadDeps: async () => deps });
  const post = async (b: any) => (await routes.get("POST /viewed")({ method: "POST", path: "/viewed", query: new URLSearchParams(), body: b })).body as ViewedResponse;
  const status = async (b: any) => (await routes.get("POST /viewed/status")({ method: "POST", path: "/viewed/status", query: new URLSearchParams(), body: b })).body;
  const loadState = async (): Promise<ApiState> => {
    const st = (await routes.get("GET /state")({ method: "GET", path: "/state", query: new URLSearchParams() })).body as ApiState;
    // the viewed tests only need the review structure
    return JSON.parse(JSON.stringify({ ...st, files: st.files.map((f) => ({ ...f, isPage: true, url: `/${f.path}/` })) }));
  };
  const viewedOnServer = (i: number) => deps.store.read().viewedChanges[deps.index.get(names[i]!).hunks[0].fingerprint] !== undefined;
  return { deps, post, status, loadState, viewedOnServer };
}

/** A page: its own state copy and store, talking to `srv`. `gate` lets a test hold a request on the "network". */
async function page(srv: ReturnType<typeof server>) {
  const state = await srv.loadState();
  const store = new ViewedStore(() => state, () => null);
  const conflicts: string[][] = [];
  const errors: string[] = [];
  store.onConflict = (p) => conflicts.push(p);
  store.onError = (m) => errors.push(m);
  return { state, store, conflicts, errors };
}
let srv: ReturnType<typeof server>;
let calls: any[];
beforeEach(() => {
  sessionStorage.clear();
  srv = server();
  calls = [];
  holder.keepalive = [];
  holder.call = async (b) => {
    calls.push(b);
    return srv.post(b);
  };
  holder.state = () => srv.loadState();
  holder.status = (b) => srv.status(b);
});
/** Delays the NEXT request on the network until `release()`; `delivered` resolves once the server has handled it. Later requests are not held. */
const delayNext = () => {
  let release!: () => void;
  let done!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const delivered = new Promise<void>((r) => (done = r));
  const inner = holder.call!;
  let first = true;
  holder.call = async (b) => {
    if (first) {
      first = false;
      await gate; // the request is already built (its base is fixed), it just arrives late
      try {
        return await inner(b);
      } finally {
        done();
      }
    }
    return inner(b);
  };
  return { release, delivered };
};

describe("one page", () => {
  it("rapid mark / unmark / mark ends marked, with no conflict, no error and nothing left queued", async () => {
    const p = await page(srv);
    const r = await Promise.all([1, 2, 3].map((n) => p.store.set({ paths: [names[0]!], viewed: n !== 2 })));
    expect(r.every(Boolean)).toBe(true);
    expect(srv.viewedOnServer(0)).toBe(true);
    expect(p.conflicts).toEqual([]);
    expect(p.errors).toEqual([]);
    expect(queue()).toEqual({});
    expect(p.state.files[0]!.hunks[0]!.viewed).toBe(true);
  });
  it("rapid mark / unmark / mark / unmark ends unmarked, no conflicts (each intent is based on the version the previous response returned)", async () => {
    const p = await page(srv);
    await Promise.all([true, false, true, false].map((v) => p.store.set({ paths: [names[0]!], viewed: v })));
    expect(srv.viewedOnServer(0)).toBe(false);
    expect(p.conflicts).toEqual([]);
    // and again, one by one
    for (const v of [true, false, true]) await p.store.set({ paths: [names[0]!], viewed: v });
    expect(srv.viewedOnServer(0)).toBe(true);
    expect(p.conflicts).toEqual([]);
    expect(p.errors).toEqual([]);
  });
});

describe("a conflict never confirms anything (regression)", () => {
  it("the initial mark is delayed, another page writes 'unmarked', the user queues unmark then mark: the delayed mark conflicts and the final mark is NOT skipped silently; the page ends showing the server's state, with a visible conflict", async () => {
    const unit = `f:${srv.deps.index.get(names[0]!).hunks[0].fingerprint}`;
    const epoch = (await srv.loadState()).viewedEpoch!;
    const A = await page(srv);
    const { release } = delayNext();
    const first = A.store.set({ paths: [names[0]!], viewed: true }); // the initial mark: built on version 0 and delayed
    await srv.post({ paths: [names[0]!], viewed: false, cas: { [unit]: { base: 0, epoch, id: "another-page" } } }); // another page writes "unmarked" (version 1)
    const second = A.store.set({ paths: [names[0]!], viewed: false });
    const third = A.store.set({ paths: [names[0]!], viewed: true });
    release();
    await Promise.all([first, second, third]);
    expect(srv.viewedOnServer(0)).toBe(false); // the server stays unmarked
    expect(A.conflicts.length).toBeGreaterThan(0); // and the user was told (the final mark was sent, on its pinned base, and refused)
    expect(calls.filter((c) => c.cas?.[unit]?.base === 0).length).toBeGreaterThanOrEqual(2);
    expect(queue()).toEqual({});
    // reconciling (the drawer reloads /state on a conflict) brings the page to the server's value
    Object.assign(A.state, await srv.loadState());
    A.store.overlay(A.state);
    expect(A.state.files[0]!.hunks[0]!.viewed).toBe(false);
  });
});

describe("two pages (or a restored page) writing the same change", () => {
  it("the reviewer's scenario: a request delayed on the network arrives AFTER newer writes and changes nothing; the user is told", async () => {
    await srv.post({ paths: [names[0]!], viewed: true }); // the file is Viewed (version 1) when both pages load
    const A = await page(srv);
    const B = await page(srv);
    expect(A.state.files[0]!.hunks[0]!.viewed).toBe(true);
    const { release, delivered } = delayNext();
    const aSet = A.store.set({ paths: [names[0]!], viewed: false }); // A's unmark is built (base 1) and delayed
    expect(await B.store.set({ paths: [names[0]!], viewed: false })).toBe(true); // B: unmark (v2)...
    expect(await B.store.set({ paths: [names[0]!], viewed: true })).toBe(true); // ...then mark again (v3): the newest intent
    expect(srv.viewedOnServer(0)).toBe(true);
    release(); // now A's old unmark arrives
    expect(await aSet).toBe(false);
    await delivered;
    expect(srv.viewedOnServer(0)).toBe(true); // the newer write stands
    expect(A.conflicts).toEqual([[names[0]]]); // never silent
    expect(B.conflicts).toEqual([]);
    expect(queue()).toEqual({}); // nothing stuck, and A never re-sends it
    expect(calls).toHaveLength(3);
  });
  it("the second page's write conflicts visibly; its next intent (after the page refreshed its versions) applies", async () => {
    const A = await page(srv);
    const B = await page(srv);
    await A.store.set({ paths: [names[0]!], viewed: true });
    expect(await B.store.set({ paths: [names[0]!], viewed: true })).toBe(false); // B still based on version 0
    expect(B.conflicts).toEqual([[names[0]]]);
    // the page reconciles from /state (the drawer does this on a conflict): the user now sees version 1, so their NEXT action is based on it
    Object.assign(B.state, await srv.loadState());
    expect(await B.store.set({ paths: [names[0]!], viewed: false })).toBe(true);
    expect(srv.viewedOnServer(0)).toBe(false);
    expect(B.conflicts).toHaveLength(1);
  });
  it("a conflict on one file does not touch another file of the same page", async () => {
    const A = await page(srv);
    const B = await page(srv);
    await A.store.set({ paths: [names[0]!], viewed: true });
    expect(await B.store.set({ paths: [names[1]!], viewed: true })).toBe(true);
    expect(srv.viewedOnServer(1)).toBe(true);
    expect(B.conflicts).toEqual([]);
  });
});

describe("a request whose answer is lost: the server is asked by intent id, never by version arithmetic", () => {
  /** The first request is handled by the server (`applies`) or not, and then fails on the network. */
  const loseFirst = (applies: boolean, before?: () => Promise<void>) => {
    const inner = holder.call!;
    let first = true;
    holder.call = async (b) => {
      if (first) {
        first = false;
        await before?.();
        if (applies) await inner(b);
        throw { status: 0, error: "network" };
      }
      return inner(b);
    };
  };
  it("our write was applied: the user's newer intent continues from the returned version, no conflict", async () => {
    loseFirst(true);
    const p = await page(srv);
    const first = p.store.set({ paths: [names[0]!], viewed: true }); // applied, answer lost
    const second = p.store.set({ paths: [names[0]!], viewed: false }); // the user's NEWEST action
    await Promise.all([first, second]);
    expect(srv.viewedOnServer(0)).toBe(false);
    expect(p.conflicts).toEqual([]);
    expect(queue()).toEqual({});
  });
  it("nothing was applied and the version is still the base: the SAME intent is sent again (same id) and applies once", async () => {
    loseFirst(false);
    const p = await page(srv);
    expect(await p.store.set({ paths: [names[0]!], viewed: true })).toBe(true);
    expect(srv.viewedOnServer(0)).toBe(true);
    expect(calls).toHaveLength(1); // only the resend reached the server (the first never did)
    expect(srv.deps.store.read().viewedChanges).not.toEqual({});
    const unit = `f:${srv.deps.index.get(names[0]!).hunks[0].fingerprint}`;
    expect(((await srv.loadState()) as any).viewedVersions[unit]).toBe(1); // applied exactly once
    expect(p.conflicts).toEqual([]);
    expect(p.errors).toEqual([]);
  });
  it("a lost answer whose request WAS applied and then is asked about again is not applied twice", async () => {
    loseFirst(true);
    const p = await page(srv);
    expect(await p.store.set({ paths: [names[0]!], viewed: true })).toBe(true);
    const unit = `f:${srv.deps.index.get(names[0]!).hunks[0].fingerprint}`;
    expect(((await srv.loadState()) as any).viewedVersions[unit]).toBe(1);
    expect(p.conflicts).toEqual([]);
  });
  it("a FOREIGN write took the version base + 1 and ours did not apply: visible conflict, the other page's write is NOT overwritten", async () => {
    const other = await page(srv);
    loseFirst(false, async () => {
      // while our request is lost, another page writes the same change (version 1)
      await srv.post({ paths: [names[0]!], viewed: true, cas: { [`f:${srv.deps.index.get(names[0]!).hunks[0].fingerprint}`]: { base: 0, epoch: (await srv.loadState()).viewedEpoch!, id: "other-page-id" } } });
    });
    const p = await page(srv);
    const first = p.store.set({ paths: [names[0]!], viewed: true });
    const second = p.store.set({ paths: [names[0]!], viewed: false }); // would overwrite the other page's write if it were rebased
    await Promise.all([first, second]);
    expect(p.conflicts.length).toBeGreaterThan(0);
    expect(srv.viewedOnServer(0)).toBe(true); // the other page's mark stands
    expect(queue()).toEqual({});
    void other;
  });
  it("a foreign write and no newer intent: the lost request is dropped with a visible conflict, nothing is sent", async () => {
    loseFirst(false, async () => {
      await srv.post({ paths: [names[0]!], viewed: true });
    });
    const p = await page(srv);
    expect(await p.store.set({ paths: [names[0]!], viewed: true })).toBe(false);
    expect(p.conflicts).toEqual([[names[0]]]);
    expect(calls).toHaveLength(0);
    expect(queue()).toEqual({});
  });
  it("the reviewers' sequence: A applies at v1 and its answer is lost, B writes v2, A's status says applied at v1 while the current version is 2: the queued unmark is a visible conflict, B's write stands, nothing is resent, the queue is empty", async () => {
    const unit = `f:${srv.deps.index.get(names[0]!).hunks[0].fingerprint}`;
    const epoch = (await srv.loadState()).viewedEpoch!;
    const A = await page(srv);
    const inner = holder.call!;
    const sentCalls: any[] = [];
    let first = true;
    holder.call = async (b) => {
      sentCalls.push(b);
      if (first) {
        first = false;
        await inner(b); // A's mark applies at version 1...
        await srv.post({ paths: [names[0]!], viewed: true, cas: { [unit]: { base: 1, epoch, id: "page-b-write" } } }); // ...B writes version 2 (a mark)...
        throw { status: 0, error: "network" }; // ...and A's answer is lost
      }
      return inner(b);
    };
    const firstSet = A.store.set({ paths: [names[0]!], viewed: true });
    const second = A.store.set({ paths: [names[0]!], viewed: false }); // the user's newest action, queued behind it
    await Promise.all([firstSet, second]);
    expect(((await srv.loadState()) as any).viewedVersions[unit]).toBe(2);
    expect(A.conflicts.length).toBeGreaterThan(0); // visible
    expect(srv.viewedOnServer(0)).toBe(true); // B's write stands: the unmark did NOT overwrite it
    expect(sentCalls.map((c) => [c.viewed, c.cas[unit].base])).toEqual([[true, 0], [false, 0]]); // A's mark, then the unmark on its pinned (stale) base: refused. Nothing was resent.
    expect(queue()).toEqual({});
  });
  it("applied at v1 and the current version is still v1: the queued intent continues, no conflict", async () => {
    loseFirst(true);
    const p = await page(srv);
    const first = p.store.set({ paths: [names[0]!], viewed: true });
    const second = p.store.set({ paths: [names[0]!], viewed: false });
    await Promise.all([first, second]);
    expect(p.conflicts).toEqual([]);
    expect(srv.viewedOnServer(0)).toBe(false);
    expect(((await srv.loadState()) as any).viewedVersions[`f:${srv.deps.index.get(names[0]!).hunks[0].fingerprint}`]).toBe(2);
  });
  it("a conflict answer gives no base: a newer intent queued behind a conflicting one conflicts too (never rebased onto the foreign write)", async () => {
    const A = await page(srv);
    const B = await page(srv);
    await A.store.set({ paths: [names[0]!], viewed: true }); // v1
    const release = (() => { let r!: () => void; const gate = new Promise<void>((x) => (r = x)); const inner = holder.call!; let first = true; holder.call = async (b) => { if (first) { first = false; await gate; } return inner(b); }; return r; })();
    const b1 = B.store.set({ paths: [names[0]!], viewed: false }); // based on v0: will conflict; held on the network
    const b2 = B.store.set({ paths: [names[0]!], viewed: true }); // the user's newer action behind it
    release();
    await Promise.all([b1, b2]);
    expect(B.conflicts.length).toBeGreaterThan(0);
    expect(((await srv.loadState()) as any).viewedVersions[`f:${srv.deps.index.get(names[0]!).hunks[0].fingerprint}`]).toBe(1); // A's v1 is untouched
    expect(queue()).toEqual({});
  });
  it("another epoch (a restarted server) is a visible conflict, never a resend", async () => {
    loseFirst(false);
    holder.status = async (b) => { const r = await srv.status(b); return { ...r, epoch: r.epoch + 1 }; };
    const p = await page(srv);
    expect(await p.store.set({ paths: [names[0]!], viewed: true })).toBe(false);
    expect(p.conflicts).toEqual([[names[0]]]);
    expect(calls).toHaveLength(0);
  });
  it("if the server cannot be asked, the failure is reported as before", async () => {
    loseFirst(false);
    holder.status = async () => { throw { status: 0, error: "down" }; };
    const p = await page(srv);
    expect(await p.store.set({ paths: [names[0]!], viewed: true })).toBe(false);
    expect(p.errors[0]).toMatch(/Could not save/);
  });
});

describe("durable queue and server restarts", () => {
  /** The page dies with an in-flight mark and a queued unmark; `reaches` says whether the mark reached the server. */
  async function dyingPage(reaches: boolean) {
    const A = await page(srv);
    const { release, delivered } = delayNext();
    void A.store.set({ paths: [names[0]!], viewed: true });
    void A.store.set({ paths: [names[0]!], viewed: false });
    A.store.flush(); // keepalive cannot be sent here (returns false): everything stays in the durable queue
    const entry = queue()[`f:${srv.deps.index.get(names[0]!).hunks[0].fingerprint}`];
    if (reaches) {
      // the in-flight request reaches the server although this page never sees the answer
      release();
      await delivered; // the server has applied it (no waiting on time)
    }
    A.store.dispose();
    return Object.assign(entry, { release, delivered });
  }
  it("the queued unmark is recorded on top of the version the in-flight mark will create; replayed after a delivered mark it applies", async () => {
    const entry = await dyingPage(true);
    expect(entry).toMatchObject({ v: false, base: 1, epoch: expect.any(Number) });
    const N = await page(srv); // next page
    await N.store.resume(N.state);
    expect(srv.viewedOnServer(0)).toBe(false);
    expect(N.conflicts).toEqual([]);
    expect(queue()).toEqual({});
  });
  it("the reviewer's replay scenario: mark A in flight, unmark U queued behind it; U is replayed BEFORE A arrives: U applies, A then arrives and is cancelled; unmarked, no notice, nothing queued", async () => {
    const entry = await dyingPage(false);
    expect(entry).toMatchObject({ v: false, base: 1, supersedes: expect.any(String) });
    const N = await page(srv); // the next page: the server has not seen A at all
    expect(N.state.files[0]!.hunks[0]!.viewed).toBe(false); // so the fresh state already shows U's value: it must be replayed anyway
    expect(await N.store.resume(N.state)).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].cas[`f:${srv.deps.index.get(names[0]!).hunks[0].fingerprint}`]).toMatchObject({ base: 1, supersedes: entry.supersedes });
    expect(srv.viewedOnServer(0)).toBe(false);
    expect(N.conflicts).toEqual([]);
    expect(queue()).toEqual({});
    // now the old in-flight mark finally arrives
    entry.release();
    await entry.delivered;
    expect(srv.viewedOnServer(0)).toBe(false); // cancelled: it wrote nothing
    expect(((await srv.loadState()) as any).viewedVersions[`f:${srv.deps.index.get(names[0]!).hunks[0].fingerprint}`]).toBe(1);
  });
  it("a queued MARK whose base is stale (someone wrote the change meanwhile) conflicts visibly instead of overwriting", async () => {
    const A = await page(srv);
    holder.call = () => new Promise(() => {});
    void A.store.set({ paths: [names[0]!], viewed: true }); // base 0, never answered
    A.store.dispose();
    await srv.post({ paths: [names[0]!], viewed: false }); // another writer: version 1, still unviewed
    await srv.post({ paths: [names[0]!], viewed: true });
    await srv.post({ paths: [names[0]!], viewed: false }); // version 3, unviewed
    holder.call = async (b) => { calls.push(b); return srv.post(b); };
    const N = await page(srv);
    await N.store.resume(N.state);
    expect(N.conflicts).toEqual([[names[0]]]);
    expect(srv.viewedOnServer(0)).toBe(false);
    expect(queue()).toEqual({});
  });
  it("a replay after a server restart (new epoch) conflicts visibly, once, with no re-send loop", async () => {
    const A = await page(srv);
    holder.call = () => new Promise(() => {}); // never answered: the page leaves with an unconfirmed intent
    void A.store.set({ paths: [names[1]!], viewed: true });
    A.store.dispose();
    expect(Object.keys(queue())).toHaveLength(1);
    srv = server(); // restart: a new epoch, versions forgotten
    calls = [];
    holder.call = async (b) => { calls.push(b); return srv.post(b); };
    const N = await page(srv);
    await N.store.resume(N.state);
    expect(N.conflicts).toEqual([[names[1]]]);
    expect(srv.viewedOnServer(1)).toBe(false);
    expect(calls).toHaveLength(1); // sent once
    expect(queue()).toEqual({});
    await N.store.resume(N.state); // nothing left to replay
    expect(calls).toHaveLength(1);
  });
});
