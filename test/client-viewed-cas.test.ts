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
const holder: { call?: (b: any) => Promise<ViewedResponse>; state?: () => Promise<ApiState>; keepalive: any[] } = { keepalive: [] };
vi.mock("../src/client/api.js", () => ({
  api: { viewed: (b: any) => holder.call!(b), state: () => holder.state!() },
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
  const loadState = async (): Promise<ApiState> => {
    const st = (await routes.get("GET /state")({ method: "GET", path: "/state", query: new URLSearchParams() })).body as ApiState;
    // the viewed tests only need the review structure
    return JSON.parse(JSON.stringify({ ...st, files: st.files.map((f) => ({ ...f, isPage: true, url: `/${f.path}/` })) }));
  };
  const viewedOnServer = (i: number) => deps.store.read().viewedChanges[deps.index.get(names[i]!).hunks[0].fingerprint] !== undefined;
  return { deps, post, loadState, viewedOnServer };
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
    // the response carried the current version, so B's NEXT intent is based on it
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

describe("a request whose answer is lost (network error): it may or may not have been applied", () => {
  /** The first request is handled by the server (`applies`) or not, and then fails on the network. */
  const loseFirst = (applies: boolean) => {
    const inner = holder.call!;
    let first = true;
    holder.call = async (b) => {
      if (first) {
        first = false;
        if (applies) await inner(b);
        throw { status: 0, error: "network" };
      }
      return inner(b);
    };
  };
  for (const applies of [true, false]) {
    it(`${applies ? "applied" : "not applied"}: the user's newer intent queued behind it still ends as the final state, with no conflict`, async () => {
      loseFirst(applies);
      const p = await page(srv);
      const first = p.store.set({ paths: [names[0]!], viewed: true }); // its answer is lost
      const second = p.store.set({ paths: [names[0]!], viewed: false }); // the user's NEWEST action
      await first;
      await second;
      expect(srv.viewedOnServer(0)).toBe(false); // the final state is the newest intent
      expect(p.conflicts).toEqual([]);
      expect(queue()).toEqual({});
    });
  }
  it("a newer intent that is the same as the lost one is sent as well: the server ends with it either way", async () => {
    loseFirst(false);
    const p = await page(srv);
    const first = p.store.set({ paths: [names[0]!], viewed: true });
    const second = p.store.set({ paths: [names[0]!], viewed: true });
    await Promise.all([first, second]);
    expect(srv.viewedOnServer(0)).toBe(true);
    expect(p.conflicts).toEqual([]);
  });
  it("if ANOTHER writer wrote the change in the meantime the next intent is not rebased: visible conflict, no overwrite", async () => {
    const inner = holder.call!;
    let first = true;
    holder.call = async (b) => {
      if (first) {
        first = false;
        await srv.post({ paths: [names[0]!], viewed: true }); // someone else (version 1)...
        await srv.post({ paths: [names[0]!], viewed: false }); // ...and again (version 2): neither base nor base + 1
        throw { status: 0, error: "network" };
      }
      return inner(b);
    };
    const p = await page(srv);
    const a = p.store.set({ paths: [names[0]!], viewed: true });
    const b = p.store.set({ paths: [names[0]!], viewed: false });
    await Promise.all([a, b]);
    expect(p.conflicts).toEqual([[names[0]]]);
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
    return entry;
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
  it("...and when the in-flight mark never arrived, the server already has what the queued unmark says: nothing to replay, nothing lost, nothing stuck", async () => {
    const entry = await dyingPage(false);
    expect(entry.base).toBe(1);
    const N = await page(srv);
    expect(await N.store.resume(N.state)).toBe(true);
    expect(N.conflicts).toEqual([]);
    expect(srv.viewedOnServer(0)).toBe(false);
    expect(queue()).toEqual({});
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
