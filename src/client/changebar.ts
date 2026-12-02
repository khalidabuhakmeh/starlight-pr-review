/** Floating "Viewed / Mark viewed & next / Next unviewed" bar next to the highlighted change (drawer overlay layer). */
import { button, h, icon } from "./dom.js";
import type { Target } from "./nav.js";

export interface BarActions {
  /** Is the change viewed right now? */
  isViewed(): boolean;
  toggle(): void;
  markAndNext(): void;
  next(): void;
  /** Open the source diff of this change in the drawer. */
  diff?(): void;
  /** Message to show instead of the buttons (e.g. "All changes viewed"), if any. */
  message(): string | null;
}

export class ChangeBar {
  private el?: HTMLElement;
  private target?: Target;
  private actions?: BarActions;
  private raf = 0;
  private on = false;
  private dead = false;

  constructor(
    private layer: HTMLElement,
    /** Right-most x of the visible page area (drawer's left edge minus a margin; the full width when collapsed). */
    private limit: () => number,
  ) {}

  reposition() {
    this.place();
  }

  show(target: Target, actions: BarActions) {
    if (this.dead) return;
    this.target = target;
    this.actions = actions;
    if (!this.on) {
      this.on = true;
      addEventListener("scroll", this.upd, true);
      addEventListener("resize", this.upd);
    }
    this.render();
  }

  /** Re-render the content (viewed state changed) without moving. */
  render() {
    if (this.dead || !this.target || !this.actions) return;
    const a = this.actions;
    const bar = h("div", "changebar");
    bar.setAttribute("role", "group");
    bar.setAttribute("aria-label", "Review this change");
    const msg = a.message();
    if (msg) bar.append(h("span", "msg", msg));
    else {
      const primary = button(a.isViewed() ? "Next unviewed →" : "Mark viewed & next →", () => (a.isViewed() ? a.next() : a.markAndNext()), "primary");
      primary.title = a.isViewed() ? "Go to the next unviewed change (j)" : "Mark this change viewed and go to the next unviewed one";
      const t = button("Viewed", () => a.toggle());
      if (a.isViewed()) t.prepend(icon("check"), " ");
      t.setAttribute("aria-pressed", String(a.isViewed()));
      t.title = "Toggle viewed (v)";
      bar.append(primary, t);
      if (a.diff) {
        const d = button("Diff", () => a.diff!());
        d.title = "Show the source diff of this change (d)";
        d.prepend(icon("code"), " ");
        bar.append(d);
      }
      if (!a.isViewed()) bar.append(button("Next unviewed", () => a.next()));
    }
    const x = button("", () => this.hide());
    x.classList.add("cb-x");
    x.append(icon("close"));
    bar.append(x);
    bar.lastElementChild!.setAttribute("aria-label", "Dismiss");
    this.el?.remove();
    this.el = bar;
    this.layer.append(bar);
    this.place();
  }

  private upd = () => {
    cancelAnimationFrame(this.raf);
    this.raf = requestAnimationFrame(() => this.place());
  };

  private place() {
    const el = this.el;
    const t = this.target;
    if (this.dead || !el || !t) return;
    const els = t.lines.length ? t.lines : [t.el];
    let top = Infinity;
    let bottom = -Infinity;
    let right = -Infinity;
    for (const e of els) {
      const r = e.getBoundingClientRect();
      top = Math.min(top, r.top);
      bottom = Math.max(bottom, r.bottom);
      right = Math.max(right, r.right);
    }
    if (bottom < 0 || top > innerHeight) {
      el.hidden = true;
      return;
    }
    el.hidden = false;
    const w = el.offsetWidth || 260;
    const hgt = el.offsetHeight || 30;
    const GAP = 10; // clear of the highlight's stroke
    const limit = this.limit();
    // right-aligned to the block, never under the drawer, always inside the viewport
    const left = Math.max(8, Math.min(right - w, limit - w - 4));
    // preferred: just below the block (where the reader's eyes are after the change); flip above only when that does not fit
    const below = bottom + GAP;
    const above = top - GAP - hgt;
    let y: number;
    if (below + hgt <= innerHeight - 8) y = below;
    else if (above >= 4) y = above;
    else y = Math.max(4, innerHeight - hgt - 8); // the block fills the viewport: dock at the bottom edge
    el.style.left = `${left}px`;
    el.style.top = `${y}px`;
  }

  hide() {
    this.el?.remove();
    this.el = undefined;
    this.target = undefined;
    if (this.on) {
      this.on = false;
      removeEventListener("scroll", this.upd, true);
      removeEventListener("resize", this.upd);
    }
    cancelAnimationFrame(this.raf);
  }

  dispose() {
    this.dead = true;
    this.hide();
  }
}
