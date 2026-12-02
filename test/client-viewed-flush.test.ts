// @vitest-environment jsdom
// Queued Viewed toggles survive the page going away (dispose, pagehide, navigation), and an unsaved toggle is never cached as saved.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, flush, PAGE, P, state, stubs } from "./_harness.js";
import { CACHE_KEY } from "../src/client/state-cache.js";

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

const fp = (i: number) => `h${i}`.padEnd(20, "0");
let drawer: InstanceType<typeof Drawer> | undefined;
const mount = async () => {
  history.replaceState(null, "", "/x/page/");
  document.body.innerHTML = PAGE;
  api.status.mockResolvedValue({ enabled: true });
  api.state.mockResolvedValue(state());
  drawer = new Drawer();
  document.body.append(drawer.host);
  void drawer.load();
  await flush();
  return drawer;
};
beforeEach(() => { stubs(); keep.mockClear(); });
afterEach(() => { drawer?.destroy(); drawer = undefined; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

/** An in-flight request that we control, so later toggles stay queued behind it. */
const hold = () => {
  let release!: (v: unknown) => void;
  api.viewed.mockImplementationOnce(() => new Promise((r) => (release = r)));
  return () => release({ files: [], progress: { viewed: 1, total: 4 } });
};
const stateOf = () => (drawer as any).state;

describe("ViewedStore: queued toggles are flushed when the page goes away", () => {
  const setup = (blocked: string | null = null) => {
    const s = state();
    const store = new ViewedStore(() => s, () => blocked);
    return { s, store };
  };
  it("the first toggle goes out at once; later ones queue behind it and are NOT sent while it is in flight", async () => {
    const { store } = setup();
    hold();
    void store.set({ fingerprints: [fp(0)], viewed: true });
    expect(api.viewed).toHaveBeenCalledTimes(1);
    void store.set({ fingerprints: [fp(1)], viewed: true });
    void store.set({ fingerprints: [fp(2)], viewed: true });
    await flush();
    expect(api.viewed).toHaveBeenCalledTimes(1);
    expect(keep).not.toHaveBeenCalled();
  });
  it("dispose() sends the queue as one keepalive request, once", async () => {
    const { store } = setup();
    hold();
    void store.set({ fingerprints: [fp(0)], viewed: true });
    void store.set({ fingerprints: [fp(1)], viewed: true });
    void store.set({ fingerprints: [fp(2)], viewed: true });
    store.dispose();
    expect(keep).toHaveBeenCalledTimes(1);
    expect(keep).toHaveBeenCalledWith({ fingerprints: [fp(1), fp(2)], viewed: true });
    store.dispose();
    expect(keep).toHaveBeenCalledTimes(1);
  });
  it("marks and unmarks are separate requests; last intent per unit wins", async () => {
    const { store } = setup();
    hold();
    void store.set({ fingerprints: [fp(0)], viewed: true });
    void store.set({ fingerprints: [fp(1)], viewed: true });
    void store.set({ fingerprints: [fp(2)], viewed: true });
    void store.set({ fingerprints: [fp(1)], viewed: false }); // toggled back while queued
    store.flush();
    expect(keep.mock.calls.map((c) => c[0])).toEqual([{ fingerprints: [fp(2)], viewed: true }]); // fp1 is back to what the server has: nothing to send
  });
  it("an unmark queued behind an in-flight mark of the same change IS flushed (the server will have the mark by then)", async () => {
    const { store } = setup();
    hold();
    void store.set({ fingerprints: [fp(0)], viewed: true }); // in flight
    void store.set({ fingerprints: [fp(0)], viewed: false }); // queued
    store.flush();
    expect(keep.mock.calls.map((c) => c[0])).toEqual([{ fingerprints: [fp(0)], viewed: false }]);
  });
  it("nothing is flushed when the write gate is closed or nothing is queued", async () => {
    const closed = setup("gate closed");
    closed.store.flush();
    const idle = setup();
    idle.store.flush();
    expect(keep).not.toHaveBeenCalled();
  });
  it("confirmedView shows only what the server has: in-flight and queued flips are shown as before", async () => {
    const { s, store } = setup();
    hold();
    void store.set({ fingerprints: [fp(0)], viewed: true }); // in flight
    void store.set({ fingerprints: [fp(1)], viewed: true }); // queued
    expect(s.files[0]!.hunks[0]!.viewed).toBe(true);
    const c = store.confirmedView(s);
    expect(c.files[0]!.hunks.map((h) => h.viewed)).toEqual([false, false, false, false]);
    expect(c.files[0]!.viewed).toBe(false);
    expect(c.progress.viewed).toBe(0);
    expect(s.files[0]!.hunks[1]!.viewed).toBe(true); // the live state is untouched
  });
});

describe("the drawer", () => {
  it("pagehide flushes the queue (keepalive) and caches only confirmed viewed state", async () => {
    const d = await mount();
    const done = hold();
    void d.viewed.set({ fingerprints: [fp(0)], viewed: true });
    void d.viewed.set({ fingerprints: [fp(1)], viewed: true });
    expect(stateOf().files[0].hunks[1].viewed).toBe(true);
    window.dispatchEvent(new Event("pagehide"));
    expect(keep).toHaveBeenCalledWith({ fingerprints: [fp(1)], viewed: true });
    const cached = JSON.parse(sessionStorage.getItem(CACHE_KEY)!);
    const st = cached.state ?? cached;
    expect(st.files[0].hunks.map((h: any) => h.viewed)).toEqual([false, false, false, false]);
    done();
  });
  it("destroy() flushes the queue too", async () => {
    const d = await mount();
    hold();
    void d.viewed.set({ fingerprints: [fp(0)], viewed: true });
    void d.viewed.set({ fingerprints: [fp(3)], viewed: true });
    d.destroy();
    drawer = undefined;
    expect(keep).toHaveBeenCalledWith({ fingerprints: [fp(3)], viewed: true });
  });
  it("navigating to another page flushes the queue first", async () => {
    const d = await mount();
    hold();
    void d.viewed.set({ fingerprints: [fp(0)], viewed: true });
    void d.viewed.set({ fingerprints: [fp(2)], viewed: true });
    const assign = vi.fn(() => expect(keep).toHaveBeenCalledWith({ fingerprints: [fp(2)], viewed: true })); // flushed BEFORE leaving
    vi.stubGlobal("location", { ...window.location, assign, pathname: "/x/page/" });
    await goToSection("/other/page/", null);
    expect(assign).toHaveBeenCalledWith("/other/page/");
    void P;
  });
});
