// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiState } from "../src/shared/api.js";
import { Anchor } from "../src/client/nav.js";
import { prefetchPages, clearPrefetch } from "../src/client/prefetch.js";
import { CACHE_KEY, clearCache, loadCache, reconcile, saveCache, stateKey } from "../src/client/state-cache.js";
import { DIR_KEY, directionBetween, ensureVtStyle, readDirection, removeVtStyle, restoreScrollRestoration, SR_KEY, setDirection, VT_CSS, VT_HEAD_SCRIPT, VT_NAMES } from "../src/client/vt.js";

describe("direction bookkeeping", () => {
  it("round-trips and expires", () => {
    setDirection("forward", sessionStorage, 1000);
    expect(readDirection(sessionStorage, 2000)).toBe("forward");
    expect(readDirection(sessionStorage, 1000 + 16000)).toBeNull(); // stale
    setDirection(null);
    expect(sessionStorage.getItem(DIR_KEY)).toBeNull();
    sessionStorage.setItem(DIR_KEY, "garbage");
    expect(readDirection()).toBeNull();
  });
  it("forward when the target is later in GitHub order, else backward", () => {
    const files = [
      { path: "a", url: "/a/", hunks: [{ index: 0 }, { index: 1 }] },
      { path: "b", url: "/b/", hunks: [{ index: 0 }] },
    ];
    expect(directionBetween(files, { path: "a", hunkIndex: 0 }, "/a/", { path: "b", hunkIndex: 0 })).toBe("forward");
    expect(directionBetween(files, { path: "b", hunkIndex: 0 }, "/b/", { path: "a", hunkIndex: 1 })).toBe("backward");
    expect(directionBetween(files, { path: "a", hunkIndex: 0 }, "/a/", { path: "a", hunkIndex: 1 })).toBe("forward");
    expect(directionBetween(files, null, "/b", { path: "a", hunkIndex: 0 })).toBe("backward"); // from the current page
    expect(directionBetween(files, null, "/zzz/", { path: "a", hunkIndex: 0 })).toBe("forward");
  });
});

describe("injected style and script text", () => {
  it("opts in with @view-transition, has no secret, names only the page chrome, and honours reduced motion", () => {
    expect(VT_CSS).toContain("@view-transition{navigation:auto}");
    expect(VT_CSS).toContain("prefers-reduced-motion:reduce");
    expect(VT_CSS).toContain("active-view-transition-type(forward)");
    expect(VT_CSS).toContain("active-view-transition-type(backward)");
    expect(Object.keys(VT_NAMES).sort()).toEqual(["pr-drawer", "pr-header", "pr-main", "pr-sidebar-l", "pr-sidebar-r"]);
    for (const text of [VT_CSS, VT_HEAD_SCRIPT]) expect(text.toLowerCase()).not.toMatch(/secret|bootstrap|x-pr-review/);
    expect(VT_HEAD_SCRIPT.length).toBeLessThan(6000); // still tiny: one sync classic script, no dependencies
    expect(() => new Function(VT_HEAD_SCRIPT)).not.toThrow();
  });
  it("ensure/remove the style idempotently", () => {
    document.head.innerHTML = "";
    ensureVtStyle();
    ensureVtStyle();
    expect(document.querySelectorAll("style[data-pr-review-vt]")).toHaveLength(1);
    expect(document.querySelector("style[data-pr-review-vt]")!.textContent).toBe(VT_CSS);
    removeVtStyle();
    expect(document.querySelectorAll("style[data-pr-review-vt]")).toHaveLength(0);
  });
});

describe("head script behaviour", () => {
  const listeners: Array<[string, EventListener]> = [];
  beforeEach(() => {
    sessionStorage.clear();
    document.head.innerHTML = "";
    document.body.innerHTML = `<header class="header"></header><div class="sidebar-pane"></div><div class="right-sidebar-container"></div><div class="main-pane">
      <p id="t" data-pr-src="x.md" data-pr-lines="12-13">hi</p></div>`;
    delete (window as any).__PR_VT__;
    const add = window.addEventListener.bind(window);
    vi.spyOn(window, "addEventListener").mockImplementation(((t: string, l: EventListener, o?: any) => {
      listeners.push([t, l]);
      return add(t, l, o);
    }) as any);
  });
  afterEach(() => {
    for (const [t, l] of listeners.splice(0)) window.removeEventListener(t, l);
    vi.restoreAllMocks();
  });
  const run = () => new Function(VT_HEAD_SCRIPT)();
  const fire = (type: string, vt: unknown) => {
    const e = new Event(type) as any;
    e.viewTransition = vt;
    window.dispatchEvent(e);
  };
  const fakeVt = () => {
    let done!: () => void;
    const types = new Set<string>();
    return { vt: { types, finished: new Promise<void>((r) => (done = r)) }, done: () => done(), types };
  };

  it("does nothing while review mode is off: no style, no listeners", () => {
    run();
    expect(document.querySelector("style[data-pr-review-vt]")).toBeNull();
    expect(listeners).toHaveLength(0);
  });

  it("with review mode on: injects the opt-in style and adds view-transition-names only during the transition", async () => {
    sessionStorage.setItem("pr-review:on", "1");
    setDirection("forward");
    run();
    expect(document.querySelector("style[data-pr-review-vt]")!.textContent).toContain("@view-transition");
    const f = fakeVt();
    fire("pageswap", f.vt);
    expect(document.querySelector<HTMLElement>(".main-pane")!.style.getPropertyValue("view-transition-name")).toBe("pr-main");
    expect(document.querySelector<HTMLElement>("header.header")!.style.getPropertyValue("view-transition-name")).toBe("pr-header");
    expect([...f.types]).toEqual(["forward"]);
    f.done();
    await f.vt.finished;
    await Promise.resolve();
    for (const sel of Object.values(VT_NAMES)) {
      const el = document.querySelector<HTMLElement>(sel);
      if (el) {
        expect(el.style.getPropertyValue("view-transition-name")).toBe("");
        expect(el.hasAttribute("style")).toBe(false); // exactly as before: no leftover empty style attribute
      }
    }
  });

  it("holds the first render until the page is parsed only while a change navigation is pending", () => {
    sessionStorage.setItem("pr-review:on", "1");
    run();
    expect(document.querySelector("link[rel=expect]")).toBeNull();
    for (const [t, l] of listeners.splice(0)) window.removeEventListener(t, l);
    document.head.innerHTML = "";
    sessionStorage.setItem("pr-review:goto", JSON.stringify({ path: "x.md", hunkIndex: 0, lo: 1, hi: 2 }));
    run();
    const link = document.querySelector("link[rel=expect]")!;
    expect(link.getAttribute("blocking")).toBe("render");
    expect(link.getAttribute("href")).toBe("#pr-review-none");
  });

  it("a pending change navigation: one authoritative scroll, manual scroll restoration, __PR_VT__ settles at finish or without a transition", async () => {
    sessionStorage.setItem("pr-review:on", "1");
    sessionStorage.setItem("pr-review:goto", JSON.stringify({ path: "x.md", hunkIndex: 0, lo: 12, hi: 13 }));
    Element.prototype.scrollIntoView = vi.fn();
    history.replaceState(null, "", "/page/#h");
    run();
    expect((history as any).scrollRestoration).toBe("manual");
    expect(location.hash).toBe(""); // dropped before anything can scroll to it
    const pending = (window as any).__PR_VT__ as Promise<void>;
    let settled = false;
    void pending.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    const f = fakeVt();
    fire("pagereveal", f.vt);
    expect((window as any).__PR_EARLY__).toBe(true);
    await Promise.resolve();
    expect(settled).toBe(false); // not before the transition is done
    f.done();
    await f.vt.finished;
    await new Promise((r) => setTimeout(r, 0));
    expect(settled).toBe(true);
  });

  it("without a view transition the pending promise settles right at pagereveal and nothing claims to have positioned the page", async () => {
    sessionStorage.setItem("pr-review:on", "1");
    sessionStorage.setItem("pr-review:goto", JSON.stringify({ path: "x.md", hunkIndex: 0, lo: 12, hi: 13 }));
    delete (window as any).__PR_EARLY__;
    run();
    let settled = false;
    void ((window as any).__PR_VT__ as Promise<void>).then(() => (settled = true));
    fire("pagereveal", null);
    await new Promise((r) => setTimeout(r, 0));
    expect(settled).toBe(true);
    expect((window as any).__PR_EARLY__).toBeUndefined();
  });

  it("scrollRestoration: saved, set to manual only for the change navigation, restored when it settles", async () => {
    sessionStorage.setItem("pr-review:on", "1");
    sessionStorage.setItem("pr-review:goto", JSON.stringify({ path: "x.md", hunkIndex: 0, lo: 12, hi: 13 }));
    history.scrollRestoration = "auto";
    run();
    expect(history.scrollRestoration).toBe("manual");
    expect(sessionStorage.getItem(SR_KEY)).toBe("auto");
    const f = fakeVt();
    fire("pagereveal", f.vt);
    f.done();
    await f.vt.finished;
    await new Promise((r) => setTimeout(r, 0));
    expect(history.scrollRestoration).toBe("auto"); // back to what the browser had
    expect(sessionStorage.getItem(SR_KEY)).toBeNull();
  });

  it("scrollRestoration: review mode off never sets manual, and repairs a value left behind", () => {
    sessionStorage.setItem("pr-review:goto", JSON.stringify({ path: "x.md", hunkIndex: 0, lo: 12, hi: 13 })); // stale request, mode off
    history.scrollRestoration = "auto";
    run();
    expect(history.scrollRestoration).toBe("auto");
    expect(sessionStorage.getItem(SR_KEY)).toBeNull();
    // a previous page left "manual" behind (e.g. the tab was closed mid-navigation): the next page outside review mode repairs it
    history.scrollRestoration = "manual";
    sessionStorage.setItem(SR_KEY, "auto");
    run();
    expect(history.scrollRestoration).toBe("auto");
    expect(sessionStorage.getItem(SR_KEY)).toBeNull();
  });

  it("restoreScrollRestoration (review mode turned off / drawer destroyed) is idempotent and ignores junk", () => {
    history.scrollRestoration = "manual";
    sessionStorage.setItem(SR_KEY, "auto");
    restoreScrollRestoration();
    restoreScrollRestoration();
    expect(history.scrollRestoration).toBe("auto");
    history.scrollRestoration = "manual";
    sessionStorage.setItem(SR_KEY, "evil");
    restoreScrollRestoration();
    expect(history.scrollRestoration).toBe("manual"); // unknown saved value: not applied
    expect(sessionStorage.getItem(SR_KEY)).toBeNull();
    history.scrollRestoration = "auto";
  });

  it("an image request positions on the <img>, not the paragraph that contains it; without an image it falls back to the block", () => {
    sessionStorage.setItem("pr-review:on", "1");
    document.body.innerHTML = `<div class="main-pane"><p id="para" data-pr-src="x.md" data-pr-lines="68-68"><img id="pic" data-pr-src="x.md" data-pr-lines="68-68"></p><p id="b2" data-pr-src="x.md" data-pr-lines="80-80">t</p></div>`;
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    sessionStorage.setItem("pr-review:goto", JSON.stringify({ path: "x.md", hunkIndex: -1, lo: 68, hi: 68, kind: "image" }));
    run();
    fire("pagereveal", fakeVt().vt);
    expect(scroll.mock.contexts[0]).toBe(document.getElementById("pic"));
    for (const [t, l] of listeners.splice(0)) window.removeEventListener(t, l);
    scroll.mockClear();
    document.head.innerHTML = "";
    sessionStorage.setItem("pr-review:goto", JSON.stringify({ path: "x.md", hunkIndex: -1, lo: 80, hi: 80, kind: "image" }));
    run();
    fire("pagereveal", fakeVt().vt);
    expect(scroll.mock.contexts[0]).toBe(document.getElementById("b2")); // no image at line 80: the block
    for (const [t, l] of listeners.splice(0)) window.removeEventListener(t, l);
    scroll.mockClear();
    document.head.innerHTML = "";
    sessionStorage.setItem("pr-review:goto", JSON.stringify({ path: "x.md", hunkIndex: -1, lo: 68, hi: 68 })); // not an image request
    run();
    fire("pagereveal", fakeVt().vt);
    expect(scroll.mock.contexts[0]).toBe(document.getElementById("para"));
  });

  it("a navigation without a view transition (non-supporting or opted out) is left alone", () => {
    sessionStorage.setItem("pr-review:on", "1");
    run();
    fire("pageswap", null);
    fire("pagereveal", null);
    expect(document.querySelector<HTMLElement>(".main-pane")!.hasAttribute("style")).toBe(false);
  });

  it("pagereveal restores a static drawer copy, pre-positions the target change and exposes the finish promise", async () => {
    sessionStorage.setItem("pr-review:on", "1");
    sessionStorage.setItem("pr-review:drawer-html", "<aside>cached drawer</aside>");
    sessionStorage.setItem("pr-review:goto", JSON.stringify({ path: "x.md", hunkIndex: 0, lo: 13, hi: 14 }));
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    history.replaceState(null, "", "/page/#some-heading");
    run();
    const f = fakeVt();
    fire("pagereveal", f.vt);
    const host = document.querySelector<HTMLElement>("pr-review-host")!;
    expect(host.hasAttribute("data-placeholder")).toBe(true);
    expect(host.hasAttribute("inert")).toBe(true);
    expect(host.shadowRoot!.textContent).toBe("cached drawer");
    expect(host.style.getPropertyValue("view-transition-name")).toBe("pr-drawer");
    expect(scroll).toHaveBeenCalledWith({ block: "center", behavior: "instant" });
    expect(scroll.mock.contexts[0]).toBe(document.getElementById("t"));
    expect(location.hash).toBe(""); // the fragment is dropped once the early scroll succeeded
    expect((window as any).__PR_VT__).toBeInstanceOf(Promise);
    expect(sessionStorage.getItem("pr-review:goto")).not.toBeNull(); // consumed later by the drawer, not here
  });
});

const state = (): ApiState =>
  ({ files: [], drafts: [], repo: "o/r", pr: { number: 7, headRefOid: "abc" }, drift: { ok: true, localHead: "a", prHead: "a", checkedAt: "t1" }, progress: { viewed: 0, total: 0 } }) as unknown as ApiState;

describe("state cache", () => {
  beforeEach(() => sessionStorage.clear());
  it("saves, loads and validates", () => {
    saveCache(state());
    expect(loadCache()!.pr.number).toBe(7);
    sessionStorage.setItem(CACHE_KEY, JSON.stringify({ v: 1, state: { files: "nope" } }));
    expect(loadCache()).toBeNull();
    sessionStorage.setItem(CACHE_KEY, "{bad");
    expect(loadCache()).toBeNull();
    sessionStorage.setItem(CACHE_KEY, JSON.stringify({ v: 3, state: state() }));
    expect(loadCache()).toBeNull();
    saveCache(state());
    clearCache();
    expect(loadCache()).toBeNull();
  });
  it("holds no secret", () => {
    saveCache(state());
    expect(sessionStorage.getItem(CACHE_KEY)!.toLowerCase()).not.toContain("secret");
  });
  it("revalidate merge: a timestamp-only difference is not a change; a real difference is", () => {
    const cur = state();
    const sameButLater = state();
    sameButLater.drift = { ...sameButLater.drift, checkedAt: "t2" };
    const r1 = reconcile(cur, sameButLater);
    expect(r1.changed).toBe(false);
    expect(r1.state).toBe(cur); // displayed objects kept
    expect(r1.state.drift.checkedAt).toBe("t2");
    const changed = state();
    changed.progress = { viewed: 1, total: 2 };
    const r2 = reconcile(cur, changed);
    expect(r2.changed).toBe(true);
    expect(r2.state).toBe(changed);
    expect(reconcile(undefined, changed).changed).toBe(true);
    expect(stateKey(state())).toBe(stateKey(sameButLater));
  });
});

describe("prefetch links", () => {
  it("adds one link per distinct other page, replaces stale ones, and clears", () => {
    document.head.innerHTML = "";
    prefetchPages(["/a/", "/b/", "/here/", "/a/"], document, "/here/");
    const hrefs = () => [...document.head.querySelectorAll("link[rel=prefetch]")].map((l) => l.getAttribute("href")).sort();
    expect(hrefs()).toEqual(["/a/", "/b/"]);
    prefetchPages(["/b/", "/c/"], document, "/here/");
    expect(hrefs()).toEqual(["/b/", "/c/"]);
    clearPrefetch();
    expect(hrefs()).toEqual([]);
  });
});

describe("Anchor (late layout shifts)", () => {
  it("re-anchors by the drift until the reader scrolls, then stops", () => {
    let cb: () => void = () => {};
    const disconnect = vi.fn();
    vi.stubGlobal("ResizeObserver", class { constructor(f: () => void) { cb = f; } observe() {} disconnect = disconnect; });
    const scrolls: number[] = [];
    vi.stubGlobal("scrollBy", (o: { top: number }) => scrolls.push(o.top));
    let top = 300;
    const el = document.createElement("div");
    document.body.append(el);
    el.getBoundingClientRect = () => ({ top }) as DOMRect;
    const a = new Anchor(el, 5000);
    a.start();
    top = 340; // a lazy image above loaded
    cb();
    expect(scrolls).toEqual([40]);
    top = 301; // within tolerance
    cb();
    expect(scrolls).toEqual([40]);
    window.dispatchEvent(new Event("wheel")); // the reader takes over
    top = 500;
    cb();
    expect(scrolls).toEqual([40]);
    expect(disconnect).toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
