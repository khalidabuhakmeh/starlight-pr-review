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

// ---- one geometry, shared by the spy and by every explicit navigation (j/k, a row click, "Show on page", the page a link lands on)
/** The reading anchor sits this far down the space below the site's fixed header (0 = right under it, 1 = the bottom of the viewport). */
export const ANCHOR_FRACTION = 0.22;
/** Bottom edge of the site's fixed header in px; 0 when there is none. Looks at the header element (`header.header`, `.page > header`), else Starlight's `--sl-nav-height`. */
export const siteHeaderBottom = (): number => {
  const hb = document.querySelector("header.header, .page > header")?.getBoundingClientRect().bottom;
  if (hb !== undefined) return Math.min(200, Math.max(0, hb));
  const m = /^([\d.]+)(px|rem)$/.exec(getComputedStyle(document.documentElement).getPropertyValue("--sl-nav-height").trim());
  return m ? Math.min(200, Number(m[1]) * (m[2] === "rem" ? 16 : 1)) : 0;
};
/** The reading anchor line, in px from the top of the viewport. */
export const anchorY = (headerBottom: number = siteHeaderBottom(), vh: number = innerHeight): number => Math.round(headerBottom + ANCHOR_FRACTION * (vh - headerBottom));
/** How far above the anchor a block's top is placed: its top lands just above the line, so the block spans it (a one-line block keeps half its height below). */
export const anchorOffset = (blockHeight: number): number => Math.min(24, Math.max(4, blockHeight / 2));

/**
 * Scroll `el` so its top sits just above the reading anchor. Uses scroll-margin-top, so the browser does the scrolling (smooth or instant)
 * and the site's own scroll-padding (its fixed header) is accounted for.
 */
export function alignToAnchor(el: Element, behavior: ScrollBehavior = "instant"): void {
  const e = el as HTMLElement;
  const pad = parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) || 0;
  const margin = Math.max(0, anchorY() - anchorOffset(e.getBoundingClientRect().height) - pad);
  const prev = e.style?.getPropertyValue("scroll-margin-top");
  e.style?.setProperty("scroll-margin-top", `${margin}px`);
  e.scrollIntoView({ block: "start", behavior });
  if (prev) e.style.setProperty("scroll-margin-top", prev);
  else e.style?.removeProperty("scroll-margin-top");
}

/**
 * Scroll-spy: which change is the reader looking at on the rendered page?
 *
 * The current change is the one whose block SPANS the reading anchor line (the innermost such block). With none there, the nearest
 * block below the anchor within the reading band (down to ~40% of the viewport), and failing that the last block above it. It is
 * observed with IntersectionObservers only (no scroll listeners, no layout reads while scrolling), batched in requestAnimationFrame.
 *
 * Buffers: the current change stays current for as long as it still spans the anchor; a different one must actually take over the
 * anchor and wait out a 250 ms dwell. An explicit navigation (j/k, a row click, "Show on page") PINS its choice until the reader
 * scrolls (wheel, touch, scroll keys, scrollbar) or the pinned block leaves the viewport: our own and the browser's smooth scrolling
 * never unpin. Blocks in hidden variants are never observed, and the spy pauses while the diff modal is open.
 */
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
  /** Bottom edge of the site's fixed header, in px. */
  headerBottom?(): number;
  now?(): number;
  /** Where the reader's own scrolling is heard. Default: window. */
  scrollEvents?: EventTarget;
}

/** Minimum time between two switches. */
export const DWELL_MS = 250;
/** The reading band, below the anchor, ends at this fraction of the viewport height. */
export const BAND_END = 0.4;
/** In the fallbacks a block must show at least this many px to count: a sliver at the edge of the screen is not "looking at it". */
export const MIN_VISIBLE_PX = 48;
const SCROLL_KEYS = new Set(["PageDown", "PageUp", "Home", "End", "ArrowDown", "ArrowUp", " ", "Spacebar"]);

interface ViewInfo {
  px: number;
  top: number;
  bottom: number;
}

export class ScrollSpy {
  private spanIO?: IntersectionObserver;
  private belowIO?: IntersectionObserver;
  private viewIO?: IntersectionObserver;
  private blocks: SpyBlock[] = [];
  private spanning = new Map<Element, number>(); // element -> height, for the blocks on the anchor line
  private below = new Map<Element, number>(); // element -> top, for the blocks in the band under the anchor
  private view = new Map<Element, ViewInfo>();
  private cur: string | null = null;
  private pinned: { key: string; seen: boolean } | null = null;
  private lastSwitch = -Infinity;
  private raf = 0;
  private timer = 0;
  private dead = false;
  private listening = false;
  private onResize = () => this.rebuild();

  constructor(private d: SpyDeps) {}

  get current() {
    return this.cur;
  }
  get isPinned() {
    return this.pinned !== null;
  }
  private now = () => (this.d.now ?? Date.now)();

  /** (Re)observe the page's change blocks, e.g. after the files, the page or the visible variant changed. */
  rebuild() {
    if (this.dead) return;
    this.disconnect();
    this.blocks = this.d.blocks();
    this.spanning.clear();
    this.below.clear();
    this.view.clear();
    if (this.cur && !this.blocks.some((b) => b.key === this.cur)) {
      // its block is gone (a tab or variant switch hid it): nothing is current any more, and the drawer must stop saying so
      this.cur = null;
      this.lastSwitch = -Infinity; // and whichever block shows next may take over at once
      this.d.onCurrent(null);
    }
    if (this.pinned && !this.blocks.some((b) => b.key === this.pinned!.key)) this.pinned = null;
    this.listen();
    const IO = (globalThis as { IntersectionObserver?: typeof IntersectionObserver }).IntersectionObserver;
    if (!IO || !this.blocks.length) return;
    const ay = anchorY(Math.max(0, Math.round(this.d.headerBottom?.() ?? 0)), innerHeight);
    const bandEnd = Math.max(ay + 40, Math.round(innerHeight * BAND_END));
    const line = (top: number, end: number) => `-${top}px 0px -${Math.max(0, innerHeight - end)}px 0px`;
    this.spanIO = new IO((es) => this.onSpan(es), { rootMargin: line(ay, ay + 1), threshold: 0 });
    this.belowIO = new IO((es) => this.onBelow(es), { rootMargin: line(ay + 1, bandEnd), threshold: 0 });
    this.viewIO = new IO((es) => this.onView(es), { threshold: [0, 0.25, 0.5, 0.75, 1] });
    for (const b of this.blocks) {
      this.spanIO.observe(b.el);
      this.belowIO.observe(b.el);
      this.viewIO.observe(b.el);
    }
    addEventListener("resize", this.onResize);
  }

  private onSpan(es: IntersectionObserverEntry[]) {
    for (const e of es) {
      if (e.isIntersecting) this.spanning.set(e.target, e.boundingClientRect.height ?? 0);
      else this.spanning.delete(e.target);
    }
    this.schedule();
  }
  private onBelow(es: IntersectionObserverEntry[]) {
    for (const e of es) {
      if (e.isIntersecting) this.below.set(e.target, e.boundingClientRect.top);
      else this.below.delete(e.target);
    }
    this.schedule();
  }
  private onView(es: IntersectionObserverEntry[]) {
    for (const e of es) {
      const r = e.boundingClientRect;
      this.view.set(e.target, { px: e.isIntersecting ? (e.intersectionRect?.height ?? Infinity) : 0, top: r?.top ?? 0, bottom: r?.bottom ?? 0 });
      const p = this.pinned;
      if (p && this.blocks.find((b) => b.el === e.target)?.key === p.key) {
        if (e.isIntersecting) p.seen = true;
        else if (p.seen) this.unpin(); // the pinned block left the viewport: let go
      }
    }
    this.schedule();
  }

  // ---- the reader scrolling (and not us): wheel, touch, scroll keys outside inputs, a drag on the page's scrollbar
  private listen() {
    if (this.listening) return;
    this.listening = true;
    const t = this.d.scrollEvents ?? window;
    t.addEventListener("wheel", this.onUser, { passive: true });
    t.addEventListener("touchmove", this.onUser, { passive: true });
    t.addEventListener("keydown", this.onKeyScroll as EventListener);
    t.addEventListener("pointerdown", this.onPointer as EventListener);
  }
  /** Wheel or touch on the PAGE (scrolling the drawer's own list says nothing about where the reader is on the page). */
  private onUser = (e: Event) => {
    if ((e.composedPath?.() ?? []).some((n) => (n as Element)?.localName === "pr-review-host")) return;
    this.unpin();
  };
  private onKeyScroll = (e: KeyboardEvent) => {
    if (!SCROLL_KEYS.has(e.key) || e.ctrlKey || e.metaKey || e.altKey) return;
    const path = (e.composedPath?.() ?? [e.target]) as Array<EventTarget | null>;
    for (const n of path) {
      const el = n as HTMLElement | null;
      if (!el || !("tagName" in el)) continue;
      if (/^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(el.tagName) || el.isContentEditable || el.localName === "pr-review-host") return; // typing, or the drawer's own keys
    }
    this.unpin();
  };
  /** A press on the page's own scrollbar lands on the root element; a drag there is a user scroll that fires no wheel event. */
  private onPointer = (e: PointerEvent) => {
    if (e.target === document.documentElement) this.unpin();
  };
  private unpin() {
    if (!this.pinned) return;
    this.pinned = null;
    this.lastSwitch = -Infinity;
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

  /** An explicit navigation made this change current: reflect it at once and pin it until the reader scrolls. */
  setCurrent(key: string | null) {
    if (this.dead) return;
    this.pinned = key ? { key, seen: false } : null;
    this.lastSwitch = this.now();
    this.apply(key);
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

  private keyOf(el: Element): string | undefined {
    return this.blocks.find((b) => b.el === el)?.key;
  }

  private candidate(): string | null {
    // 1. the block that spans the anchor (the innermost one when several do)
    let inner: { key: string; h: number } | undefined;
    for (const b of this.blocks) {
      const h = this.spanning.get(b.el);
      if (h !== undefined && (!inner || h < inner.h)) inner = { key: b.key, h };
    }
    if (inner) return inner.key;
    // 2. the nearest block below the anchor, inside the reading band
    let nearest: { key: string; top: number } | undefined;
    for (const b of this.blocks) {
      const top = this.below.get(b.el);
      if (top === undefined || (this.view.get(b.el)?.px ?? Infinity) < MIN_VISIBLE_PX) continue;
      if (!nearest || top < nearest.top) nearest = { key: b.key, top };
    }
    if (nearest) return nearest.key;
    // 3. the last block above the anchor
    const ay = anchorY(Math.round(this.d.headerBottom?.() ?? 0), innerHeight);
    let above: { key: string; bottom: number } | undefined;
    for (const b of this.blocks) {
      const v = this.view.get(b.el);
      if (v && v.bottom <= ay && (!above || v.bottom >= above.bottom)) above = { key: b.key, bottom: v.bottom };
    }
    return above?.key ?? null;
  }

  private evaluate() {
    if (this.dead || this.d.paused() || this.pinned) return;
    // the current change stays current while it still spans the anchor: a candidate has to actually take the anchor over
    const curEl = this.cur ? this.blocks.find((b) => b.key === this.cur)?.el : undefined;
    if (curEl && this.spanning.has(curEl)) return;
    const c = this.candidate();
    if (c === null || c === this.cur) return;
    const wait = this.lastSwitch + DWELL_MS - this.now();
    if (wait > 0) return this.later(wait);
    this.lastSwitch = this.now();
    this.apply(c);
  }

  private disconnect() {
    this.spanIO?.disconnect();
    this.belowIO?.disconnect();
    this.viewIO?.disconnect();
    this.spanIO = this.belowIO = this.viewIO = undefined;
    removeEventListener("resize", this.onResize);
  }

  dispose() {
    this.dead = true;
    cancelAnimationFrame(this.raf);
    clearTimeout(this.timer);
    this.disconnect();
    if (this.listening) {
      const t = this.d.scrollEvents ?? window;
      t.removeEventListener("wheel", this.onUser);
      t.removeEventListener("touchmove", this.onUser);
      t.removeEventListener("keydown", this.onKeyScroll as EventListener);
      t.removeEventListener("pointerdown", this.onPointer as EventListener);
      this.listening = false;
    }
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

  /** `force`: an explicit request (a keypress) skips the guards that protect a reader who is using the list. */
  reveal(row: HTMLElement, force = false) {
    if (!force && !this.allowed()) return false;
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
