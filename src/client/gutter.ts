/** Hover "+" gutter, drawn in the drawer's own layer. Reads site geometry; never writes to site DOM. */
import { ATTR_CODE_LINES, ATTR_LINES, ATTR_SRC } from "../shared/attrs.js";
import { button } from "./dom.js";
import { clientAdapter } from "./adapter.js";
import { codeLineMap, parseRange } from "./nav.js";
import type { Ctx } from "./ctx.js";
import { rangeLabel, shortPath } from "./ctx.js";

export interface GutterTarget {
  path: string;
  start: number;
  end: number;
  el: Element;
  kind: "block" | "code";
  /** Rendered text of the target, whitespace-collapsed (code lines keep their text), ≤ 300 chars. */
  quote: string;
  label: string;
}

const TAGGED = `[${ATTR_SRC}][${ATTR_LINES}]`;
const MAX_QUOTE = 300;

export function renderedText(el: Element): string {
  if (el.matches("img")) return (el.getAttribute("alt") ?? "").trim();
  if (el.hasAttribute(ATTR_CODE_LINES)) return [...el.querySelectorAll(clientAdapter().codeLineSelector)].map((l) => l.textContent ?? "").join("\n");
  const c = el.cloneNode(true) as Element; // a detached copy: the site DOM is untouched
  c.querySelectorAll("[data-shb-badge], .sl-anchor-link, script, style").forEach((n) => n.remove());
  return (c.textContent ?? "").replace(/\s+/g, " ").trim();
}

export function truncate(s: string, n = MAX_QUOTE): string {
  const t = s.trim();
  return t.length <= n ? t : t.slice(0, n - 1).trimEnd() + "…";
}

/** The comment target for the element under the pointer: a code line inside an EC block, else the innermost tagged block. */
export function targetFromElement(start: Element | null): GutterTarget | null {
  const block = start?.closest(TAGGED);
  if (!block) return null;
  const path = block.getAttribute(ATTR_SRC)!;
  const range = parseRange(block.getAttribute(ATTR_LINES));
  if (!range) return null;
  const lineEl = start!.closest(clientAdapter().codeLineSelector);
  if (lineEl && block.contains(lineEl) && block.hasAttribute(ATTR_CODE_LINES)) {
    const hit = codeLineMap(block)?.find((m) => m.el === lineEl);
    if (hit) {
      return { path, start: hit.line, end: hit.line, el: lineEl, kind: "code", quote: truncate(lineEl.textContent ?? ""), label: `${shortPath(path)}:${hit.line}` };
    }
  }
  return {
    path,
    start: range[0],
    end: range[1],
    el: block,
    kind: "block",
    quote: truncate(renderedText(block)),
    label: `${shortPath(path)}:${rangeLabel(range[0], range[1])}`,
  };
}

export class Gutter {
  private btn: HTMLButtonElement;
  private cur?: GutterTarget;
  private ptr = { x: 0, y: 0 };
  private raf = 0;
  private on = false;
  private stopped = false;

  constructor(
    private ctx: Ctx,
    private host: Element,
    private onPick: (t: GutterTarget) => void,
  ) {
    this.btn = button("+", () => this.cur && this.onPick(this.cur), "gutter-btn");
    this.btn.hidden = true;
    this.btn.setAttribute("aria-label", "Add review comment");
    ctx.layer.append(this.btn);
  }

  start() {
    if (this.on || this.stopped) return;
    this.on = true;
    document.addEventListener("mousemove", this.move, { passive: true });
    addEventListener("scroll", this.reposition, true);
    addEventListener("resize", this.reposition);
  }
  /** Idempotent and final: start() is a no-op afterwards. */
  stop() {
    this.stopped = true;
    this.on = false;
    document.removeEventListener("mousemove", this.move);
    removeEventListener("scroll", this.reposition, true);
    removeEventListener("resize", this.reposition);
    cancelAnimationFrame(this.raf);
    this.btn.remove();
  }

  private move = (e: MouseEvent) => {
    this.ptr = { x: e.clientX, y: e.clientY };
    cancelAnimationFrame(this.raf);
    this.raf = requestAnimationFrame(() => this.on && this.update());
  };
  /** Re-place after the drawer was resized, collapsed or expanded. */
  reposition = () => {
    if (!this.on) return;
    cancelAnimationFrame(this.raf);
    this.raf = requestAnimationFrame(() => this.on && this.place());
  };

  private update() {
    if (!this.on) return;
    const { x, y } = this.ptr;
    const stack = document.elementsFromPoint(x, y);
    const top = stack[0];
    const inside = (r: DOMRect, pad = 0) => x >= r.left - pad && x <= r.right + pad && y >= r.top - pad && y <= r.bottom + pad;
    if (top === this.host) {
      // over the drawer or the "+" itself: keep the button only while the pointer is on it
      if (!this.btn.hidden && inside(this.btn.getBoundingClientRect(), 4)) return;
      return this.hide();
    }
    // travelling through the margin towards the button: keep the current target (the code padding of an EC block
    // would otherwise re-target the whole block on the way)
    if (this.cur && this.cur.el.isConnected) {
      const r = this.cur.el.getBoundingClientRect();
      if (x < r.left + 2 && x > r.left - 44 && y >= r.top - 4 && y <= r.bottom + 4) return;
    }
    const t = targetFromElement(top ?? null);
    if (t) {
      if (this.cur?.el !== t.el) this.cur = t;
      return this.place();
    }
    this.hide();
  }

  hide() {
    this.cur = undefined;
    this.btn.hidden = true;
  }

  private place() {
    const c = this.cur;
    if (!c || !c.el.isConnected) return this.hide();
    const r = c.el.getBoundingClientRect();
    const left = Math.max(2, r.left - 30);
    if (r.bottom < 0 || r.top > innerHeight || left + 26 > this.ctx.visibleRight()) return this.hide();
    const gate = this.ctx.gate(c.path);
    this.btn.hidden = false;
    this.btn.classList.toggle("blocked", !gate.ok);
    this.btn.title = gate.ok ? `Comment on ${c.label}` : gate.reason;
    this.btn.setAttribute("aria-label", gate.ok ? `Add review comment on ${c.label}` : `Add review comment (unavailable: ${gate.reason})`);
    this.btn.setAttribute("aria-disabled", String(!gate.ok));
    this.btn.style.left = `${left}px`;
    this.btn.style.top = `${Math.max(2, r.top + 1)}px`;
  }
}

