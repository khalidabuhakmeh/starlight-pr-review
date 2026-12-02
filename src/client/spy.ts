/**
 * Scroll-spy: which change is the reader looking at on the rendered page?
 *
 * Every change that has a visible rendered block is observed with two IntersectionObservers (no scroll listeners, no layout reads
 * while scrolling): one for a reading band (from below the site's fixed header down to ~40% of the viewport), one for plain visibility.
 * The current change is the topmost changed block in the band; with none in the band, the most visible one (the current one wins
 * a near tie). A switch needs a short dwell since the last one, so two adjacent changes cannot flicker. Evaluation is batched in
 * requestAnimationFrame. Blocks in hidden variants are never observed, and the spy pauses while the diff modal is open.
 */

export const changeKey = (path: string, hunkIndex: number) => `${path}\u0000${hunkIndex}`;

export interface SpyBlock {
  key: string;
  el: Element;
}
export interface SpyDeps {
  /** The visible rendered blocks of this page's changes, in document order, one per element. */
  blocks(): SpyBlock[];
  /** The current change (or null) changed. */
  onCurrent(key: string | null): void;
  /** True while the spy must stand still (the diff modal is open). */
  paused(): boolean;
  /** Bottom edge of the site's fixed header, in px (the band starts below it). */
  headerBottom?(): number;
  now?(): number;
}

/** Minimum time between two switches. */
export const DWELL_MS = 150;
/** After an explicit navigation (j/k, a click, "Show on page") the spy waits for the scroll to settle. */
export const NAV_LOCK_MS = 700;
/** The reading band ends at this fraction of the viewport height. */
export const BAND_END = 0.4;
/** In the fallback (nothing in the band) the current change keeps its place unless another is this much more visible. */
const RATIO_MARGIN = 0.25;
/** In the fallback a block must show at least this many px to count. */
export const MIN_VISIBLE_PX = 48;

export class ScrollSpy {
  private bandIO?: IntersectionObserver;
  private viewIO?: IntersectionObserver;
  private blocks: SpyBlock[] = [];
  private byEl = new Map<Element, string>();
  private inBand = new Map<Element, number>(); // element -> top
  private ratio = new Map<Element, number>();
  private px = new Map<Element, number>(); // visible height in px
  private cur: string | null = null;
  private lastSwitch = -Infinity;
  private lockUntil = 0;
  private raf = 0;
  private timer = 0;
  private dead = false;
  private onResize = () => this.rebuild();

  constructor(private d: SpyDeps) {}

  get current() {
    return this.cur;
  }
  private now = () => (this.d.now ?? Date.now)();

  /** (Re)observe the page's change blocks, e.g. after the files, the page or the visible variant changed. */
  rebuild() {
    if (this.dead) return;
    this.disconnect();
    this.blocks = this.d.blocks();
    this.byEl = new Map(this.blocks.map((b) => [b.el, b.key]));
    this.inBand.clear();
    this.ratio.clear();
    this.px.clear();
    if (this.cur && !this.blocks.some((b) => b.key === this.cur)) this.cur = null;
    const IO = (globalThis as { IntersectionObserver?: typeof IntersectionObserver }).IntersectionObserver;
    if (!IO || !this.blocks.length) return;
    const top = Math.max(0, Math.round(this.d.headerBottom?.() ?? 0));
    const bandEnd = Math.max(top + 40, Math.round(innerHeight * BAND_END));
    const bottom = Math.max(0, innerHeight - bandEnd);
    this.bandIO = new IO((es) => this.onBand(es), { rootMargin: `-${top}px 0px -${bottom}px 0px`, threshold: 0 });
    this.viewIO = new IO((es) => this.onView(es), { threshold: [0, 0.25, 0.5, 0.75, 1] });
    for (const b of this.blocks) {
      this.bandIO.observe(b.el);
      this.viewIO.observe(b.el);
    }
    addEventListener("resize", this.onResize);
  }

  private onBand(es: IntersectionObserverEntry[]) {
    for (const e of es) {
      if (e.isIntersecting) this.inBand.set(e.target, e.boundingClientRect.top);
      else this.inBand.delete(e.target);
    }
    this.schedule();
  }
  private onView(es: IntersectionObserverEntry[]) {
    for (const e of es) {
      this.ratio.set(e.target, e.isIntersecting ? e.intersectionRatio : 0);
      this.px.set(e.target, e.isIntersecting ? (e.intersectionRect?.height ?? Infinity) : 0);
    }
    this.schedule();
  }

  private schedule() {
    if (this.dead || this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.evaluate();
    });
  }
  private later(ms: number) {
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.schedule(), Math.max(0, ms) + 1);
  }

  /** An explicit navigation made this change current: reflect it at once; the spy carries on after the scroll settles. */
  setCurrent(key: string | null) {
    if (this.dead) return;
    const t = this.now();
    this.lockUntil = t + NAV_LOCK_MS;
    this.lastSwitch = t;
    this.apply(key);
    this.later(NAV_LOCK_MS);
  }

  /** The diff modal closed (or anything else that paused the spy): look again. */
  resume() {
    this.schedule();
  }

  private apply(key: string | null) {
    if (key === this.cur) return;
    this.cur = key;
    this.d.onCurrent(key);
  }

  private candidate(): string | null {
    // topmost changed block in the reading band
    let best: { key: string; top: number } | undefined;
    for (const b of this.blocks) {
      const top = this.inBand.get(b.el);
      if (top === undefined) continue;
      if (!best || top < best.top) best = { key: b.key, top };
    }
    if (best) return best.key;
    // nothing in the band: the most visible block; the current one keeps its place unless clearly beaten
    let top: { key: string; r: number } | undefined;
    let curR = 0;
    for (const b of this.blocks) {
      const r = this.ratio.get(b.el) ?? 0;
      if (b.key === this.cur) curR = r;
      // a sliver at the edge of the screen is not "looking at it"
      if (r > 0 && (this.px.get(b.el) ?? 0) >= MIN_VISIBLE_PX && (!top || r > top.r)) top = { key: b.key, r };
    }
    if (!top) return null;
    if (this.cur && curR > 0 && curR >= top.r - RATIO_MARGIN) return this.cur;
    return top.key;
  }

  private evaluate() {
    if (this.dead || this.d.paused()) return;
    const t = this.now();
    if (t < this.lockUntil) return this.later(this.lockUntil - t);
    const c = this.candidate();
    if (c === null || c === this.cur) return;
    const wait = this.lastSwitch + DWELL_MS - t;
    if (wait > 0) return this.later(wait); // no flicker between adjacent changes
    this.lastSwitch = t;
    this.apply(c);
  }

  private disconnect() {
    this.bandIO?.disconnect();
    this.viewIO?.disconnect();
    this.bandIO = this.viewIO = undefined;
    removeEventListener("resize", this.onResize);
  }

  dispose() {
    this.dead = true;
    cancelAnimationFrame(this.raf);
    clearTimeout(this.timer);
    this.disconnect();
  }
}

/**
 * Keeps one row of a scrolling list in view without fighting the reader: it stands down while the pointer is over the drawer,
 * while focus is inside it, and for a while after the reader scrolled it themselves. Honours prefers-reduced-motion.
 */
export class KeepVisible {
  private hover = false;
  private lastUser = -Infinity;
  private lastOwn = -Infinity;
  static readonly QUIET_MS = 1500;

  constructor(
    private scroller: HTMLElement,
    private zone: HTMLElement,
    private focusInside: () => boolean,
    private now: () => number = Date.now,
  ) {
    zone.addEventListener("pointerenter", this.enter);
    zone.addEventListener("pointerleave", this.leave);
    for (const t of ["wheel", "touchmove", "keydown", "pointerdown"]) scroller.addEventListener(t, this.user, { passive: true });
    scroller.addEventListener("scroll", this.onScroll, { passive: true });
  }
  private enter = () => (this.hover = true);
  private leave = () => (this.hover = false);
  private user = () => (this.lastUser = this.now());
  private onScroll = () => {
    if (this.now() - this.lastOwn > 900) this.lastUser = this.now(); // not ours: the reader scrolled the list
  };

  /** True when it is fine to move the list now. */
  allowed(): boolean {
    return !this.hover && !this.focusInside() && this.now() - this.lastUser >= KeepVisible.QUIET_MS;
  }

  reveal(row: HTMLElement) {
    if (!this.allowed()) return false;
    this.lastOwn = this.now();
    const reduce = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    row.scrollIntoView({ block: "nearest", behavior: reduce ? "auto" : "smooth" });
    return true;
  }

  dispose() {
    this.zone.removeEventListener("pointerenter", this.enter);
    this.zone.removeEventListener("pointerleave", this.leave);
    for (const t of ["wheel", "touchmove", "keydown", "pointerdown"]) this.scroller.removeEventListener(t, this.user);
    this.scroller.removeEventListener("scroll", this.onScroll);
  }
}
