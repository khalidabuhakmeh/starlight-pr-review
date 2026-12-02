// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiState } from "../src/shared/api.js";
import { changeKey, DWELL_MS, KeepVisible, NAV_LOCK_MS, ScrollSpy } from "../src/client/spy.js";

// ---- a controllable IntersectionObserver: the band observer (one threshold 0) and the visibility observer (several thresholds)
class MockIO {
  static all: MockIO[] = [];
  els = new Set<Element>();
  constructor(public cb: (es: IntersectionObserverEntry[]) => void, public opts: IntersectionObserverInit = {}) {
    MockIO.all.push(this);
  }
  observe(e: Element) { this.els.add(e); }
  unobserve(e: Element) { this.els.delete(e); }
  disconnect() { this.els.clear(); }
  get isBand() { return !Array.isArray(this.opts.threshold); }
}
const live = () => MockIO.all.filter((o) => o.els.size);
const band = () => live().find((o) => o.isBand)!;
const view = () => live().find((o) => !o.isBand)!;
const entry = (target: Element, isIntersecting: boolean, top = 0, ratio = isIntersecting ? 1 : 0) => ({ target, isIntersecting, intersectionRatio: ratio, boundingClientRect: { top } }) as unknown as IntersectionObserverEntry;
const inBand = (...es: Array<[Element, boolean, number?]>) => band().cb(es.map(([e, i, t]) => entry(e, i, t)));
const seen = (...es: Array<[Element, number]>) => view().cb(es.map(([e, r]) => entry(e, r > 0, 0, r)));

let t = 0;
const mkEls = (n: number) => Array.from({ length: n }, (_, i) => Object.assign(document.createElement("p"), { id: `b${i}` }));
const flush = () => vi.advanceTimersByTime(20);

beforeEach(() => {
  MockIO.all = [];
  t = 1_000_000;
  vi.useFakeTimers();
  vi.stubGlobal("IntersectionObserver", MockIO);
  vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => setTimeout(() => f(0), 1));
  vi.stubGlobal("cancelAnimationFrame", (n: number) => clearTimeout(n));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const setup = (n = 3, extra: Partial<ConstructorParameters<typeof ScrollSpy>[0]> = {}) => {
  const els = mkEls(n);
  const picks: Array<string | null> = [];
  let paused = false;
  const spy = new ScrollSpy({
    blocks: () => els.map((el, i) => ({ key: changeKey("p.md", i), el })),
    onCurrent: (k) => picks.push(k),
    paused: () => paused,
    headerBottom: () => 64,
    now: () => t,
    ...extra,
  });
  spy.rebuild();
  return { els, picks, spy, pause: (v: boolean) => (paused = v) };
};
const adv = (ms: number) => { t += ms; vi.advanceTimersByTime(ms); };
const k = (i: number) => changeKey("p.md", i);

describe("choosing the current change", () => {
  it("observes with a band from below the fixed header to about 40% of the viewport", () => {
    setup();
    expect(band().opts.rootMargin).toBe(`-64px 0px -${innerHeight - Math.round(innerHeight * 0.4)}px 0px`);
  });
  it("is the topmost changed block in the band", () => {
    const { els, picks } = setup();
    inBand([els[1]!, true, 300], [els[0]!, true, 120]);
    flush();
    expect(picks).toEqual([k(0)]);
  });
  it("with nothing in the band, is the most visible block", () => {
    const { els, picks } = setup();
    seen([els[0]!, 0.2], [els[2]!, 0.9]);
    flush();
    expect(picks).toEqual([k(2)]);
  });
  it("with nothing in the band the current change keeps its place unless clearly beaten", () => {
    const { els, picks } = setup();
    seen([els[0]!, 0.8]);
    flush();
    adv(DWELL_MS + 10);
    seen([els[0]!, 0.6], [els[1]!, 0.7]); // close: keep
    flush();
    expect(picks).toEqual([k(0)]);
    seen([els[0]!, 0.1], [els[1]!, 0.9]); // clearly beaten
    flush();
    adv(DWELL_MS + 10);
    flush();
    expect(picks).toEqual([k(0), k(1)]);
  });
  it("a sliver of a block at the edge of the screen is not 'looking at it'", () => {
    const { els, picks } = setup();
    view().cb([{ ...entry(els[0]!, true, 0, 0.01), intersectionRect: { height: 3 } } as unknown as IntersectionObserverEntry]);
    flush();
    expect(picks).toEqual([]);
    view().cb([{ ...entry(els[0]!, true, 0, 0.01), intersectionRect: { height: 120 } } as unknown as IntersectionObserverEntry]); // a tall block that fills the screen
    flush();
    expect(picks).toEqual([k(0)]);
  });
  it("does not observe at all when there is nothing to watch", () => {
    const s = new ScrollSpy({ blocks: () => [], onCurrent: () => {}, paused: () => false });
    s.rebuild();
    expect(live()).toHaveLength(0);
  });
});

describe("hysteresis", () => {
  it("two adjacent changes cannot flicker: a switch waits for the dwell time", () => {
    const { els, picks } = setup();
    inBand([els[0]!, true, 100]);
    flush();
    expect(picks).toEqual([k(0)]);
    // the second enters above (scrolling up) straight away: it must wait out the dwell
    inBand([els[1]!, true, 50]);
    flush();
    expect(picks).toEqual([k(0)]);
    adv(DWELL_MS);
    expect(picks).toEqual([k(0), k(1)]);
    // and back again at once: held again
    inBand([els[1]!, false], [els[0]!, true, 100]);
    flush();
    expect(picks).toEqual([k(0), k(1)]);
    adv(DWELL_MS);
    expect(picks).toEqual([k(0), k(1), k(0)]);
  });
  it("a burst of entries in one frame is evaluated once", () => {
    const { els, picks } = setup();
    for (let i = 0; i < 10; i++) inBand([els[0]!, true, 100 + i]);
    flush();
    expect(picks).toEqual([k(0)]);
  });
});

describe("hidden variants and pausing", () => {
  it("only the blocks the app supplies are observed (hidden ones are never offered)", () => {
    const els = mkEls(3);
    const spy = new ScrollSpy({ blocks: () => [{ key: k(0), el: els[0]! }, { key: k(2), el: els[2]! }], onCurrent: () => {}, paused: () => false });
    spy.rebuild();
    expect([...band().els]).toEqual([els[0], els[2]]);
  });
  it("stands still while paused (the diff modal is open) and catches up on resume", () => {
    const { els, picks, pause, spy } = setup();
    pause(true);
    inBand([els[1]!, true, 100]);
    flush();
    expect(picks).toEqual([]);
    pause(false);
    spy.resume();
    flush();
    expect(picks).toEqual([k(1)]);
  });
  it("rebuilding after a variant switch drops a current change whose block is gone", () => {
    const els = mkEls(2);
    let shown = els.slice();
    const picks: Array<string | null> = [];
    const spy = new ScrollSpy({ blocks: () => shown.map((el, i) => ({ key: k(i), el })), onCurrent: (x) => picks.push(x), paused: () => false, now: () => t });
    spy.rebuild();
    inBand([els[1]!, true, 100]);
    flush();
    expect(spy.current).toBe(k(1));
    shown = [els[0]!];
    spy.rebuild();
    expect(spy.current).toBeNull();
  });
});

describe("navigation", () => {
  it("setCurrent is immediate, then the spy stays out of the way until the scroll settles and carries on from there", () => {
    const { els, picks, spy } = setup();
    spy.setCurrent(k(2));
    expect(picks).toEqual([k(2)]);
    inBand([els[0]!, true, 100]); // the page is still scrolling past other blocks
    flush();
    expect(picks).toEqual([k(2)]);
    adv(NAV_LOCK_MS);
    flush();
    expect(picks).toEqual([k(2), k(0)]); // carried on once settled
  });
  it("setCurrent with the same key does not report it again", () => {
    const { picks, spy } = setup();
    spy.setCurrent(k(1));
    spy.setCurrent(k(1));
    expect(picks).toEqual([k(1)]);
  });
  it("dispose disconnects the observers", () => {
    const { spy } = setup();
    spy.dispose();
    expect(live()).toHaveLength(0);
  });
});

describe("KeepVisible guards", () => {
  const mk = (over: { focus?: boolean } = {}) => {
    const zone = document.createElement("aside");
    const scroller = document.createElement("div");
    zone.append(scroller);
    document.body.append(zone);
    const row = document.createElement("li");
    scroller.append(row);
    const scrollIntoView = vi.fn();
    row.scrollIntoView = scrollIntoView;
    let focus = over.focus ?? false;
    const kv = new KeepVisible(scroller, zone, () => focus, () => t);
    return { kv, zone, scroller, row, scrollIntoView, setFocus: (v: boolean) => (focus = v) };
  };
  it("scrolls the row into view with block: nearest", () => {
    const { kv, row, scrollIntoView } = mk();
    expect(kv.reveal(row)).toBe(true);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest", behavior: "smooth" });
  });
  it("uses no animation under prefers-reduced-motion", () => {
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: q.includes("reduce") }));
    const { kv, row, scrollIntoView } = mk();
    kv.reveal(row);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest", behavior: "auto" });
  });
  it("does nothing while the pointer is over the drawer", () => {
    const { kv, zone, row, scrollIntoView } = mk();
    zone.dispatchEvent(new Event("pointerenter"));
    expect(kv.reveal(row)).toBe(false);
    zone.dispatchEvent(new Event("pointerleave"));
    expect(kv.reveal(row)).toBe(true);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  });
  it("does nothing while focus is inside the drawer", () => {
    const { kv, row, setFocus, scrollIntoView } = mk({ focus: true });
    expect(kv.reveal(row)).toBe(false);
    setFocus(false);
    expect(kv.reveal(row)).toBe(true);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  });
  it("stands down for ~1.5s after the reader scrolled the list", () => {
    const { kv, scroller, row, scrollIntoView } = mk();
    scroller.dispatchEvent(new Event("wheel"));
    expect(kv.reveal(row)).toBe(false);
    t += 1400;
    expect(kv.reveal(row)).toBe(false);
    t += 200;
    expect(kv.reveal(row)).toBe(true);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  });
  it("a scroll event that is not ours counts as the reader scrolling; our own scroll does not", () => {
    const { kv, scroller, row } = mk();
    kv.reveal(row); // ours
    scroller.dispatchEvent(new Event("scroll")); // the smooth scroll we started
    t += 10;
    expect(kv.allowed()).toBe(true);
    t += 2000;
    scroller.dispatchEvent(new Event("scroll")); // later: the reader
    expect(kv.allowed()).toBe(false);
  });
});
