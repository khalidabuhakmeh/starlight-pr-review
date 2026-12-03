/**
 * The source diff of one change in a large modal: the drawer is too narrow to read a diff in, so a change opens here.
 * Header: file, path, status, +/-, "Change k of N", prev/next (j/k cross files), Show on page, file actions, close.
 * Body: the full-width diff (unified or side by side, wrapped or scrolling sideways). Lines comment through the drawer's composer.
 */
import type { ApiDiffHunk, ApiFile, ApiHunk, DiffResponse } from "../shared/api.js";
import { button, h, iconButton } from "./dom.js";
import { disposeHunkDiff, frontmatterSummary, renderDiffNote, renderHunkDiff, type DiffLoader } from "./diff-view.js";
import { shortcutFor } from "./keys.js";
import { hunkRendering } from "./rendered.js";
import { describeLines } from "./hunk-lines.js";
import { fileTitle } from "./panel.js";
import { local } from "./storage.js";

export const WRAP_KEY = "pr-review:diff-wrap";
export const SPLIT_KEY = "pr-review:diff-split";
const STATUS_WORD: Record<string, string> = { added: "Added", modified: "Modified", renamed: "Renamed", removed: "Deleted", copied: "Copied", changed: "Modified", unchanged: "Unchanged" };

export interface ChangeRefLite {
  path: string;
  hunkIndex: number;
}

export interface DiffModalDeps {
  /** Where the modal is mounted (the drawer's shadow root). */
  root: ShadowRoot | HTMLElement;
  loader: DiffLoader;
  files(): ApiFile[];
  /** Every change in review order, across files: what j / k walk through. */
  changes(): ChangeRefLite[];
  canComment(path: string): boolean;
  onLineComment(path: string, side: "LEFT" | "RIGHT", line: number, text: string): void;
  commentOnFile(path: string): void;
  /** Called after the modal closed: scroll to and highlight the change on the page (switching a hidden variant first). */
  showOnPage(file: ApiFile, hunk: ApiHunk): void;
  /** Width in px the drawer occupies; the modal leaves it uncovered while a comment is being written. */
  reserve(): number;
  /** The comment composer shown beside the modal, when open: Tab moves modal toolbar → diff → composer (then back to the toolbar). */
  composerEl?(): HTMLElement | null;
  /** Where focus goes when the opener is gone (its row was re-rendered). */
  restoreFocus?(path: string, hunkIndex: number): HTMLElement | null;
  /** The modal closed (after focus went back). */
  onClose?(): void;
}

let seq = 0;

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';
const reducedMotion = () => typeof matchMedia !== "function" || matchMedia("(prefers-reduced-motion: reduce)").matches;

export const removedCount = (hk: ApiHunk): number => hk.removed.reduce((n, r) => n + r.count, 0);
export const linesLabel = (hk: ApiHunk, file?: ApiFile): string => describeLines(hk, file);

export class DiffModal {
  private wrap?: HTMLElement;
  private dlg?: HTMLElement;
  private body?: HTMLElement;
  private opener?: HTMLElement;
  private cur?: ChangeRefLite;
  private data?: { path: string; hunk?: ApiDiffHunk; error?: unknown };
  private gen = 0;
  private composing = false;
  private prevOverflow = "";
  private widgets = new Set<HTMLElement>();
  private wrapOn: boolean;
  private splitOn: boolean;

  constructor(private d: DiffModalDeps) {
    this.wrapOn = local().getItem(WRAP_KEY) !== "0"; // wrapped unless switched off: prose lines are long
    this.splitOn = local().getItem(SPLIT_KEY) === "1";
  }

  get isOpen() {
    return !!this.wrap;
  }
  get current(): ChangeRefLite | undefined {
    return this.cur;
  }

  open(path: string, hunkIndex: number, opener?: HTMLElement) {
    if (!this.wrap) {
      this.opener = opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : undefined);
      this.mount();
    }
    this.cur = { path, hunkIndex };
    this.render();
  }

  /** The PR head moved: show the same change again from fresh data. */
  refresh() {
    if (this.cur && this.wrap) this.render();
  }

  private mount() {
    const wrap = (this.wrap = h("div", "dm-wrap"));
    const dlg = (this.dlg = h("div", "dm"));
    dlg.setAttribute("role", "dialog");
    dlg.setAttribute("aria-modal", "true");
    dlg.tabIndex = -1;
    wrap.append(dlg);
    wrap.addEventListener("pointerdown", (e) => {
      if (e.target === wrap) this.close();
    });
    // document-level, so Tab (or a stray focus) outside the dialog cannot bypass the trap
    document.addEventListener("keydown", this.onTrap, true);
    document.addEventListener("focusin", this.onFocusIn, true);
    document.addEventListener("keydown", this.onKey);
    this.prevOverflow = document.documentElement.style.overflow;
    document.documentElement.style.overflow = "hidden"; // no page scroll behind it
    this.d.root.append(wrap);
  }

  private inside(path: EventTarget[] | undefined, target: EventTarget | null): boolean {
    const dlg = this.dlg;
    return !!dlg && (path ? path.includes(dlg) : dlg.contains(target as Node | null));
  }

  /** A stable place for focus when the element that had it is gone (the diff body, else the dialog itself). */
  focusInside() {
    const t = this.body ?? this.dlg;
    if (t) {
      if (!t.hasAttribute("tabindex")) t.tabIndex = -1;
      t.focus({ preventScroll: true });
    }
  }

  /** While modal (not beside the composer), focus cannot leave the dialog: it is pulled back. */
  private onFocusIn = (e: FocusEvent) => {
    if (!this.wrap || this.composing || !this.dlg) return;
    if (this.inside(e.composedPath?.(), e.target)) return;
    this.focusInside();
  };

  /** Tab stays inside the dialog, wherever focus is (not while a comment is being written in the drawer beside it). */
  private onTrap = (e: KeyboardEvent) => {
    if (e.key !== "Tab" || !this.dlg || !this.wrap) return;
    if (this.composing) return this.beside(e);
    if (!this.inside(e.composedPath?.(), e.target)) {
      e.preventDefault();
      this.focusInside();
      return;
    }
    const items = [...this.dlg.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((x) => !x.hidden && !x.closest("[hidden]"));
    if (!items.length) {
      e.preventDefault();
      return;
    }
    const first = items[0]!;
    const last = items[items.length - 1]!;
    const active = (this.dlg.getRootNode() as Document | ShadowRoot).activeElement;
    if (e.shiftKey && (active === first || active === this.dlg || !this.dlg.contains(active))) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && (active === last || !this.dlg.contains(active))) {
      e.preventDefault();
      first.focus();
    }
  };

  /** Beside the composer there is no trap, but the order is fixed: modal toolbar, diff, then the composer, and round again. Elsewhere Tab keeps its natural order. */
  private beside(e: KeyboardEvent) {
    const dlg = this.dlg!;
    const comp = this.d.composerEl?.();
    if (!comp || comp.hidden) return;
    const vis = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((x) => !x.hidden && !x.closest("[hidden]"));
    const ring = [...vis(dlg), ...vis(comp)];
    if (!ring.length) return;
    const active = (dlg.getRootNode() as Document | ShadowRoot).activeElement as HTMLElement | null;
    const at = active ? ring.indexOf(active) : -1;
    if (at < 0 && !(active && (active === dlg || active === this.body || dlg.contains(active) || comp.contains(active)))) return; // focus is elsewhere (the drawer's own controls): natural order
    const from = at >= 0 ? at : active && comp.contains(active) ? ring.length - 1 : 0; // a container with tabindex=-1: start from its edge
    const to = (from + (e.shiftKey ? -1 : 1) + ring.length) % ring.length;
    e.preventDefault();
    ring[to]!.focus();
  }

  /** j / k step through changes; never while typing (the composer's textarea is editable, so shortcutFor says no). */
  private onKey = (e: KeyboardEvent) => {
    if (!this.wrap) return;
    const s = shortcutFor(e);
    if (s === "highlight") {
      e.preventDefault();
      this.flashHunk();
      return;
    }
    if (s !== "next" && s !== "prev") return;
    e.preventDefault();
    this.step(s === "next" ? 1 : -1);
  };

  /** `h`: bring the hunk back to the top of the body and emphasize it briefly (a static tint under reduced motion). */
  private flashTimer = 0;
  private flashHunk() {
    const body = this.body;
    const frame = body?.querySelector<HTMLElement>(".pdv-frame, .pdv-note");
    if (!body || !frame) return;
    body.scrollTo?.({ top: 0, behavior: reducedMotion() ? "auto" : "smooth" });
    frame.removeAttribute("data-flash");
    void frame.offsetWidth; // restart the animation on a quick second press
    frame.setAttribute("data-flash", "");
    window.clearTimeout(this.flashTimer);
    this.flashTimer = window.setTimeout(() => frame.removeAttribute("data-flash"), 1200);
  }

  private index(): number {
    const c = this.cur;
    return c ? this.d.changes().findIndex((x) => x.path === c.path && x.hunkIndex === c.hunkIndex) : -1;
  }
  step(dir: 1 | -1) {
    const list = this.d.changes();
    const at = this.index();
    const to = at + dir;
    if (at < 0 || to < 0 || to >= list.length) return;
    this.cur = { path: list[to]!.path, hunkIndex: list[to]!.hunkIndex };
    this.render();
  }

  /** While a comment is written the drawer is uncovered and the modal gives up its focus trap. */
  setComposing(on: boolean) {
    this.composing = on;
    if (!this.wrap) return;
    this.wrap.classList.toggle("beside", on);
    this.wrap.style.right = on ? `${this.d.reserve()}px` : "";
    this.dlg?.setAttribute("aria-modal", on ? "false" : "true");
    // back to modal: if focus was left behind (the control that had it is gone), bring it inside
    if (!on && this.dlg) {
      const a = (this.dlg.getRootNode() as Document | ShadowRoot).activeElement;
      if (!a || !this.dlg.contains(a)) this.focusInside();
    }
  }

  close() {
    const wrap = this.wrap;
    if (!wrap) return;
    this.wrap = undefined;
    this.gen++;
    document.removeEventListener("keydown", this.onKey);
    document.removeEventListener("keydown", this.onTrap, true);
    document.removeEventListener("focusin", this.onFocusIn, true);
    document.documentElement.style.overflow = this.prevOverflow;
    this.disposeWidgets();
    window.clearTimeout(this.slowTimer);
    window.clearTimeout(this.flashTimer);
    const cur = this.cur;
    const back = this.opener?.isConnected ? this.opener : cur ? this.d.restoreFocus?.(cur.path, cur.hunkIndex) : null;
    this.opener = undefined;
    this.dlg = this.body = undefined;
    this.composing = false;
    if (reducedMotion()) wrap.remove();
    else {
      wrap.classList.add("closing");
      window.setTimeout(() => wrap.remove(), 140);
    }
    back?.focus();
    this.d.onClose?.();
  }

  dispose() {
    this.close();
  }

  private disposeWidgets() {
    for (const w of this.widgets) disposeHunkDiff(w);
    this.widgets.clear();
  }

  private render() {
    const dlg = this.dlg;
    const cur = this.cur;
    if (!dlg || !cur) return;
    const file = this.d.files().find((f) => f.path === cur.path);
    const hk = file?.hunks.find((x) => x.index === cur.hunkIndex);
    const id = `dm${++seq}`;
    const mine = ++this.gen;
    this.disposeWidgets();
    if (!file || !hk) {
      dlg.replaceChildren(h("div", "dm-body", "The PR was updated, and this change is no longer in the review."), button("Close", () => this.close()));
      return;
    }
    const list = this.d.changes();
    const at = this.index();

    const head = h("header", "dm-head");
    const title = h("h2", "dm-title", fileTitle(file));
    title.id = `${id}-t`;
    const chip = h("span", `chip chip-${file.status}`, STATUS_WORD[file.status] ?? "Modified");
    const path = h("div", "dm-path", file.path);
    path.title = file.path;
    const pos = h("span", "dm-pos", `Change ${hk.index + 1} of ${file.hunks.length} · ${linesLabel(hk, file)}`);
    pos.id = `${id}-p`;
    const stat = h("span", "dm-stat");
    stat.append(h("span", "add", `+${hk.addedLines.length}`), " ", h("span", "del", `−${removedCount(hk)}`));
    stat.title = `This change: ${hk.addedLines.length} added, ${removedCount(hk)} removed. The file: +${file.additions} −${file.deletions}`;
    dlg.setAttribute("aria-labelledby", `${id}-t ${id}-p`);

    const meta = h("div", "dm-meta");
    meta.append(chip, stat, pos);
    const sum = frontmatterSummary(hk as never);
    if (hk.region === "frontmatter") meta.append(h("span", "tag tag-fm", "Frontmatter"), ...(sum ? [h("span", "tag-sum", sum)] : []));
    else {
      const r = hunkRendering(document, file.path, hk);
      if (r.state === "none") meta.append(h("span", "tag tag-src", "Source only"));
      else if (r.state === "other-version") meta.append(h("span", "tag tag-src", "Other version"), h("span", "tag-sum", r.label));
    }

    const titles = h("div", "dm-titles");
    const t1 = h("div", "dm-t1");
    t1.append(title);
    titles.append(t1, path);

    const actions = h("div", "dm-actions");
    const prev = button("Prev", () => this.step(-1), "dm-prev");
    const next = button("Next", () => this.step(1), "dm-next");
    prev.disabled = at <= 0;
    next.disabled = at < 0 || at >= list.length - 1;
    prev.title = "Previous change (k)";
    next.title = "Next change (j)";
    prev.setAttribute("aria-keyshortcuts", "k");
    next.setAttribute("aria-keyshortcuts", "j");
    const seg = h("div", "seg");
    seg.append(prev, next);
    const show = button("Show on page", () => {
      this.close();
      this.d.showOnPage(file, hk);
    }, "show-on-page");
    const rr = hk.region === "frontmatter" || !file.isPage ? undefined : hunkRendering(document, file.path, hk);
    const onThisPage = !!file.url && location.pathname.replace(/\/?$/, "/") === file.url.replace(/\/?$/, "/");
    if (hk.region === "frontmatter" || !file.isPage || !file.url) {
      show.disabled = true;
      show.title = "Nothing on the rendered page shows this change";
    } else if (onThisPage && rr?.state === "none") {
      show.disabled = true;
      show.title = "Nothing on this page shows this change; it is source only";
    } else show.title = rr?.state === "other-version" ? `Switch to ${rr.label}, then highlight it on the page` : "Close this and highlight the change on the page";
    const onFile = button("Comment on the file", () => this.d.commentOnFile(file.path), "link-btn");
    const gh = h("a", "link-btn", "Open on GitHub");
    gh.href = file.diffUrl;
    gh.target = "_blank";
    gh.rel = "noopener noreferrer";
    const close = iconButton("close", "Close diff", () => this.close(), "x dm-close");
    close.title = "Close (Esc)";
    actions.append(seg, show, onFile, gh, close);
    head.append(titles, actions, meta);

    const tools = h("div", "dm-tools");
    const wrapBox = this.toggle("Wrap lines", this.wrapOn && !this.splitOn, (v) => {
      this.wrapOn = v;
      local().setItem(WRAP_KEY, v ? "1" : "0");
      this.paint(file, hk, mine);
    });
    const splitBox = this.toggle("Side-by-side", this.splitOn, (v) => {
      this.splitOn = v;
      local().setItem(SPLIT_KEY, v ? "1" : "0");
      wrapBox.input.checked = this.wrapOn || v;
      wrapBox.input.disabled = v;
      wrapBox.label.title = v ? "Side by side always wraps" : "";
      this.paint(file, hk, mine);
    });
    wrapBox.input.disabled = this.splitOn;
    if (this.splitOn) wrapBox.input.checked = true;
    tools.append(wrapBox.label, splitBox.label, h("span", "grow"), h("span", "meta", "j / k: next and previous change"));

    const body = (this.body = h("div", "dm-body"));
    this.showLoading(body, mine);
    dlg.replaceChildren(head, tools, body);
    this.data = undefined;
    this.d.loader.load(file.path).then(
      (resp: DiffResponse) => {
        if (mine !== this.gen) return;
        this.data = { path: file.path, hunk: resp.hunks.find((x) => x.index === hk.index) };
        this.paint(file, hk, mine);
      },
      (e: { status?: number; error?: string; details?: { diffUrl?: string } }) => {
        if (mine !== this.gen) return;
        this.data = { path: file.path, error: e };
        this.paint(file, hk, mine);
      },
    );
    if (!this.composing) close.focus();
  }

  /** The frame is already open: say so, with a skeleton where the diff will be. A single polite "Loading diff" only if it takes over a second. */
  private showLoading(body: HTMLElement, mine: number) {
    body.setAttribute("aria-busy", "true");
    const note = h("div", "dm-loading");
    note.append(h("span", "dm-loading-text", "Loading diff…"));
    const sk = h("div", "dm-skeleton");
    sk.setAttribute("aria-hidden", "true");
    for (const w of [62, 88, 74, 50, 80, 68]) sk.append(Object.assign(h("div", "dm-skel"), { style: `width:${w}%` }));
    body.replaceChildren(note, sk);
    window.clearTimeout(this.slowTimer);
    this.slowTimer = window.setTimeout(() => {
      if (mine !== this.gen || !this.body?.hasAttribute("aria-busy")) return;
      const live = h("div", "sr-only");
      live.setAttribute("role", "status");
      this.body.append(live);
      live.textContent = "Loading diff";
    }, 1000);
  }
  private slowTimer = 0;

  private toggle(text: string, on: boolean, change: (v: boolean) => void) {
    const label = h("label", "opt dm-toggle");
    const input = h("input");
    input.type = "checkbox";
    input.checked = on;
    input.addEventListener("change", () => change(input.checked));
    label.append(input, text);
    return { label, input };
  }

  /** (Re)draw the diff body from the loaded data; a toggle only repaints, it never refetches. */
  private paint(file: ApiFile, hk: ApiHunk, mine: number) {
    const body = this.body;
    const data = this.data;
    if (!body || !data || mine !== this.gen) return;
    this.disposeWidgets();
    window.clearTimeout(this.slowTimer);
    body.removeAttribute("aria-busy");
    const e = data.error as { status?: number; error?: string; details?: { diffUrl?: string } } | undefined;
    if (e) {
      if (e.status === 413) {
        body.replaceChildren(renderDiffNote("This file's diff is too large to show here.", e.details?.diffUrl ? { href: e.details.diffUrl, label: "Open on GitHub" } : undefined));
        return;
      }
      const note = renderDiffNote(`Couldn't load the diff: ${e.error ?? "unknown error"}`);
      note.append(" ", button("Retry", () => this.render(), "dm-retry"));
      body.replaceChildren(note);
      return;
    }
    if (!data.hunk) {
      body.replaceChildren(renderDiffNote("This change is not in the diff the server loaded. Refresh the review to see it."));
      return;
    }
    const w = renderHunkDiff(data.hunk, {
      wrap: this.wrapOn || this.splitOn,
      split: this.splitOn,
      canComment: () => this.d.canComment(file.path),
      onLineComment: (side, line, text) => this.d.onLineComment(file.path, side, line, text),
    });
    this.widgets.add(w);
    body.replaceChildren(w);
    void hk;
  }
}
