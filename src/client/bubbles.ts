/** Thread bubbles in the gutter: where a teammate's thread anchors on the page (RIGHT side, current line), drawn in the overlay layer. */
import type { ApiReviewThread, ApiState } from "../shared/api.js";
import { avatar } from "./avatar.js";
import { h } from "./dom.js";
import { findTarget, normPath } from "./nav.js";

interface Placed {
  el: Element;
  threads: ApiReviewThread[];
}

/** Threads that can sit on this page's blocks: LINE threads on the new side, still current, with a line. Outdated ones live in the panel only. */
export function anchorable(t: ApiReviewThread): boolean {
  return t.subjectType === "LINE" && t.diffSide === "RIGHT" && !t.isOutdated && t.line != null;
}

export class ThreadBubbles {
  private nodes: Array<{ btn: HTMLButtonElement; p: Placed }> = [];
  private raf = 0;
  private on = false;

  constructor(
    private layer: HTMLElement,
    private getThreads: () => ApiReviewThread[],
    private getState: () => ApiState | undefined,
    /** Right-most x of the visible page area. */
    private limit: () => number,
    private onOpen: (threadId: string) => void,
  ) {}

  start() {
    if (this.on) return;
    this.on = true;
    addEventListener("scroll", this.upd, true);
    addEventListener("resize", this.upd);
    this.rebuild();
  }
  stop() {
    this.on = false;
    removeEventListener("scroll", this.upd, true);
    removeEventListener("resize", this.upd);
    cancelAnimationFrame(this.raf);
    this.clear();
  }
  private clear() {
    this.nodes.forEach((n) => n.btn.remove());
    this.nodes = [];
  }

  /** Re-anchor every thread to a block of the current page (after threads or state changed). */
  rebuild() {
    if (!this.on) return;
    this.clear();
    const s = this.getState();
    if (!s) return;
    const page = normPath(location.pathname);
    const byEl = new Map<Element, Placed>();
    for (const t of this.getThreads()) {
      if (!anchorable(t)) continue;
      const f = s.files.find((x) => x.path === t.path);
      if (!f?.url || normPath(f.url) !== page) continue;
      const tg = findTarget(document, t.path, { newStart: t.line!, newEnd: t.line!, removed: [] });
      const el = tg?.lines[0] ?? tg?.el;
      if (!el) continue;
      const p = byEl.get(el) ?? { el, threads: [] };
      p.threads.push(t);
      byEl.set(el, p);
    }
    for (const p of byEl.values()) {
      const first = p.threads[0]!;
      const open = p.threads.filter((t) => !t.isResolved);
      const btn = h("button", `bubble${open.length ? "" : " resolved"}`);
      btn.type = "button";
      const author = first.comments[0]?.author ?? { login: "ghost", avatarUrl: "" };
      btn.append(avatar(author, 18));
      if (p.threads.length > 1) btn.append(h("span", "bubble-n", String(p.threads.length)));
      const who = p.threads.map((t) => `@${t.comments[0]?.author.login ?? "ghost"}`).join(", ");
      btn.setAttribute("aria-label", `${p.threads.length} review thread${p.threads.length === 1 ? "" : "s"} here, from ${who}${open.length ? "" : " (all resolved)"}`);
      btn.title = btn.getAttribute("aria-label")!;
      btn.addEventListener("click", () => this.onOpen((open[0] ?? first).id));
      this.layer.append(btn);
      this.nodes.push({ btn, p });
    }
    this.place();
  }

  reposition() {
    this.place();
  }

  private upd = () => {
    cancelAnimationFrame(this.raf);
    this.raf = requestAnimationFrame(() => this.on && this.place());
  };

  private place() {
    const limit = this.limit() - 26;
    for (const { btn, p } of this.nodes) {
      if (!p.el.isConnected) {
        btn.hidden = true;
        continue;
      }
      const r = p.el.getBoundingClientRect();
      if (r.bottom < 0 || r.top > innerHeight || r.width === 0 || r.left >= this.limit()) {
        btn.hidden = true;
        continue;
      }
      btn.hidden = false;
      btn.style.left = `${Math.min(r.right + 6, limit)}px`;
      btn.style.top = `${Math.max(2, r.top)}px`;
    }
  }
}
