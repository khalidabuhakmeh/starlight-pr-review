// @vitest-environment jsdom
// Viewed toggles are durable and ordered: queued or unconfirmed intents survive dispose / pagehide / navigation / bfcache, are replayed on the
// next load with their original base version and id, and an unconfirmed toggle is never cached or shown as saved.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, flush, PAGE, hunk, P, state, stubs } from "./_harness.js";
import { CACHE_KEY } from "../src/client/state-cache.js";
import type { ApiState } from "../src/shared/api.js";

const keep = vi.fn((..._a: unknown[]) => true);
vi.mock("../src/client/api.js", () => ({
  api: new Proxy({}, { get: (_t, k: string) => (api as any)[k] }),
  viewedKeepalive: (...a: unknown[]) => (keep as any)(...a),
  isMock: () => false,
  bootstrap: async () => ({ secret: "s", prefix: "/__pr-review" }),
}));
const { Drawer } = await import("../src/client/drawer.js");
const { ViewedStore } = await import("../src/client/viewed.js");
const { goToSection } = await import("../src/client/nav.js");

const QUEUE = "pr-review:viewed-queue";
const fp = (i: number) => `h${i}`.padEnd(20, "0");
const bound = (head = "h", binding = "o/r#7"): ApiState => ({ ...state(head), binding, viewedEpoch: 7, viewedVersions: {} }) as ApiState;
/** The queue as one group per (binding, head): `queue()` is the first group (null when the file is gone), `groups()` all of them. */
const groups = (): Array<{ binding: string | null; head: string; items: Record<string, { v: boolean; base: number; epoch: number; id: string }> }> => JSON.parse(sessionStorage.getItem(QUEUE) ?? "null")?.groups ?? [];
const queue = () => groups()[0] ?? null;
let drawer: InstanceType<typeof Drawer> | undefined;
const mount = async () => {
  history.replaceState(null, "", "/x/page/");
  document.body.innerHTML = PAGE;
  api.status.mockResolvedValue({ enabled: true });
  api.state.mockResolvedValue(bound());
  drawer = new Drawer();
  document.body.append(drawer.host);
  void drawer.load();
  await flush();
  return drawer;
};
beforeEach(() => { stubs(); keep.mockReset(); keep.mockReturnValue(true); });
afterEach(() => { drawer?.destroy(); drawer = undefined; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

/** An in-flight request we control, so later toggles stay queued behind it. */
const hold = () => {
  let release!: (v: unknown) => void;
  let fail!: (e: unknown) => void;
  api.viewed.mockImplementationOnce(() => new Promise((r, j) => ((release = r), (fail = j))));
  return { ok: () => release({ files: [], progress: { viewed: 1, total: 4 } }), fail: (e: unknown = { status: 500, error: "boom" }) => fail(e) };
};
const sent = () => keep.mock.calls.map((c) => c[0] as { fingerprints?: string[]; paths?: string[]; viewed: boolean; cas: Record<string, { base: number; epoch: number; id: string }> });
const setup = (blocked: string | null = null, s = bound()) => ({ s, store: new ViewedStore(() => s, () => blocked) });

describe("compare-and-set data and the durable queue", () => {
  it("every intent carries its compare-and-set data: the version it is based on, the epoch, and a unique id", () => {
    const a = setup();
    void a.store.set({ fingerprints: [fp(0)], viewed: true });
    const b = setup();
    void b.store.set({ fingerprints: [fp(0)], viewed: true });
    const c1 = api.viewed.mock.calls[0]![0].cas[`f:${fp(0)}`];
    const c2 = api.viewed.mock.calls[1]![0].cas[`f:${fp(0)}`];
    expect(c1).toMatchObject({ base: 0, epoch: 7 });
    expect(c1.id).not.toBe(c2.id);
    expect(c1.id).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
  });
  it("a state without versions (mock mode) sends no cas: the request is unconditional", () => {
    const s = state();
    const store = new ViewedStore(() => s, () => null);
    void store.set({ fingerprints: [fp(0)], viewed: true });
    expect(api.viewed.mock.calls[0]![0].cas).toBeUndefined();
  });
  it("unconfirmed intents (in flight and queued) are persisted with binding and head, and removed once the server confirms", async () => {
    const { store } = setup();
    const h = hold();
    void store.set({ fingerprints: [fp(0)], viewed: true });
    void store.set({ fingerprints: [fp(1)], viewed: true });
    expect(queue()).toMatchObject({ binding: "o/r#7", head: "h" });
    expect(Object.keys(queue().items).sort()).toEqual([`f:${fp(0)}`, `f:${fp(1)}`]);
    api.viewed.mockImplementation(async () => ({ files: [], progress: { viewed: 2, total: 4 } }));
    h.ok();
    await flush();
    expect(queue()).toBeNull();
  });
  it("a failed request rolls back its intents and drops them from the queue", async () => {
    const { store, s } = setup();
    api.viewed.mockRejectedValueOnce({ status: 500, error: "boom" });
    const errs: string[] = [];
    store.onError = (m) => errs.push(m);
    await store.set({ fingerprints: [fp(0)], viewed: true });
    expect(queue()).toBeNull();
    expect(s.files[0]!.hunks[0]!.viewed).toBe(false);
    expect(errs[0]).toMatch(/boom/);
  });
});

describe("flush: best effort, never gives anything up", () => {
  it("sends every unconfirmed intent (in flight too) with its key, and keeps the queue", () => {
    const { store } = setup();
    hold();
    void store.set({ fingerprints: [fp(0)], viewed: true });
    void store.set({ fingerprints: [fp(1)], viewed: true });
    void store.set({ fingerprints: [fp(2)], viewed: false });
    store.flush();
    const calls = sent();
    expect(calls.map((c) => [c.viewed, c.fingerprints])).toEqual([[true, [fp(0), fp(1)]], [false, [fp(2)]]].filter((x) => x[1] !== undefined) as any);
    expect(Object.keys(calls[0]!.cas)).toEqual([`f:${fp(0)}`, `f:${fp(1)}`]);
    expect(Object.keys(queue().items)).toHaveLength(3);
  });
  it("dispose() flushes; nothing is sent twice by repeated flushes (pagehide + dispose + navigation)", () => {
    const { store } = setup();
    hold();
    void store.set({ fingerprints: [fp(0)], viewed: true });
    void store.set({ fingerprints: [fp(1)], viewed: true });
    store.flush();
    store.flush();
    store.dispose();
    expect(keep).toHaveBeenCalledTimes(1);
    expect(queue()).not.toBeNull();
  });
  it("an unmark queued behind an in-flight mark of the same change is flushed based on the version the mark will create", () => {
    const { store } = setup();
    hold();
    void store.set({ fingerprints: [fp(0)], viewed: true });
    const mark = api.viewed.mock.calls[0]![0].cas[`f:${fp(0)}`];
    void store.set({ fingerprints: [fp(0)], viewed: false });
    store.flush();
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toMatchObject({ viewed: false });
    expect(sent()[0]!.cas[`f:${fp(0)}`]).toMatchObject({ base: mark.base + 1, epoch: 7 });
    expect(sent()[0]!.cas[`f:${fp(0)}`]!.id).not.toBe(mark.id);
  });
  it("pagehide while the page cannot send yet (bootstrap pending): the intent is kept, and the next load sends it", async () => {
    const { store } = setup();
    hold();
    void store.set({ fingerprints: [fp(0)], viewed: true });
    void store.set({ fingerprints: [fp(1)], viewed: true });
    keep.mockReturnValue(false); // viewedKeepalive: not bootstrapped
    store.flush();
    store.dispose();
    expect(queue()!.items[`f:${fp(1)}`]).toMatchObject({ v: true });
    const orig = queue()!.items[`f:${fp(1)}`];
    // next page
    api.viewed.mockReset();
    api.viewed.mockImplementation(async (b: any) => ({ files: [], progress: { viewed: 2, total: 4 } }));
    const next = setup();
    expect(await next.store.resume(next.s)).toBe(true);
    const bodies = api.viewed.mock.calls.map((c) => c[0]);
    expect(bodies.some((b: any) => b.fingerprints?.includes(fp(1)) && b.cas[`f:${fp(1)}`].id === orig.id && b.cas[`f:${fp(1)}`].base === orig.base)).toBe(true); // original base and id: the server recognises a replay
    expect(queue()).toBeNull();
    expect(next.s.files[0]!.hunks[1]!.viewed).toBe(true);
  });
  it("a gate that is closed sends nothing, and keeps the queue", () => {
    const { store } = setup();
    hold();
    void store.set({ fingerprints: [fp(0)], viewed: true });
    void store.set({ fingerprints: [fp(1)], viewed: true });
    const closed = new ViewedStore(() => bound(), () => "closed");
    closed.flush();
    expect(keep).not.toHaveBeenCalled();
    expect(queue()).not.toBeNull();
  });
  it("an oversized queue stays under the keepalive byte budget; the remainder stays queued and the next page sends it", async () => {
    const files = Array.from({ length: 700 }, (_, i) => ({ path: `src/content/docs/section/long-file-name-number-${i}.md`, status: "modified", additions: 1, deletions: 0, isPage: true, url: `/s/${i}/`, diffUrl: "x", viewed: false, githubViewed: null, title: "t", hunks: [hunk(0, { fingerprint: `fp${i}`.padEnd(40, "x") })] }));
    const s = { ...bound(), files, progress: { viewed: 0, total: 700 } } as unknown as ApiState;
    const store = new ViewedStore(() => s, () => null);
    hold();
    for (const f of files) void store.set({ paths: [f.path], viewed: true });
    store.flush();
    const bodies = sent();
    const sizes = bodies.map((b) => JSON.stringify(b).length);
    expect(bodies.length).toBeGreaterThan(1);
    expect(Math.max(...sizes)).toBeLessThan(20_000);
    expect(sizes.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(60_000);
    const sentUnits = bodies.reduce((n, b) => n + (b.paths?.length ?? 0), 0);
    expect(sentUnits).toBeLessThan(700); // not everything fit
    expect(Object.keys(queue().items)).toHaveLength(700); // nothing was given up
    // a second flush in the same page does not exceed the shared budget either
    const before = keep.mock.calls.length;
    store.flush();
    expect(keep.mock.calls.length).toBe(before);
    // the next page replays the whole queue, in budget-sized normal requests
    store.dispose();
    api.viewed.mockReset();
    api.viewed.mockImplementation(async () => ({ files: [], progress: { viewed: 0, total: 700 } }));
    const s2 = { ...bound(), files: files.map((f) => ({ ...f, hunks: f.hunks.map((h) => ({ ...h, viewed: false })), viewed: false })), progress: { viewed: 0, total: 700 } } as unknown as ApiState;
    const next = new ViewedStore(() => s2, () => null);
    await next.resume(s2);
    expect(api.viewed.mock.calls.reduce((n, c) => n + (c[0].paths?.length ?? 0), 0)).toBe(700);
  });
});

const bigState = (names: string[]) => {
  const files = names.map((path, i) => ({ path, status: "modified", additions: 1, deletions: 0, isPage: true, url: `/s/${i}/`, diffUrl: "x", viewed: false, githubViewed: null, title: "t", hunks: [hunk(0, { fingerprint: `fp${i}`.padEnd(40, "x") })] }));
  return { ...bound(), files, progress: { viewed: 0, total: names.length } } as unknown as ApiState;
};
const utf8Len = (o: unknown) => new TextEncoder().encode(JSON.stringify(o)).length;

describe("keepalive budget is measured in encoded bytes and enforced before sending", () => {
  it("non-ASCII paths near the limit: every body and the total stay under budget in UTF-8 bytes", () => {
    const s = bigState(Array.from({ length: 400 }, (_, i) => `docs/日本語/ドキュメント/ガイド-${i}-あいうえお.md`));
    const store = new ViewedStore(() => s, () => null);
    hold();
    for (const f of s.files) void store.set({ paths: [f.path], viewed: true });
    store.flush();
    const bodies = sent();
    expect(bodies.length).toBeGreaterThan(0);
    const sizes = bodies.map(utf8Len);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(16_000);
    expect(sizes.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(60_000);
    expect(Object.keys(queue()!.items)).toHaveLength(400); // nothing given up
  });
  it("an entry too big for any body is not sent by keepalive and stays queued (unmarked); the rest is sent", () => {
    const s = bigState(["docs/a.md", "x".repeat(20_000) + ".md", "docs/c.md"]);
    const store = new ViewedStore(() => s, () => null);
    hold();
    for (const f of s.files) void store.set({ paths: [f.path], viewed: true });
    store.flush();
    const all = sent().flatMap((b) => b.paths ?? []);
    expect(all).toContain("docs/c.md");
    expect(all.some((p) => p.startsWith("xxxx"))).toBe(false);
    expect(Object.keys(queue()!.items)).toHaveLength(3);
    keep.mockClear();
    store.flush(); // nothing new to send: the oversized entry is simply left for the next page
    expect(keep).not.toHaveBeenCalled();
  });
  it("a rejected keepalive (later rejection) leaves the intents retryable; a synchronous throw too", () => {
    const { store } = setup();
    hold();
    void store.set({ fingerprints: [fp(0)], viewed: true });
    void store.set({ fingerprints: [fp(1)], viewed: true });
    keep.mockImplementationOnce(() => { throw new TypeError("blocked"); });
    store.flush();
    expect(keep).toHaveBeenCalledTimes(1);
    keep.mockClear();
    let fail: (() => void) | undefined;
    keep.mockImplementationOnce((_b: unknown, onFail?: unknown) => { fail = onFail as () => void; return true; });
    store.flush(); // retried after the throw
    expect(keep).toHaveBeenCalledTimes(1);
    store.flush(); // marked sent now: nothing again
    expect(keep).toHaveBeenCalledTimes(1);
    fail!(); // the browser rejected it
    store.flush(); // retried
    expect(keep).toHaveBeenCalledTimes(2);
  });
});

describe("one queue shared by the pages of a tab", () => {
  it("a restored older page persisting later does not overwrite or clear what a newer page queued; the next load replays both once", async () => {
    // page A (will be bfcached) and page B, same review
    const A = setup();
    const B = setup();
    const hA = hold(); // A: first toggle in flight
    void A.store.set({ fingerprints: [fp(0)], viewed: true });
    hold(); // B: its toggle stays unconfirmed; its keepalive fails too
    keep.mockReturnValue(false);
    void B.store.set({ fingerprints: [fp(1)], viewed: true });
    B.store.flush();
    B.store.dispose(); // B is discarded
    expect(Object.keys(queue()!.items).sort()).toEqual([`f:${fp(0)}`, `f:${fp(1)}`]);
    // back to A: it toggles another unit and persists (and then its own request is confirmed)
    api.viewed.mockImplementation(async () => ({ files: [], progress: { viewed: 1, total: 4 } }));
    void A.store.set({ fingerprints: [fp(2)], viewed: true });
    hA.ok();
    await flush();
    const left = Object.keys(queue()?.items ?? {}).sort();
    expect(left).toContain(`f:${fp(1)}`); // B's intent survived A's persists and A's confirmations
    expect(left).not.toContain(`f:${fp(2)}`); // A's own, confirmed, were removed
    // next load replays B's intent exactly once
    api.viewed.mockReset();
    api.viewed.mockImplementation(async () => ({ files: [], progress: { viewed: 2, total: 4 } }));
    const N = setup();
    expect(await N.store.resume(N.s)).toBe(true);
    const sentFps = api.viewed.mock.calls.flatMap((c) => c[0].fingerprints ?? []);
    expect(sentFps.filter((x: string) => x === fp(1))).toHaveLength(1);
    expect(N.s.files[0]!.hunks[1]!.viewed).toBe(true);
    expect(queue()).toBeNull();
  });
  it("both unconfirmed intents (A's and B's) stay queued while neither is confirmed, and both are replayed on the next load", async () => {
    const A = setup();
    const B = setup();
    keep.mockReturnValue(false);
    api.viewed.mockImplementation(() => new Promise(() => {})); // nothing is ever confirmed
    void A.store.set({ fingerprints: [fp(0)], viewed: true });
    void B.store.set({ fingerprints: [fp(1)], viewed: true });
    void A.store.set({ fingerprints: [fp(2)], viewed: true }); // A persists again, after B
    expect(Object.keys(queue()!.items).sort()).toEqual([`f:${fp(0)}`, `f:${fp(1)}`, `f:${fp(2)}`]);
    api.viewed.mockReset();
    api.viewed.mockImplementation(async () => ({ files: [], progress: { viewed: 3, total: 4 } }));
    const N = setup();
    await N.store.resume(N.s);
    const sentFps = api.viewed.mock.calls.flatMap((c) => c[0].fingerprints ?? []).sort();
    expect(sentFps).toEqual([fp(0), fp(1), fp(2)]);
    expect(N.s.files[0]!.hunks.slice(0, 3).every((h) => h.viewed)).toBe(true);
  });
  it("a rollback removes only its own entry, not another page's entry for the same unit", async () => {
    const A = setup();
    const B = setup();
    keep.mockReturnValue(false);
    api.viewed.mockRejectedValueOnce({ status: 500, error: "boom" });
    const failing = A.store.set({ fingerprints: [fp(0)], viewed: true });
    api.viewed.mockImplementation(() => new Promise(() => {}));
    void B.store.set({ fingerprints: [fp(0)], viewed: true }); // B: its own intent for the same unit
    const bId = api.viewed.mock.calls[1]![0].cas[`f:${fp(0)}`].id;
    await failing; // A's request fails and is rolled back
    expect(queue()!.items[`f:${fp(0)}`]!.id).toBe(bId);
  });
});

describe("resume: replay on the next page load", () => {
  const leave = (head = "h", binding = "o/r#7") => {
    const a = setup(null, bound(head, binding));
    hold();
    void a.store.set({ fingerprints: [fp(0)], viewed: true });
    void a.store.set({ fingerprints: [fp(1)], viewed: true });
    a.store.dispose();
  };
  it("replays with the original keys and the same binding, applies optimistically, and clears the queue on confirmation", async () => {
    leave();
    const stored = queue().items[`f:${fp(1)}`];
    api.viewed.mockReset();
    api.viewed.mockImplementation(async () => ({ files: [], progress: { viewed: 2, total: 4 } }));
    const n = setup();
    const done = n.store.resume(n.s);
    expect(n.s.files[0]!.hunks[1]!.viewed).toBe(true);
    expect(await done).toBe(true);
    const b = api.viewed.mock.calls[0]![0];
    expect(b.cas[`f:${fp(1)}`]).toMatchObject({ id: stored.id, base: stored.base, epoch: stored.epoch }); // original base, epoch and id
    expect(queue()).toBeNull();
  });
  it("a queue of another review stays exactly as it is: nothing of it is sent from here, no notice", async () => {
    leave("h", "o/r#7");
    const before = sessionStorage.getItem(QUEUE);
    api.viewed.mockReset();
    const n = setup(null, bound("h", "o/r#9"));
    const errs: string[] = [];
    n.store.onError = (m) => errs.push(m);
    expect(await n.store.resume(n.s)).toBe("none");
    expect(api.viewed).not.toHaveBeenCalled();
    expect(errs).toEqual([]);
    expect(sessionStorage.getItem(QUEUE)).toBe(before);
    expect(n.s.files[0]!.hunks.every((h) => !h.viewed)).toBe(true);
  });
  it("a moved head (same review) drops those intents, which could only ever 409, and shows the existing PR-updated flow", async () => {
    leave("h", "o/r#7");
    api.viewed.mockReset();
    const n = setup(null, bound("newhead", "o/r#7"));
    const stale = vi.fn();
    n.store.onStale = stale;
    expect(await n.store.resume(n.s)).toBe(false);
    expect(api.viewed).not.toHaveBeenCalled();
    expect(stale).toHaveBeenCalledWith({ indexedHead: "h", prHead: "newhead" });
    expect(queue()).toBeNull();
  });
  it("the server's 409 pr-updated on a replay drops the intents and raises the PR-updated flow", async () => {
    leave();
    api.viewed.mockReset();
    api.viewed.mockRejectedValue({ status: 409, error: "x", details: { reason: "pr-updated", indexedHead: "h", prHead: "n" } });
    const n = setup();
    const stale = vi.fn();
    n.store.onStale = stale;
    await n.store.resume(n.s);
    expect(stale).toHaveBeenCalledWith({ indexedHead: "h", prHead: "n" });
    expect(queue()).toBeNull();
    expect(n.s.files[0]!.hunks.every((h) => !h.viewed)).toBe(true);
  });
  it("an intent is replayed even when the fresh state already shows its value (it may be the correction that cancels an earlier request); a change that is gone is not", async () => {
    leave();
    api.viewed.mockReset();
    const fresh = bound();
    fresh.files[0]!.hunks[0]!.viewed = true; // the first request got through
    fresh.files[0]!.hunks = fresh.files[0]!.hunks.filter((h) => h.fingerprint !== fp(1)); // fp(1) no longer exists in this PR
    const n = new ViewedStore(() => fresh, () => null);
    api.viewed.mockImplementation(async () => ({ files: [], progress: { viewed: 2, total: 4 } }));
    await n.resume(fresh);
    const sentFps = api.viewed.mock.calls.flatMap((c) => c[0].fingerprints ?? []);
    expect(sentFps).toEqual([fp(0)]);
  });
  it("a queued intent that waits behind an in-flight request is stored and sent with `supersedes` = that request's id", async () => {
    const { store } = setup();
    hold();
    void store.set({ fingerprints: [fp(0)], viewed: true });
    const inflightId = api.viewed.mock.calls[0]![0].cas[`f:${fp(0)}`].id;
    void store.set({ fingerprints: [fp(0)], viewed: false });
    expect(queue()!.items[`f:${fp(0)}`]).toMatchObject({ v: false, base: 1, supersedes: [inflightId] });
    store.flush();
    expect(sent()[0]!.cas[`f:${fp(0)}`]).toMatchObject({ base: 1, supersedes: [inflightId] });
    // the next page replays it with the same supersedes
    api.viewed.mockReset();
    api.viewed.mockImplementation(async () => ({ files: [], progress: { viewed: 0, total: 4 } }));
    const n = setup();
    await n.store.resume(n.s);
    expect(api.viewed.mock.calls[0]![0].cas[`f:${fp(0)}`]).toMatchObject({ base: 1, supersedes: [inflightId] });
  });
});

describe("confirmedView", () => {
  it("shows only what the server has: in-flight and queued flips are shown as before", () => {
    const { s, store } = setup();
    hold();
    void store.set({ fingerprints: [fp(0)], viewed: true });
    void store.set({ fingerprints: [fp(1)], viewed: true });
    const c = store.confirmedView(s);
    expect(c.files[0]!.hunks.map((h) => h.viewed)).toEqual([false, false, false, false]);
    expect(c.progress.viewed).toBe(0);
    expect(s.files[0]!.hunks[1]!.viewed).toBe(true);
  });
});

describe("the drawer", () => {
  const stateOf = () => (drawer as any).state as ApiState;
  it("pagehide flushes (keepalive), keeps the queue, and caches only confirmed viewed state", async () => {
    const d = await mount();
    hold();
    void d.viewed.set({ fingerprints: [fp(0)], viewed: true });
    void d.viewed.set({ fingerprints: [fp(1)], viewed: true });
    window.dispatchEvent(new Event("pagehide"));
    expect(sent().some((b) => b.fingerprints?.includes(fp(1)))).toBe(true);
    expect(queue()).not.toBeNull();
    const cached = JSON.parse(sessionStorage.getItem(CACHE_KEY)!);
    expect((cached.state ?? cached).files[0].hunks.map((h: any) => h.viewed)).toEqual([false, false, false, false]);
  });
  it("destroy() flushes too", async () => {
    const d = await mount();
    hold();
    void d.viewed.set({ fingerprints: [fp(0)], viewed: true });
    void d.viewed.set({ fingerprints: [fp(3)], viewed: true });
    d.destroy();
    drawer = undefined;
    expect(sent().some((b) => b.fingerprints?.includes(fp(3)))).toBe(true);
  });
  it("navigating to another page flushes first (nav.ts)", async () => {
    const d = await mount();
    hold();
    void d.viewed.set({ fingerprints: [fp(0)], viewed: true });
    void d.viewed.set({ fingerprints: [fp(2)], viewed: true });
    const assign = vi.fn(() => expect(sent().some((b) => b.fingerprints?.includes(fp(2)))).toBe(true)); // already flushed when we leave
    vi.stubGlobal("location", { ...window.location, assign, pathname: "/x/page/" });
    await goToSection("/other/page/", null);
    expect(assign).toHaveBeenCalledWith("/other/page/");
  });
  it("a fresh load replays what the previous page left, then revalidates /state", async () => {
    const a = setup();
    hold();
    void a.store.set({ fingerprints: [fp(0)], viewed: true });
    void a.store.set({ fingerprints: [fp(1)], viewed: true });
    a.store.dispose();
    api.viewed.mockReset();
    api.viewed.mockImplementation(async () => ({ files: [], progress: { viewed: 2, total: 4 } }));
    await mount();
    await flush();
    expect(api.viewed.mock.calls.flatMap((c) => c[0].fingerprints ?? [])).toContain(fp(1));
    expect(api.state.mock.calls.length).toBeGreaterThanOrEqual(2); // load + revalidation after the replay
    void P;
  });
  const restore = () => {
    const e = new Event("pageshow");
    Object.defineProperty(e, "persisted", { value: true });
    window.dispatchEvent(e);
  };
  it("a conflict answer shows a message and revalidates /state", async () => {
    const d = await mount();
    api.viewed.mockResolvedValueOnce({ files: [{ path: P, viewed: false, githubViewed: null, conflict: true }], progress: { viewed: 0, total: 4 } });
    const before = api.state.mock.calls.length;
    const flash = vi.spyOn(d as any, "flash");
    expect(await d.viewed.set({ fingerprints: [fp(0)], viewed: true })).toBe(false);
    await flush();
    expect(api.state.mock.calls.length).toBeGreaterThan(before);
    expect(flash).toHaveBeenCalledWith(expect.stringMatching(/not saved/), "err");
    expect(queue()).toBeNull();
  });
  it("bfcache restore, success: unconfirmed intents are re-sent through the normal path, then /state is revalidated", async () => {
    const d = await mount();
    const h = hold();
    void d.viewed.set({ fingerprints: [fp(0)], viewed: true });
    void d.viewed.set({ fingerprints: [fp(1)], viewed: true });
    api.viewed.mockImplementation(async () => ({ files: [], progress: { viewed: 2, total: 4 } }));
    const before = api.state.mock.calls.length;
    restore();
    h.ok();
    await flush();
    expect(api.viewed.mock.calls.flatMap((c) => c[0].fingerprints ?? [])).toContain(fp(1));
    expect(api.state.mock.calls.length).toBeGreaterThan(before);
    expect(queue()).toBeNull();
  });
  it("bfcache restore, failure: the optimistic toggle is rolled back with an error, then /state decides", async () => {
    const d = await mount();
    const h = hold();
    void d.viewed.set({ fingerprints: [fp(0)], viewed: true });
    void d.viewed.set({ fingerprints: [fp(1)], viewed: true });
    api.viewed.mockRejectedValue({ status: 500, error: "boom" });
    const before = api.state.mock.calls.length;
    restore();
    h.fail(); // the request that was in flight when the page was frozen
    await flush();
    expect(stateOf().files[0]!.hunks.map((x) => x.viewed)).toEqual([false, false, false, false]);
    expect(queue()).toBeNull();
    expect(api.state.mock.calls.length).toBeGreaterThan(before);
  });
});
