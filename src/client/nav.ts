/** Change/section navigation. Pure DOM lookups (testable in jsdom) plus the highlight overlay. Never mutates site elements. */
import { alignToAnchor } from "./spy.js";
import { codeSourceLine } from "../adapters/defaults.js";
import { clientAdapter } from "./adapter.js";
import { ATTR_CODE_LINES, ATTR_HEADING_LINE, ATTR_LINES, ATTR_SRC } from "../shared/attrs.js";
import type { ApiHunk } from "../shared/api.js";
import { setDirection, type Direction } from "./vt.js";
import { session } from "./storage.js";
import { flushViewed } from "./viewed-flush.js";

export const GOTO_KEY = "pr-review:goto";
export const CURSOR_KEY = "pr-review:cursor";

export interface Target {
  /** The block to scroll to / box around (an EC root or a tagged native element). */
  el: Element;
  /** Specific code lines inside an EC root, when the change maps onto them. */
  lines: Element[];
}

export function parseRange(v: string | null): [number, number] | null {
  if (!v) return null;
  const m = /^(\d+)(?:-(\d+))?$/.exec(v.trim());
  if (!m) return null;
  const a = Number(m[1]);
  return [a, m[2] ? Number(m[2]) : a];
}

export const isPureDeletion = (h: Pick<ApiHunk, "newStart" | "newEnd">) => h.newEnd < h.newStart;

function tagged(root: ParentNode, path: string): Element[] {
  return [...root.querySelectorAll(`[${ATTR_SRC}][${ATTR_LINES}]`)].filter((e) => e.getAttribute(ATTR_SRC) === path);
}

/** Source line of each rendered code line in a code block root, using the adapter rule. */
export function codeLineMap(root: Element): Array<{ el: Element; line: number }> | null {
  const range = parseRange(root.getAttribute(ATTR_LINES));
  const total = Number(root.getAttribute(ATTR_CODE_LINES));
  if (!range || !Number.isFinite(total) || !root.hasAttribute(ATTR_CODE_LINES)) return null;
  const a = clientAdapter();
  const lines = [...root.querySelectorAll(a.codeLineSelector)];
  return lines.map((el, i) => ({ el, line: codeSourceLine(a, range[0], total, lines.length, i) }));
}

export function findTarget(root: ParentNode, path: string, hunk: Pick<ApiHunk, "newStart" | "newEnd" | "removed">): Target | null {
  const els = tagged(root, path);
  if (!els.length) return null;
  const ranged = els.map((el) => ({ el, r: parseRange(el.getAttribute(ATTR_LINES)) as [number, number] })).filter((x) => x.r);
  let hit: { el: Element; r: [number, number] } | undefined;
  let lo = hunk.newStart;
  let hi = hunk.newEnd;
  if (isPureDeletion(hunk)) {
    const after = hunk.removed[0]?.afterNewLine ?? hunk.newEnd;
    lo = hi = after;
    // block containing the line, else the first block at/after it, else the last block
    hit = ranged.find((x) => x.r[0] <= after && after <= x.r[1] && after > 0) ?? ranged.find((x) => x.r[0] >= after) ?? ranged[ranged.length - 1];
  } else {
    hit = ranged.find((x) => x.r[0] <= hi && lo <= x.r[1]);
  }
  if (!hit) return null;
  const map = hit.el.hasAttribute(ATTR_CODE_LINES) ? codeLineMap(hit.el) : null;
  let lines: Element[] = [];
  if (map) {
    lines = map.filter((m) => m.line >= lo && m.line <= hi).map((m) => m.el);
    if (!lines.length && isPureDeletion(hunk)) {
      const next = map.find((m) => m.line >= lo);
      if (next) lines = [next.el];
    }
  }
  return { el: hit.el, lines };
}

/**
 * The <img> of `path` whose source range covers `line` (an image inside a paragraph is tagged separately from the
 * paragraph, and the paragraph comes first in document order, so a generic search would land on the paragraph).
 */
export function findImageTarget(root: ParentNode, path: string, line: number): Target | null {
  for (const el of root.querySelectorAll(`img[${ATTR_SRC}][${ATTR_LINES}]`)) {
    if (el.getAttribute(ATTR_SRC) !== path) continue;
    const r = parseRange(el.getAttribute(ATTR_LINES));
    if (r && r[0] <= line && line <= r[1]) return { el, lines: [] };
  }
  return null;
}

/** Resolve a goto request: an image request prefers the <img>, anything else (or no such image) uses the generic block search. */
export function findGotoTarget(root: ParentNode, g: { path: string; kind?: string; lo?: number; hi?: number }, hunk: Pick<ApiHunk, "newStart" | "newEnd" | "removed">): Target | null {
  if (g.kind === "image" && g.lo) {
    const t = findImageTarget(root, g.path, g.lo);
    if (t) return t;
  }
  return findTarget(root, g.path, hunk);
}

export function resolveHeadingId(root: ParentNode, line: number): string | null {
  const h = root.querySelector(`[${ATTR_HEADING_LINE}="${line}"]`);
  return h?.id || null;
}

const HKEY = (u: string) => `pr-review:headings:${u}`;
function readStoredHeadings(url: string): Map<number, string> | null {
  try {
    const raw = session().getItem(HKEY(url));
    return raw ? new Map((JSON.parse(raw) as Array<[number, string]>).map(([k, v]) => [k, v])) : null;
  } catch {
    return null;
  }
}
function writeStoredHeadings(url: string, m: Map<number, string>) {
  try {
    session().setItem(HKEY(url), JSON.stringify([...m]));
  } catch {
    /* optional cache */
  }
}

const headingCache = new Map<string, Promise<Map<number, string>>>();
/** line→id map of another page, fetched once (same origin) and parsed with DOMParser. */
export function remoteHeadings(url: string): Promise<Map<number, string>> {
  let p = headingCache.get(url);
  if (!p) {
    const stored = readStoredHeadings(url);
    if (stored) {
      p = Promise.resolve(stored);
      headingCache.set(url, p);
      return p;
    }
    p = fetch(url)
      .then((r) => (r.ok ? r.text() : ""))
      .then((html) => {
        const map = new Map<number, string>();
        const doc = new DOMParser().parseFromString(html, "text/html");
        doc.querySelectorAll(`[${ATTR_HEADING_LINE}]`).forEach((h) => {
          if (h.id) map.set(Number(h.getAttribute(ATTR_HEADING_LINE)), h.id);
        });
        if (map.size) writeStoredHeadings(url, map);
        return map;
      })
      .catch(() => new Map<number, string>());
    headingCache.set(url, p);
  }
  return p;
}

const samePage = (url: string) => normPath(url) === normPath(location.pathname);
export const normPath = (p: string) => (p.endsWith("/") ? p : p + "/");

export async function goToSection(url: string, headingLine: number | null, isStale: () => boolean = () => false) {
  if (headingLine == null) return go(url);
  if (samePage(url)) {
    const id = resolveHeadingId(document, headingLine);
    if (id) {
      document.getElementById(id)?.scrollIntoView({ block: "start" });
      history.replaceState(history.state, "", `${location.pathname}${location.search}#${id}`);
      return;
    }
    return;
  }
  const id = (await remoteHeadings(url)).get(headingLine);
  if (isStale()) return;
  go(id ? `${url}#${id}` : url);
}

function go(url: string) {
  flushViewed(); // queued Viewed toggles must not die with this page
  location.assign(url);
}

export interface GotoRequest {
  path: string;
  hunkIndex: number;
  /** Source line range of the change (read by the head script to pre-position the page before first paint). */
  lo?: number;
  hi?: number;
  /** Pure deletion: lo === hi === the line the removal follows. */
  del?: boolean;
  /** "image": the line is an image reference; target the <img> (not the paragraph around it). */
  kind?: "image";
}

/** How long a cross-page change navigation waits for the target page's heading ids before using the plain URL. */
const HEADING_WAIT_MS = 400;

export function goToChange(
  file: { path: string; url?: string; hunks: ApiHunk[] },
  hunkIndex: number,
  onSamePage: (t: Target | null, hunk?: ApiHunk) => void,
  opts: { dir?: Direction } = {},
) {
  session().setItem(CURSOR_KEY, JSON.stringify({ path: file.path, hunkIndex }));
  if (!file.url) return;
  const h = file.hunks.find((x) => x.index === hunkIndex);
  if (samePage(file.url)) {
    onSamePage(h ? findTarget(document, file.path, h) : null, h);
    return;
  }
  const url = file.url;
  const req: GotoRequest = { path: file.path, hunkIndex };
  if (h) {
    if (isPureDeletion(h)) Object.assign(req, { lo: h.removed[0]?.afterNewLine ?? h.newEnd, hi: h.removed[0]?.afterNewLine ?? h.newEnd, del: true });
    else Object.assign(req, { lo: h.newStart, hi: h.newEnd });
    if (req.lo === 0) req.lo = 1; // the head script treats lo=0 as "no target"
  }
  session().setItem(GOTO_KEY, JSON.stringify(req));
  setDirection(opts.dir ?? null);
  // Plain URL: positioning is done by the head script at reveal (one authoritative scroll), never by a #fragment, because
  // the browser's own fragment scroll can land after it and move the page again.
  go(url);
}

/** Go to the block of `path` (a page's source) that covers `line` (e.g. the <img> a "used on" link points at). */
export function goToLine(url: string, path: string, line: number, onSamePage: (t: Target | null) => void, opts: { dir?: Direction; kind?: "image" } = {}) {
  if (samePage(url)) {
    onSamePage(findGotoTarget(document, { path, kind: opts.kind, lo: line, hi: line }, { newStart: line, newEnd: line, removed: [] }));
    return;
  }
  session().removeItem(CURSOR_KEY);
  session().setItem(GOTO_KEY, JSON.stringify({ path, hunkIndex: -1, lo: line, hi: line, ...(opts.kind ? { kind: opts.kind } : {}) } satisfies GotoRequest));
  setDirection(opts.dir ?? "forward");
  go(url);
}

export function takeGoto(): GotoRequest | null {
  const raw = session().getItem(GOTO_KEY);
  if (!raw) return null;
  session().removeItem(GOTO_KEY);
  try {
    return JSON.parse(raw) as GotoRequest;
  } catch {
    return null;
  }
}

/** Remember which change the reader is on (j/k step from it; v, c and d act on it). */
export function writeCursor(path: string, hunkIndex: number) {
  try {
    session().setItem(CURSOR_KEY, JSON.stringify({ path, hunkIndex }));
  } catch {
    /* optional */
  }
}

export function readCursor(): GotoRequest | null {
  try {
    return JSON.parse(session().getItem(CURSOR_KEY) ?? "null");
  } catch {
    return null;
  }
}

/** Flat ordered list of every change on rendered pages, GitHub file order. */
export function changeList(files: Array<{ path: string; isPage: boolean; url?: string; hunks: ApiHunk[]; disabled?: string }>) {
  const out: Array<{ fileIndex: number; hunkIndex: number }> = [];
  files.forEach((f, fileIndex) => {
    if (!f.isPage || !f.url) return;
    f.hunks.forEach((h) => out.push({ fileIndex, hunkIndex: h.index }));
  });
  return out;
}

/** Index in `list` to move to from `cursor` (or, without one, from the current page); null when empty. */
export function stepChange(
  files: Array<{ path: string; url?: string }>,
  list: Array<{ fileIndex: number; hunkIndex: number }>,
  cursor: GotoRequest | null,
  dir: 1 | -1,
): number | null {
  if (!list.length) return null;
  const at = cursor ? list.findIndex((c) => files[c.fileIndex].path === cursor.path && c.hunkIndex === cursor.hunkIndex) : -1;
  if (at < 0) {
    const first = list.findIndex((c) => files[c.fileIndex].url && samePage(files[c.fileIndex].url!));
    if (first >= 0) return dir === 1 ? first : (first - 1 + list.length) % list.length;
    return dir === 1 ? 0 : list.length - 1;
  }
  return (at + dir + list.length) % list.length;
}

/* ---------- highlight overlay (lives in the plugin's own shadow root) ---------- */

export class Highlighter {
  private box?: HTMLDivElement;
  private els: Element[] = [];
  private raf = 0;
  private timer = 0;
  private off?: () => void;
  private dead = false;
  /** `limit`: the right-most x the page area reaches (the drawer's left edge minus a margin; the full width when collapsed). */
  constructor(
    private layer: HTMLElement,
    private limit: () => number = () => Infinity,
  ) {}

  /** Re-place after the drawer was resized, collapsed or expanded. */
  reposition() {
    this.place();
  }

  /** `scroll: "none"` only draws the box (the caller already positioned the page). */
  show(target: Target, ms = 4500, scroll: boolean | "none" = true) {
    if (this.dead) return;
    this.clear();
    this.els = target.lines.length ? target.lines : [target.el];
    const first = this.els[0];
    if (scroll !== "none") alignToAnchor(first, scroll ? "smooth" : "instant"); // top just above the reading anchor, where the scroll-spy looks
    this.box = document.createElement("div");
    this.box.className = "hl";
    this.layer.append(this.box);
    const upd = () => {
      cancelAnimationFrame(this.raf);
      this.raf = requestAnimationFrame(() => this.place());
    };
    addEventListener("scroll", upd, true);
    addEventListener("resize", upd);
    this.off = () => {
      removeEventListener("scroll", upd, true);
      removeEventListener("resize", upd);
    };
    this.place();
    this.timer = window.setTimeout(() => {
      this.box?.classList.add("fade");
      this.timer = window.setTimeout(() => this.clear(), 900);
    }, ms);
  }

  private place() {
    if (!this.box || !this.els.length) return;
    let t = Infinity,
      l = Infinity,
      r = -Infinity,
      b = -Infinity;
    for (const e of this.els) {
      const x = e.getBoundingClientRect();
      t = Math.min(t, x.top);
      l = Math.min(l, x.left);
      r = Math.max(r, x.right);
      b = Math.max(b, x.bottom);
    }
    // clip at the drawer's edge so the stroke stays a closed rectangle inside the visible page (outer edge <= limit)
    const lim = this.limit();
    if (l + 12 > lim) {
      this.box.style.display = "none"; // the whole target is under the drawer
      return;
    }
    this.box.style.display = "";
    const right = Math.min(r, lim - 3);
    Object.assign(this.box.style, { top: `${t - 3}px`, left: `${l - 3}px`, width: `${right - l + 6}px`, height: `${b - t + 6}px` });
  }

  /** Permanent: clears and refuses future show() calls. */
  dispose() {
    this.dead = true;
    this.clear();
  }

  clear() {
    clearTimeout(this.timer);
    cancelAnimationFrame(this.raf);
    this.off?.();
    this.box?.remove();
    this.box = undefined;
    this.els = [];
  }
}

/**
 * Keeps a target where it was placed while late layout changes above it (lazy images, fonts, Mermaid, code blocks)
 * would push it away: for a short while, a ResizeObserver re-anchors by the drift, unless the reader started scrolling.
 */
export class Anchor {
  private ro?: ResizeObserver;
  private timer = 0;
  private top0 = 0;
  private stopped = false;
  private userEvents = ["wheel", "touchstart", "keydown", "pointerdown"] as const;
  constructor(private el: Element, private ms = 1000) {}

  start() {
    this.top0 = this.el.getBoundingClientRect().top;
    this.ro = new ResizeObserver(() => this.fix());
    this.ro.observe(document.body);
    for (let n: Element | null = this.el.parentElement; n && n !== document.body; n = n.parentElement) this.ro.observe(n);
    for (const t of this.userEvents) addEventListener(t, this.stop, { passive: true, capture: true });
    this.timer = window.setTimeout(this.stop, this.ms);
  }
  private fix() {
    if (this.stopped) return;
    const d = this.el.getBoundingClientRect().top - this.top0;
    if (Math.abs(d) > 2) scrollBy({ top: d, behavior: "instant" as ScrollBehavior });
  }
  stop = () => {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.timer);
    this.ro?.disconnect();
    for (const t of this.userEvents) removeEventListener(t, this.stop, { capture: true });
  };
}
