// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiState } from "../src/shared/api.js";
import { ANCHOR_FRACTION, anchorOffset, anchorY, changeKey, DWELL_MS, KeepVisible, ScrollSpy } from "../src/client/spy.js";

// ---- a controllable IntersectionObserver: three per rebuild, in creation order: the anchor line, the band under it, plain visibility
class MockIO {
  static all: MockIO[] = [];
  els = new Set<Element>();
  constructor(public cb: (es: IntersectionObserverEntry[]) => void, public opts: IntersectionObserverInit = {}) {
    MockIO.all.push(this);
  }
  observe(e: Element) { this.els.add(e); }
  unobserve(e: Element) { this.els.delete(e); }
  disconnect() { this.els.clear(); }
}
const live = () => MockIO.all.filter((o) => o.els.size);
const spanIO = () => live()[0]!;
const belowIO = () => live()[1]!;
const viewIO = () => live()[2]!;
type E = Partial<{ top: number; bottom: number; height: number; px: number }>;
const entry = (target: Element, isIntersecting: boolean, o: E = {}) => {
  const top = o.top ?? 0;
  const height = o.height ?? 100;
  return { target, isIntersecting, intersectionRatio: isIntersecting ? 1 : 0, boundingClientRect: { top, bottom: o.bottom ?? top + height, height }, intersectionRect: { height: o.px ?? height } } as unknown as IntersectionObserverEntry;
};
/** the block spans the anchor line (or stops) */
const spans = (el: Element, on = true, height = 400) => spanIO().cb([entry(el, on, { height })]);
/** the block is in the band under the anchor (or leaves it) */
const inBelow = (el: Element, on = true, top = 300, px = 100) => belowIO().cb([entry(el, on, { top, px })]);
/** where a block is in the viewport (position info for "the last one above") */
const seen = (el: Element, o: E & { on?: boolean }) => viewIO().cb([entry(el, o.on ?? (o.px ?? 1) > 0, o)]);

let t = 0;
const mkEls = (n: number) => Array.from({ length: n }, (_, i) => Object.assign(document.createElement("p"), { id: `b${i}` }));
const flush = () => vi.advanceTimersByTime(20);
const adv = (ms: number) => { t += ms; vi.advanceTimersByTime(ms); };
const k = (i: number) => changeKey("p.md", i);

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
  const target = new EventTarget();
  const spy = new ScrollSpy({
    blocks: () => els.map((el, i) => ({ key: changeKey("p.md", i), el })),
    onCurrent: (key) => picks.push(key),
    paused: () => paused,
    headerBottom: () => 64,
    now: () => t,
    scrollEvents: target,
    ...extra,
  });
  spy.rebuild();
  return { els, picks, spy, target, pause: (v: boolean) => (paused = v) };
};

describe("the shared reading anchor", () => {
  it("sits a fixed fraction of the space under the fixed header down the viewport", () => {
    expect(ANCHOR_FRACTION).toBe(0.22);
    expect(anchorY(64, 800)).toBe(Math.round(64 + 0.22 * 736));
    expect(anchorY(0, 1000)).toBe(220);
  });
  it("a block's top is placed just above it: a short block keeps half its height below the line", () => {
    expect(anchorOffset(400)).toBe(24);
    expect(anchorOffset(20)).toBe(10);
    expect(anchorOffset(2)).toBe(4);
  });
  it("the spy observes a 1px line at that anchor, and the band under it down to ~40% of the viewport", () => {
    setup();
    const ay = anchorY(64, innerHeight);
    expect(spanIO().opts.rootMargin).toBe(`-${ay}px 0px -${innerHeight - ay - 1}px 0px`);
    expect(belowIO().opts.rootMargin).toBe(`-${ay + 1}px 0px -${innerHeight - Math.max(ay + 40, Math.round(innerHeight * 0.4))}px 0px`);
  });
});

describe("the current change is the one that spans the anchor", () => {
  it("a tall block spanning the line wins over short blocks around it", () => {
    const { els, picks } = setup();
    inBelow(els[2]!, true, 300);
    spans(els[0]!, true, 1200);
    flush();
    expect(picks).toEqual([k(0)]);
  });
  it("short blocks: the one on the line, not a neighbour in the band", () => {
    const { els, picks } = setup();
    spans(els[1]!, true, 30);
    inBelow(els[2]!, true, 240);
    flush();
    expect(picks).toEqual([k(1)]);
  });
  it("nested blocks both on the line: the innermost (smallest) one", () => {
    const { els, picks } = setup();
    spans(els[0]!, true, 900);
    spans(els[1]!, true, 120);
    flush();
    expect(picks).toEqual([k(1)]);
  });
  it("in a gap: the nearest block below the anchor within the band", () => {
    const { els, picks } = setup();
    inBelow(els[2]!, true, 420);
    inBelow(els[1]!, true, 260);
    flush();
    expect(picks).toEqual([k(1)]);
  });
  it("a sliver in the band does not count (48px rule)", () => {
    const { els, picks } = setup();
    seen(els[1]!, { px: 10, top: 290, height: 100 });
    inBelow(els[1]!, true, 290, 10);
    flush();
    expect(picks).toEqual([]);
  });
  it("with nothing on or under the anchor: the last block above it", () => {
    const { els, picks } = setup();
    seen(els[0]!, { on: false, top: -900, bottom: -700, px: 0 });
    seen(els[1]!, { on: false, top: -500, bottom: -200, px: 0 });
    seen(els[2]!, { on: false, top: 1500, bottom: 1700, px: 0 }); // below the viewport: not "above"
    flush();
    expect(picks).toEqual([k(1)]);
  });
  it("nothing at all: nothing is current", () => {
    const { picks } = setup();
    flush();
    expect(picks).toEqual([]);
  });
  it("does not observe when there is nothing to watch", () => {
    const s = new ScrollSpy({ blocks: () => [], onCurrent: () => {}, paused: () => false });
    s.rebuild();
    expect(live()).toHaveLength(0);
  });
});

describe("buffers", () => {
  it("the current change stays current while it still spans the anchor, whatever else shows up", () => {
    const { els, picks } = setup();
    spans(els[0]!, true, 1200);
    flush();
    adv(400);
    spans(els[1]!, true, 80); // a neighbour also touches the line (a nested or overlapping block)
    inBelow(els[2]!, true, 200);
    flush();
    adv(400);
    expect(picks).toEqual([k(0)]);
  });
  it("a different change must take over the anchor, and wait out the 250 ms dwell", () => {
    const { els, picks } = setup();
    spans(els[0]!, true, 300);
    flush();
    spans(els[0]!, false);
    spans(els[1]!, true, 300); // right away: held
    flush();
    expect(picks).toEqual([k(0)]);
    adv(DWELL_MS - 30);
    expect(picks).toEqual([k(0)]);
    adv(60);
    expect(picks).toEqual([k(0), k(1)]);
    expect(DWELL_MS).toBe(250);
  });
  it("a burst of entries in one frame is evaluated once", () => {
    const { els, picks } = setup();
    for (let i = 0; i < 10; i++) spans(els[0]!, true, 100 + i);
    flush();
    expect(picks).toEqual([k(0)]);
  });
});

describe("hidden variants and pausing", () => {
  it("only the blocks the app supplies are observed (hidden ones are never offered)", () => {
    const els = mkEls(3);
    const spy = new ScrollSpy({ blocks: () => [{ key: k(0), el: els[0]! }, { key: k(2), el: els[2]! }], onCurrent: () => {}, paused: () => false });
    spy.rebuild();
    expect([...spanIO().els]).toEqual([els[0], els[2]]);
  });
  it("stands still while paused (the diff modal is open) and catches up on resume", () => {
    const { els, picks, pause, spy } = setup();
    pause(true);
    spans(els[1]!, true, 300);
    flush();
    expect(picks).toEqual([]);
    pause(false);
    spy.resume();
    flush();
    expect(picks).toEqual([k(1)]);
  });
  it("rebuilding after a variant switch drops a current change (and a pin) whose block is gone", () => {
    const els = mkEls(2);
    let shown = els.slice();
    const spy = new ScrollSpy({ blocks: () => shown.map((el, i) => ({ key: k(i), el })), onCurrent: () => {}, paused: () => false, now: () => t, scrollEvents: new EventTarget() });
    spy.rebuild();
    spy.setCurrent(k(1));
    shown = [els[0]!];
    spy.rebuild();
    expect(spy.current).toBeNull();
    expect(spy.isPinned).toBe(false);
  });
});

describe("explicit navigation pins its choice", () => {
  it("setCurrent is immediate and does not repeat itself", () => {
    const { picks, spy } = setup();
    spy.setCurrent(k(2));
    spy.setCurrent(k(2));
    expect(picks).toEqual([k(2)]);
    expect(spy.isPinned).toBe(true);
  });

  it("j through four adjacent short changes: the highlight lands on each target and never flips back once settled", () => {
    const { els, picks, spy } = setup(4);
    for (let i = 0; i < 4; i++) {
      spy.setCurrent(k(i));
      // the smooth scroll: the previous block's tail is still on the line for a while, then the target arrives
      if (i > 0) spans(els[i - 1]!, true, 40);
      flush();
      adv(400);
      if (i > 0) spans(els[i - 1]!, false);
      spans(els[i]!, true, 60);
      flush();
      adv(1500); // long after settling
      expect(spy.current).toBe(k(i));
    }
    expect(picks).toEqual([k(0), k(1), k(2), k(3)]); // exactly one change per press, no flip
  });

  it("programmatic and smooth scrolling never unpin", () => {
    const { els, picks, spy, target } = setup();
    spy.setCurrent(k(1));
    target.dispatchEvent(new Event("scroll")); // our own scroll, or the browser's smooth-scroll settling
    spans(els[0]!, true, 300);
    flush();
    adv(2000);
    expect(spy.isPinned).toBe(true);
    expect(picks).toEqual([k(1)]);
  });

  it.each([["wheel"], ["touchmove"]])("a %s by the reader resumes the spy", (type) => {
    const { els, picks, spy, target } = setup();
    spy.setCurrent(k(1));
    spans(els[0]!, true, 300);
    flush();
    expect(picks).toEqual([k(1)]);
    target.dispatchEvent(new Event(type));
    flush();
    expect(spy.isPinned).toBe(false);
    expect(picks).toEqual([k(1), k(0)]); // no dwell: the reader moved, the spy follows at once
  });

  it("a wheel over the drawer itself does not unpin", () => {
    const { spy, target } = setup();
    spy.setCurrent(k(1));
    const e = new Event("wheel");
    Object.defineProperty(e, "composedPath", { value: () => [document.createElement("pr-review-host")] });
    target.dispatchEvent(e);
    expect(spy.isPinned).toBe(true);
  });

  it("scroll keys outside inputs unpin; typing, j/k and the drawer's own keys do not", () => {
    const { spy, target } = setup();
    const key = (k: string, el?: Element) => {
      const e = new KeyboardEvent("keydown", { key: k, bubbles: true, composed: true });
      Object.defineProperty(e, "composedPath", { value: () => (el ? [el] : [document.body]) });
      target.dispatchEvent(e);
    };
    const pin = () => spy.setCurrent(k(1));
    pin(); key("j"); key("k"); expect(spy.isPinned).toBe(true);
    key("ArrowDown", document.createElement("textarea")); expect(spy.isPinned).toBe(true);
    key("PageDown", document.createElement("pr-review-host")); expect(spy.isPinned).toBe(true);
    key("a"); expect(spy.isPinned).toBe(true);
    for (const x of ["PageDown", "PageUp", "Home", "End", "ArrowDown", "ArrowUp", " "]) {
      pin();
      expect(spy.isPinned).toBe(true);
      key(x);
      expect(spy.isPinned, x).toBe(false);
    }
  });

  it("a press on the page's scrollbar unpins; a press elsewhere does not", () => {
    const { spy, target } = setup();
    spy.setCurrent(k(0));
    const down = (el: Element) => { const e = new Event("pointerdown"); Object.defineProperty(e, "target", { value: el }); target.dispatchEvent(e); };
    down(document.body);
    expect(spy.isPinned).toBe(true);
    down(document.documentElement);
    expect(spy.isPinned).toBe(false);
  });

  it("the pinned block leaving the viewport unpins, but only after it has been seen (the smooth scroll toward it starts off-screen)", () => {
    const { els, picks, spy } = setup();
    spy.setCurrent(k(1));
    seen(els[1]!, { on: false, px: 0, top: 2000, bottom: 2200 }); // not there yet: the scroll is under way
    expect(spy.isPinned).toBe(true);
    seen(els[1]!, { px: 200, top: 100 });
    expect(spy.isPinned).toBe(true);
    spans(els[0]!, true, 300);
    seen(els[1]!, { on: false, px: 0, top: -400, bottom: -200 }); // the reader scrolled it away
    flush();
    expect(spy.isPinned).toBe(false);
    expect(picks).toEqual([k(1), k(0)]);
  });

  it("dispose disconnects the observers and the listeners", () => {
    const { spy, target, els } = setup();
    spy.dispose();
    expect(live()).toHaveLength(0);
    spy.setCurrent(k(1));
    target.dispatchEvent(new Event("wheel"));
    expect(els).toHaveLength(3);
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

describe("rebuilding when the current block is gone", () => {
  it("tells the drawer nothing is current, so the marks can be cleared", () => {
    const els = mkEls(2);
    let shown = els.slice();
    const picks: Array<string | null> = [];
    const spy = new ScrollSpy({ blocks: () => shown.map((el, i) => ({ key: k(i), el })), onCurrent: (x) => picks.push(x), paused: () => false, now: () => t, scrollEvents: new EventTarget() });
    spy.rebuild();
    spans(els[1]!, true, 300);
    flush();
    expect(picks).toEqual([k(1)]);
    shown = [els[0]!]; // a variant switch hid the current block
    spy.rebuild();
    expect(picks).toEqual([k(1), null]);
    expect(spy.current).toBeNull();
  });
  it("another block may take over at once (no dwell after the current one vanished)", () => {
    const els = mkEls(2);
    let shown = els.slice();
    const picks: Array<string | null> = [];
    const spy = new ScrollSpy({ blocks: () => shown.map((el, i) => ({ key: k(i), el })), onCurrent: (x) => picks.push(x), paused: () => false, now: () => t, scrollEvents: new EventTarget() });
    spy.rebuild();
    spans(els[1]!, true, 300);
    flush();
    shown = [els[0]!];
    spy.rebuild();
    spans(els[0]!, true, 300);
    flush();
    expect(picks).toEqual([k(1), null, k(0)]);
  });
  it("a rebuild that keeps the current block says nothing", () => {
    const { els, picks, spy } = setup();
    spans(els[0]!, true, 300);
    flush();
    spy.rebuild();
    expect(picks).toEqual([k(0)]);
  });
});
