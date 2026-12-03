/** Changed-pages panel: files in GitHub order → sections → changes. */
import type { ApiFile, ApiHunk } from "../shared/api.js";
import { ATTR_SRC } from "../shared/attrs.js";
import { icon } from "./dom.js";
import { describeLines } from "./hunk-lines.js";
import { frontmatterSummary } from "./diff-view.js";
import { renderingOf } from "./rendered.js";
import { goToChange, goToSection, normPath, readCursor } from "./nav.js";
import { directionBetween } from "./vt.js";
import { bucketOf } from "./viewed-model.js";
import type { ViewedStore } from "./viewed.js";
import { disposeBinaryPreview, renderBinaryPreview, renderTextDiff, type BlobPreviewDeps } from "./blob-preview.js";
import type { Target } from "./nav.js";
import { session } from "./storage.js";

export interface SectionGroup {
  headingLine: number | null;
  title: string;
  changes: Array<{ hunk: ApiHunk; k: number; label: string }>;
}

export function changeLabel(h: ApiHunk, k: number, file?: Pick<ApiFile, "status" | "additions">): string {
  return `Change ${k} · ${describeLines(h, file)}`;
}

/** Group hunks by their section heading, keeping first-appearance order. k is the 1-based change number within the file. */
export function groupSections(hunks: ApiHunk[], keep: (h: ApiHunk) => boolean = () => true, file?: Pick<ApiFile, "status" | "additions">): SectionGroup[] {
  const groups = new Map<number | null, SectionGroup>();
  hunks.forEach((hunk, i) => {
    if (!keep(hunk)) return;
    const key = hunk.sectionHeadingLine;
    let g = groups.get(key);
    if (!g) {
      g = { headingLine: key, title: hunk.sectionTitle ?? (key == null ? "Top of page" : `Line ${key}`), changes: [] };
      groups.set(key, g);
    }
    g.changes.push({ hunk, k: i + 1, label: changeLabel(hunk, i + 1, file) });
  });
  return [...groups.values()];
}

/** Index of the file matching the current page, by route then by data-pr-src values on the page. */
export function currentFileIndex(files: ApiFile[], pathname: string, srcs: Set<string>): number {
  const p = normPath(pathname);
  let i = files.findIndex((f) => f.url && normPath(f.url) === p);
  if (i < 0) i = files.findIndex((f) => srcs.has(f.path));
  return i;
}

export function pageSrcs(doc: ParentNode = document): Set<string> {
  const s = new Set<string>();
  doc.querySelectorAll(`[${ATTR_SRC}]`).forEach((e) => s.add(e.getAttribute(ATTR_SRC)!));
  return s;
}

const CHIP_WORD: Record<string, string> = { added: "Added", modified: "Modified", renamed: "Renamed", removed: "Deleted", copied: "Copied", changed: "Modified", unchanged: "Unchanged" };
const UI_KEY = "pr-review:panel";

type FileX = ApiFile & { title?: string; section?: { key: string; label: string } };

const pretty = (slug: string) => {
  const t = slug.replace(/[-_]+/g, " ").trim();
  return t ? t[0]!.toUpperCase() + t.slice(1) : slug;
};

/** Primary label: the page title (from the server), else the prettified last route segment; files keep their name. */
export function fileTitle(f: FileX): string {
  if (f.title) return f.title;
  if (f.isPage && f.url) {
    const segs = f.url.split("/").filter(Boolean);
    return pretty(segs[segs.length - 1] ?? f.path);
  }
  return f.path.split("/").pop() ?? f.path;
}
/** Dim tail under the title: the route (pages) or the directory (other files). */
export function fileTail(f: FileX): string {
  if (f.isPage && f.url) return f.url;
  const i = f.path.lastIndexOf("/");
  return i > 0 ? f.path.slice(0, i) : "";
}
export function fileSection(f: FileX): { key: string; label: string } {
  if (f.section) return f.section;
  if (f.isPage && f.url) {
    const segs = f.url.split("/").filter(Boolean).slice(0, -1).slice(0, 2);
    if (segs.length) return { key: segs.join("/"), label: segs.map(pretty).join(" › ") };
  }
  return f.isPage ? { key: "~pages", label: "Pages" } : { key: "~other", label: "Other files" };
}
/** Filter box semantics: every whitespace-separated term must appear in the title, route or path. */
export function matchesFilter(f: FileX, q: string): boolean {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return true;
  const hay = `${fileTitle(f)} ${f.url ?? ""} ${f.path} ${f.previousPath ?? ""}`.toLowerCase();
  return terms.every((t) => hay.includes(t));
}
/** Group in the site's sidebar order when the server sent one (section.order), else in first-appearance order; files keep GitHub order inside a group. */
export function groupFiles<T extends FileX>(files: T[]): Array<{ key: string; label: string; files: T[] }> {
  const m = new Map<string, { key: string; label: string; order?: number; files: T[] }>();
  for (const f of files) {
    const s = fileSection(f);
    let g = m.get(s.key);
    if (!g) m.set(s.key, (g = { key: s.key, label: s.label, order: (s as { order?: number }).order, files: [] }));
    g.files.push(f);
  }
  // top-level pages first, then the page groups in the order they appear; the files that are not pages come last
  const all = [...m.values()];
  const rank = (g: { key: string }) => (g.key === "~pages" ? 0 : g.key === "~other" ? 2 : 1);
  // sidebar order next (groups the sidebar does not mention follow the ones it does); the original order breaks every tie
  const ord = (g: { order?: number }) => g.order ?? Number.POSITIVE_INFINITY;
  return all
    .map((g, i) => ({ g, i }))
    .sort((x, y) => rank(x.g) - rank(y.g) || (ord(x.g) === ord(y.g) ? 0 : ord(x.g) < ord(y.g) ? -1 : 1) || x.i - y.i)
    .map(({ g }) => ({ key: g.key, label: g.label, files: g.files }));
}

/** One path for a rename: directory, the separator before the last segment, and the last segment. The text content is always the full path; any elision is drawn by {@link fitRename}. */
function pathSpan(p: string): HTMLElement {
  const trimmed = p.endsWith("/") && p.length > 1 ? p.slice(0, -1) : p;
  const i = trimmed.lastIndexOf("/");
  const w = el("span", "pth");
  // the separator before the last segment stays outside the elided directory, so the elision reads "/ref…/migration/"
  w.append(el("span", "pth-dir", i > 0 ? trimmed.slice(0, i) : ""), el("span", "pth-ell pth-ell-dir"));
  if (i >= 0) w.append(el("span", "pth-sep", "/"));
  w.append(el("span", "pth-base", trimmed.slice(i + 1) + (trimmed === p ? "" : "/")), el("span", "pth-ell pth-ell-base"));
  return w;
}
export function renameTail(from: string, to: string, fits?: RenameFits): HTMLElement {
  const t = el("span", "ftail rn");
  t.append(pathSpan(from), el("span", "pth-arrow", " → "), pathSpan(to));
  fits?.watch(t);
  return t;
}

// ---- grapheme-safe cutting: a cut never splits a surrogate pair or detaches a combining mark
let segmenter: Intl.Segmenter | null | undefined;
const segCache = new Map<string, string[]>();
/** The one segmenter, or null where Intl.Segmenter is missing: then no measured cut is made at all (the CSS clipping stays; the browser never splits a grapheme). */
function getSegmenter(): Intl.Segmenter | null {
  if (segmenter === undefined) segmenter = typeof Intl !== "undefined" && "Segmenter" in Intl ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;
  return segmenter;
}
/** The text as user-perceived characters (grapheme clusters), cached per string. Callers check {@link getSegmenter} first. */
export function graphemes(text: string): string[] {
  let r = segCache.get(text);
  if (r) return r;
  r = [...getSegmenter()!.segment(text)].map((x) => x.segment);
  if (segCache.size >= 500) segCache.clear(); // paths come from one PR: this only bounds a very long session
  segCache.set(text, r);
  return r;
}

/** Width in px of a string in the tail's font. */
export type Measure = (text: string) => number;

/** Largest number n of grapheme clusters of `text` with measure(first n) + ell <= budget (0 when even one does not fit). */
function prefixFor(text: string, budget: number, ell: number, m: Measure): number {
  const g = graphemes(text);
  let lo = 0;
  let hi = g.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (m(g.slice(0, mid).join("")) + ell <= budget) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Split `room` between two pieces that each want `want[i]`: equal shares, with what one does not need going to the other. */
function share(want: [number, number], room: number): [number, number] {
  const half = room / 2;
  if (want[0] <= half) return [want[0], Math.max(0, room - want[0])];
  if (want[1] <= half) return [Math.max(0, room - want[1]), want[1]];
  return [half, half];
}

/**
 * Fit a rename tail ("old → new") into `avail` px by drawing the elision itself, so no partial-character gap is left:
 *  1. both paths whole when they fit;
 *  2. else only the directories give way ("/ref…/migration/"), each cut at a character with a real "…" after it;
 *  3. else the directories collapse to "…" and the last segments are cut too ("…/migr… → …/upgr…"), so the row never ends on a hard cut.
 * The DOM text never changes (the cut is a clipped width plus a pseudo-element "…"), so the text content and accessible name stay the full pair.
 * Returns the tier used (1, 2 or 3).
 */
export function fitRename(tail: HTMLElement, avail: number, m: Measure): 1 | 2 | 3 {
  const paths = [...tail.querySelectorAll<HTMLElement>(".pth")].map((p) => ({
    dir: p.querySelector<HTMLElement>(".pth-dir")!,
    dirEll: p.querySelector<HTMLElement>(".pth-ell-dir")!,
    base: p.querySelector<HTMLElement>(".pth-base")!,
    baseEll: p.querySelector<HTMLElement>(".pth-ell-base")!,
    sepW: p.querySelector(".pth-sep") ? m("/") : 0,
  }));
  const cut = (node: HTMLElement, ellNode: HTMLElement, n: number | null) => {
    if (n === null) {
      node.style.removeProperty("width");
      node.removeAttribute("data-cut");
      ellNode.removeAttribute("data-on");
      return;
    }
    node.style.width = `${m(graphemes(node.textContent ?? "").slice(0, n).join(""))}px`;
    node.setAttribute("data-cut", String(n));
    ellNode.setAttribute("data-on", "");
  };
  const clear = () => paths.forEach((x) => (cut(x.dir, x.dirEll, null), cut(x.base, x.baseEll, null)));
  clear();
  if (!getSegmenter()) {
    tail.classList.remove("fit"); // no grapheme segmentation: leave the plain CSS clipping in charge
    return 1;
  }
  tail.classList.add("fit");
  const ell = m("…");
  const arrow = m(" → ");
  const t = paths.map((x) => ({ d: x.dir.textContent ?? "", b: x.base.textContent ?? "" }));
  const wd = t.map((x) => m(x.d));
  const wb = t.map((x) => m(x.b));
  const seps = paths.reduce((n, x) => n + x.sepW, 0);
  if (wd[0]! + wd[1]! + wb[0]! + wb[1]! + seps + arrow <= avail) return 1;
  const dirsOn = t.map((x) => x.d.length > 0);
  const fixed2 = wb[0]! + wb[1]! + seps + arrow;
  const need = dirsOn.filter(Boolean).length * ell;
  if (avail - fixed2 >= need) {
    // tier 2: only the directories give way
    const [b0, b1] = share([dirsOn[0] ? wd[0]! : 0, dirsOn[1] ? wd[1]! : 0], avail - fixed2);
    [b0, b1].forEach((budget, i) => {
      if (!dirsOn[i] || wd[i]! <= budget) return;
      cut(paths[i]!.dir, paths[i]!.dirEll, prefixFor(t[i]!.d, Math.max(budget, ell), ell, m));
    });
    return 2;
  }
  // tier 3: directories collapse to "…", the last segments are cut as well
  paths.forEach((x, i) => dirsOn[i] && cut(x.dir, x.dirEll, 0));
  const room = avail - seps - arrow - need;
  const [c0, c1] = share([wb[0]!, wb[1]!], Math.max(0, room));
  [c0, c1].forEach((budget, i) => {
    if (wb[i]! <= budget) return;
    cut(paths[i]!.base, paths[i]!.baseEll, prefixFor(t[i]!.b, budget, ell, m));
  });
  return 3;
}

let canvasCtx: CanvasRenderingContext2D | null | undefined;
/** A measure for the tail's own font, or undefined where there is no canvas (then the plain CSS clipping stays). */
function measureFor(tail: HTMLElement): Measure | undefined {
  try {
    canvasCtx ??= document.createElement("canvas").getContext("2d");
  } catch {
    canvasCtx = null;
  }
  const ctx = canvasCtx;
  if (!ctx || !getSegmenter()) return undefined;
  const cs = getComputedStyle(tail);
  ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
  return (text) => ctx.measureText(text).width;
}

/**
 * Re-fits rename tails when their width changes (drawer resize, row layout). Owned by one Panel: it observes only that panel's current rename rows,
 * lets go of rows that are replaced, and disconnects on dispose, so no removed row is kept alive.
 */
export class RenameFits {
  private ro?: ResizeObserver;
  private tails = new Set<HTMLElement>();
  private dead = false;
  /** The rows currently observed (for tests and debugging). */
  get observed(): ReadonlySet<HTMLElement> {
    return this.tails;
  }
  watch(tail: HTMLElement) {
    if (this.dead || typeof ResizeObserver === "undefined") return;
    this.ro ??= new ResizeObserver((entries) => {
      for (const e of entries) {
        const t = e.target as HTMLElement;
        if (!this.tails.has(t) || !t.isConnected) continue;
        const m = measureFor(t);
        if (m && e.contentRect.width > 0) fitRename(t, e.contentRect.width, m);
      }
    });
    this.tails.add(tail);
    this.ro.observe(tail);
  }
  /** Stop observing every tail inside `root` (call before the rows are replaced). */
  releaseWithin(root: Element) {
    for (const t of [...this.tails]) if (root.contains(t)) this.unwatch(t);
  }
  /** Stop observing every tail that is not inside `root` (rows that were built but replaced or never attached). */
  keepOnly(root: Element) {
    for (const t of [...this.tails]) if (!root.contains(t)) this.unwatch(t);
  }
  private unwatch(t: HTMLElement) {
    this.tails.delete(t);
    this.ro?.unobserve(t);
  }
  dispose() {
    this.dead = true;
    this.tails.clear();
    this.ro?.disconnect();
    this.ro = undefined;
  }
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

export interface PanelDeps {
  /** Open the change's source diff in the large diff modal. `opener` gets the focus back when it closes. */
  openDiff?(path: string, hunkIndex: number, opener?: HTMLElement): void;
  /** A row was pointed at or focused: warm its diff (deduplicated and bounded by the caller). */
  prefetchDiff?(path: string): void;
  /** The reader chose a change on another page: the navigation is starting. */
  onNavStart?(path: string, hunkIndex: number): void;
  onChange(target: Target | null, ref?: { file: ApiFile; hunk: ApiHunk }): void;
  /** The PR head the displayed files belong to. */
  head?(): string | undefined;
  /** False once the owning drawer is destroyed (cancels pending lazy navigation). */
  alive?(): boolean;
  viewed?: ViewedStore;
  /** False while checkboxes must not write (cached data, stale diff). */
  writable?(): boolean;
  /** Inline previews for non-page files (images, other binaries, text patches). */
  blob?: BlobPreviewDeps;
}

interface UiState {
  viewedOpen: boolean;
  /** Expanded file paths in To review / in Viewed. */
  expanded: string[];
  expandedViewed: string[];
}

export class Panel {
  readonly root = el("div", "panel");
  private ui: UiState = { viewedOpen: false, expanded: [], expandedViewed: [] };
  private files: ApiFile[] = [];
  private current = -1;
  private filter = "";
  private first = true;
  counts = new Map<string, number>();
  /** Preview widgets are reused across renders so thumbnails are not fetched again on every checkbox. */
  private previews = new Map<string, HTMLElement>();
  /** Text-patch "Show diff" rows of non-page files, by path. */
  private diffOpen = new Set<string>();
  // persistent header (kept across renders so typing in the filter keeps focus)
  private filterInput = el("input", "filter");
  private goCurrent = el("button", "go-current", "Current page");
  private lists = el("div", "lists");
  /** Observes this panel's rename rows only; released with the rows, disconnected on dispose. */
  readonly fits = new RenameFits();

  constructor(private deps: PanelDeps) {
    try {
      const raw = JSON.parse(session().getItem(UI_KEY) ?? "null");
      if (raw) this.ui = { viewedOpen: !!raw.viewedOpen, expanded: raw.expanded ?? [], expandedViewed: raw.expandedViewed ?? [] };
    } catch {
      /* default */
    }
    this.filterInput.type = "search";
    this.filterInput.placeholder = "Filter files by title or path";
    this.filterInput.setAttribute("aria-label", "Filter changed files by title or path");
    this.filterInput.addEventListener("input", () => {
      this.filter = this.filterInput.value;
      this.goCurrent.setAttribute("aria-pressed", "false");
      this.renderLists();
    });
    this.filterInput.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && this.filterInput.value) {
        e.stopPropagation();
        this.filterInput.value = "";
        this.filter = "";
        this.renderLists();
      }
    });
    this.goCurrent.type = "button";
    this.goCurrent.setAttribute("aria-pressed", "false");
    this.goCurrent.title = "Scroll the list to the page you are on";
    this.goCurrent.addEventListener("click", () => {
      this.filterInput.value = "";
      this.filter = "";
      this.renderLists();
      this.root.querySelector(".current")?.scrollIntoView({ block: "center" });
      this.goCurrent.setAttribute("aria-pressed", "true");
    });
    const head = el("div", "panel-head");
    const tools = el("div", "panel-tools");
    tools.append(this.filterInput, this.goCurrent);
    head.append(tools); // progress lives once, in the drawer header
    this.root.append(head, this.lists);
  }

  /** Re-evaluate the write gate without rebuilding the list. */
  refreshEnabled() {
    const off = this.deps.writable?.() === false;
    this.root.querySelectorAll<HTMLInputElement>("input.vcheck").forEach((c) => (c.disabled = off));
  }

  /** Drop (and tear down) the preview widgets of rows that are no longer shown, and every widget when `keep` is empty. */
  private pruneWidgets(keep: Set<string>) {
    for (const [path, w] of this.previews) {
      if (keep.has(path)) continue;
      disposeBinaryPreview(w);
      this.previews.delete(path);
    }
  }
  /** Panel (and drawer) teardown: nothing may keep observing, fetching or holding object URLs. */
  dispose() {
    this.pruneWidgets(new Set());
    this.fits.dispose();
  }

  /** Expand the file and open the change's source diff in the modal (also used when a change has nothing to point at on the page). */
  openDiff(path: string, hunkIndex: number) {
    const f = this.files.find((x) => x.path === path);
    const h = f?.hunks.find((x) => x.index === hunkIndex);
    if (!f || !h) return;
    const list = h.viewed ? this.ui.expandedViewed : this.ui.expanded;
    if (h.viewed) this.ui.viewedOpen = true;
    if (!list.includes(path)) list.push(path);
    this.persist();
    this.renderLists();
    this.deps.openDiff?.(path, hunkIndex, this.diffButton(path, hunkIndex) ?? undefined);
  }

  /** The change the reader is looking at (scroll-spy or navigation): marked with aria-current, never announced. */
  private curChange: { path: string; hunkIndex: number } | null = null;
  setCurrentChange(path: string | null, hunkIndex = 0) {
    this.curChange = path === null ? null : { path, hunkIndex };
    this.markCurrent();
  }
  /** The row of the current change, when its file is expanded (a collapsed file only shows its own, page-level, tint). */
  currentRow(): HTMLElement | null {
    return this.root.querySelector<HTMLElement>('li.change[aria-current="true"]');
  }
  /** A change a navigation is heading for: its row pulses (a static tint under reduced motion) until the page has landed. */
  private pending: { path: string; hunkIndex: number } | null = null;
  setPendingChange(path: string | null, hunkIndex = 0) {
    this.pending = path === null ? null : { path, hunkIndex };
    this.markCurrent();
  }
  private markCurrent() {
    const pd = this.pending;
    for (const li of this.root.querySelectorAll<HTMLElement>("li.change[data-hunk]")) li.toggleAttribute("data-pending", !!pd && li.dataset.path === pd.path && li.dataset.hunk === String(pd.hunkIndex));
    const c = this.curChange;
    for (const li of this.root.querySelectorAll<HTMLElement>("li.change[data-hunk]")) {
      const on = !!c && li.dataset.path === c.path && li.dataset.hunk === String(c.hunkIndex);
      if (on) li.setAttribute("aria-current", "true");
      else li.removeAttribute("aria-current");
      li.toggleAttribute("data-current", on);
    }
    for (const sec of this.root.querySelectorAll<HTMLElement>("li.section")) sec.toggleAttribute("data-current", !!sec.querySelector('li.change[aria-current="true"]'));
  }

  /** The Diff button of one change row (the modal's focus goes back to it). */
  diffButton(path: string, hunkIndex: number): HTMLElement | null {
    return this.root.querySelector(`button.change-diff-btn[data-path="${CSS.escape(path)}"][data-hunk="${hunkIndex}"]`);
  }

  private changeTags(f: ApiFile, hk: ApiHunk): HTMLElement[] {
    const out: HTMLElement[] = [];
    if (hk.region === "frontmatter") {
      out.push(Object.assign(el("span", "tag tag-fm", "Frontmatter"), { title: "Only the page's metadata changed; nothing on the rendered page shows it" }));
      const s = frontmatterSummary(hk);
      if (s) out[0]!.title = `${s}. Only the page's metadata changed; nothing on the rendered page shows it`;
    } else {
      const r = renderingOf(f.path, hk);
      if (r?.kind === "source") out.push(Object.assign(el("span", "tag tag-src", "Source only"), { title: "Nothing on the rendered page shows this change; its source diff does" }));
      else if (r?.kind === "other-version") out.push(Object.assign(el("span", "tag tag-src", "Other version"), { title: `${r.label}: this change is in a version that is not selected on the page; its source diff shows it` }));
    }
    return out;
  }

  private persist() {
    try {
      session().setItem(UI_KEY, JSON.stringify(this.ui));
    } catch {
      /* private mode */
    }
  }
  private toggleIn(list: string[], path: string) {
    const i = list.indexOf(path);
    if (i >= 0) list.splice(i, 1);
    else list.push(path);
    this.persist();
  }

  render(files: ApiFile[]) {
    this.files = files;
    this.current = currentFileIndex(files, location.pathname, pageSrcs());
    if (this.current >= 0 && !this.ui.expanded.includes(files[this.current].path) && !this.ui.expandedViewed.includes(files[this.current].path)) {
      this.ui.expanded.push(files[this.current].path);
    }
    this.goCurrent.hidden = this.current < 0;
    this.renderLists();
  }

  private renderLists() {
    const files = this.files;
    const sc = this.root.parentElement;
    const top = sc?.scrollTop ?? 0;
    const frag = document.createDocumentFragment();
    const visible = (f: ApiFile) => matchesFilter(f, this.filter);
    const toReview: Array<{ f: ApiFile; i: number }> = [];
    const viewed: Array<{ f: ApiFile; i: number }> = [];
    let nViewed = 0;
    files.forEach((f, i) => {
      if (!visible(f)) return;
      const b = bucketOf(f);
      if (b.toReview) toReview.push({ f, i });
      if (b.hasViewed) {
        viewed.push({ f, i });
        nViewed += f.hunks.length ? f.hunks.filter((h) => h.viewed).length : 1;
      }
    });
    const nTo = toReview.length;
    frag.append(el("h2", "panel-h", `To review (${nTo} file${nTo === 1 ? "" : "s"})`));
    frag.append(this.groupedList(toReview, "review"));
    if (!nTo) {
      const hidden = this.filter && !this.ui.viewedOpen ? viewed.length : 0;
      if (hidden) {
        const box = el("div", "meta empty empty-viewed");
        box.append(`${hidden} match${hidden === 1 ? "" : "es"} in Viewed. `, this.expandViewedButton("Expand Viewed"));
        frag.append(box);
      } else frag.append(el("div", "meta empty", this.filter ? "No files match the filter." : files.length ? "Nothing left to review." : "No changed files."));
    }
    const toggle = el("button", "bucket-toggle");
    toggle.hidden = nViewed === 0 && !this.filter; // an empty section is not shown
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", String(this.ui.viewedOpen));
    toggle.append(icon("chevron"), el("span", "", `Viewed (${nViewed})`));
    toggle.addEventListener("click", () => {
      this.ui.viewedOpen = !this.ui.viewedOpen;
      this.persist();
      this.renderLists();
    });
    frag.append(toggle);
    if (this.ui.viewedOpen && !toggle.hidden) frag.append(this.groupedList(viewed, "viewed"));
    this.fits.releaseWithin(this.lists); // unobserve the old rows before they are dropped
    this.lists.replaceChildren(frag);
    this.fits.keepOnly(this.lists);
    this.pruneWidgets(new Set([...this.lists.querySelectorAll<HTMLElement>("li.file[data-path]")].map((li) => li.dataset.path!)));
    this.markCurrent();
    if (sc && top) sc.scrollTop = top;
    else if (this.first && this.current >= 0) {
      // first open: centre the current page instead of leaving it at the bottom edge
      this.first = false;
      this.root.querySelector(".current")?.scrollIntoView({ block: "center" });
    }
  }

  /** A link-style button that opens the Viewed bucket (the only place a filter can still have matches). */
  private expandViewedButton(label: string): HTMLButtonElement {
    const b = el("button", "link-btn expand-viewed", label);
    b.type = "button";
    b.addEventListener("click", () => {
      this.ui.viewedOpen = true;
      this.persist();
      this.renderLists();
    });
    return b;
  }

  private groupedList(entries: Array<{ f: ApiFile; i: number }>, bucket: "review" | "viewed"): HTMLElement {
    const ul = el("ul", "files");
    for (const g of groupFiles(entries.map((e) => Object.assign({}, e.f, { __i: e.i })) as Array<FileX & { __i: number }>)) {
      const gh = el("li", "group");
      gh.setAttribute("role", "presentation");
      gh.textContent = g.label;
      ul.append(gh);
      for (const f of g.files) ul.append(this.row(this.files[f.__i]!, f.__i === this.current, bucket));
    }
    return ul;
  }

  private checkbox(checked: boolean, label: string, onChange: (v: boolean) => void): HTMLInputElement {
    const c = el("input", "vcheck");
    c.type = "checkbox";
    c.checked = checked;
    c.setAttribute("aria-label", label);
    c.title = label;
    c.disabled = this.deps.writable?.() === false;
    c.addEventListener("change", () => onChange(c.checked));
    return c;
  }

  private row(f: ApiFile, isCurrent: boolean, bucket: "review" | "viewed"): HTMLLIElement {
    const li = el("li", "file" + (isCurrent ? " current" : "") + (bucket === "viewed" ? " is-viewed" : ""));
    if (isCurrent) li.setAttribute("aria-current", "page");
    li.dataset.path = f.path;
    const list = bucket === "review" ? this.ui.expanded : this.ui.expandedViewed;
    const head = el("div", "file-head");
    const open = list.includes(f.path);
    const canExpand = f.isPage && f.hunks.length > 0;
    const tw = el("button", "twisty", canExpand ? (open ? "▾" : "▸") : "");
    tw.type = "button";
    tw.disabled = !canExpand;
    tw.setAttribute("aria-expanded", String(open));
    tw.setAttribute("aria-label", `Toggle changes in ${f.path}`);
    const fileCheck = this.checkbox(bucket === "viewed", bucket === "viewed" ? `Mark ${f.path} as not viewed` : `Mark ${f.path} as viewed`, (v) =>
      void this.deps.viewed?.set({ paths: [f.path], viewed: v }),
    );
    fileCheck.classList.add("file-check");
    fileCheck.title = bucket === "viewed" ? "Viewed" : "Mark as viewed";
    const chip = el("span", `chip chip-${f.status}`, CHIP_WORD[f.status] ?? "Modified");
    const name = el("span", "fname");
    const a = el("a", "link", fileTitle(f));
    if (f.isPage && f.url) a.href = f.url;
    else {
      a.href = f.diffUrl;
      a.target = "_blank";
      a.rel = "noreferrer noopener";
    }
    // one line: the title, then the muted path (or "old → new" for a rename); the full text is in the tooltip
    const pair: [string, string] | null = f.previousUrl && f.previousUrl !== f.url ? [f.previousUrl, f.url ?? ""] : f.previousPath && !f.isPage ? [f.previousPath, f.path] : null;
    const renamed = pair ? `${pair[0]} → ${pair[1]}` : "";
    const tail = renamed || fileTail(f);
    const gone = f.disabled === "deleted" ? " Deleted: the page no longer exists; comment on GitHub." : "";
    name.title = `${fileTitle(f)}${tail ? ` · ${tail}` : ""}${gone}`.trim();
    a.title = f.isPage ? name.title : `${name.title} (opens the diff on GitHub)`;
    name.append(a);
    if (!pair && tail) name.append(el("span", "ftail", tail));
    const counts = el("span", "counts");
    counts.append(el("span", "add", `+${f.additions}`), document.createTextNode(" "), el("span", "del", `−${f.deletions}`));
    head.append(tw, chip, name);
    const n = this.counts.get(f.path) ?? 0;
    if (n) {
      const b = el("span", "draft-count");
      b.append(icon("comment"), ` ${n}`);
      b.title = `${n} draft comment${n === 1 ? "" : "s"} on this file`;
      b.setAttribute("aria-label", b.title);
      head.append(b);
    }
    if (f.githubViewed === "VIEWED") head.append(Object.assign(el("span", "gh-viewed", "GH"), { title: "Marked Viewed on GitHub" }));
    else if (f.githubViewed === "DISMISSED") head.append(Object.assign(el("span", "gh-viewed dismissed", "GH changed"), { title: "Viewed on GitHub, but the file changed since" }));
    head.append(counts, fileCheck); // the Viewed toggle sits at the right edge, like GitHub's
    li.append(head);
    if (pair) li.append(renameTail(pair[0], pair[1], this.fits)); // its own line under the title, with the width of the whole row (not what the counts leave over)
    if (!f.isPage) this.appendPreview(li, f);
    const err = this.deps.viewed?.syncErrors.get(f.path);
    if (err) li.append(Object.assign(el("div", "banner err", `Saved here, but GitHub's Viewed state did not sync: ${err}`), { role: "alert" }));
    if (canExpand) {
      tw.addEventListener("click", () => {
        this.toggleIn(list, f.path);
        this.fits.releaseWithin(li);
        const next = this.row(f, isCurrent, bucket);
        li.replaceWith(next);
        this.fits.keepOnly(this.lists);
        this.markCurrent();
      });
      head.classList.add("clickable");
      head.addEventListener("click", (e) => {
        if (e.target === tw || (e.target as Element).closest("a, input, button, label")) return;
        tw.click();
      });
      if (open) li.append(this.sections(f, bucket));
    }
    return li;
  }

  /** Non-page rows: thumbnail / binary info (images, other binaries) and an expandable text diff. */
  private appendPreview(li: HTMLElement, f: ApiFile) {
    const deps = this.deps.blob;
    if (!deps) return;
    if (f.binary) {
      let w = this.previews.get(f.path);
      if (!w) this.previews.set(f.path, (w = renderBinaryPreview(f, deps)));
      li.append(w);
    }
    if (f.patch) {
      const open = this.diffOpen.has(f.path);
      // the same component as a change row's "Diff" button (secondary button, code icon); the label flips with the state
      const b = el("button", "diff-toggle");
      const label = el("span", "", open ? "Hide diff" : "Show diff");
      b.append(icon("code"), label);
      b.type = "button";
      b.setAttribute("aria-expanded", String(open));
      const box = el("div", "diff-box");
      box.hidden = !open;
      if (open) box.append(renderTextDiff(f.patch));
      b.addEventListener("click", () => {
        const now = !this.diffOpen.has(f.path);
        if (now) this.diffOpen.add(f.path);
        else this.diffOpen.delete(f.path);
        label.textContent = now ? "Hide diff" : "Show diff";
        b.setAttribute("aria-expanded", String(now));
        box.hidden = !now;
        if (now && !box.firstChild) box.append(renderTextDiff(f.patch!));
      });
      li.append(b, box);
    }
  }

  private sections(f: ApiFile, bucket: "review" | "viewed"): HTMLElement {
    const ul = el("ul", "sections");
    const keep = (h: ApiHunk) => (bucket === "review" ? !h.viewed : h.viewed);
    for (const g of groupSections(f.hunks, keep, f)) {
      const sec = el("li", "section");
      if (g.headingLine != null && f.url) {
        const b = el("button", "sec-link", g.title.replace(/[`*_]/g, ""));
        b.type = "button";
        b.title = `Go to section (source line ${g.headingLine})`;
        b.addEventListener("click", () => void goToSection(f.url!, g.headingLine, () => this.deps.alive?.() === false));
        sec.append(b);
      } else sec.append(el("span", "sec-title", g.title));
      const cl = el("ul", "changes");
      for (const c of g.changes) {
        const item = el("li", "change");
        item.dataset.path = f.path;
        item.dataset.hunk = String(c.hunk.index);
        const b = el("button", "change-link", c.label);
        b.type = "button";
        b.dataset.hunk = String(c.hunk.index);
        const warm = () => this.deps.prefetchDiff?.(f.path);
        b.addEventListener("pointerenter", warm);
        b.addEventListener("focus", warm);
        b.addEventListener("click", () => {
          if (f.url && normPath(f.url) !== normPath(location.pathname)) this.deps.onNavStart?.(f.path, c.hunk.index);
          goToChange(f, c.hunk.index, (t, hk) => this.deps.onChange(t, hk ? { file: f, hunk: hk } : undefined), { dir: directionBetween(this.files, readCursor(), location.pathname, { path: f.path, hunkIndex: c.hunk.index }) });
        });
        b.title = c.label;
        // one compact line: checkbox, label (never wraps), +/-, tag, Diff
        const stat = el("span", "change-stat");
        const removed = c.hunk.removed.reduce((n, r) => n + r.count, 0);
        stat.append(el("span", "add", `+${c.hunk.addedLines.length}`), document.createTextNode(" "), el("span", "del", `−${removed}`));
        stat.title = `${c.hunk.addedLines.length} added, ${removed} removed`;
        item.append(b, stat);
        for (const t of this.changeTags(f, c.hunk)) item.append(t);
        if (this.deps.openDiff) {
          const db = el("button", "change-diff-btn");
          db.type = "button";
          db.dataset.path = f.path;
          db.dataset.hunk = String(c.hunk.index);
          db.append(icon("code"), " Diff");
          db.title = "Open the source diff of this change (d)";
          db.setAttribute("aria-haspopup", "dialog");
          db.addEventListener("click", () => this.deps.openDiff!(f.path, c.hunk.index, db));
          item.append(db);
        }
        if (c.hunk.fingerprint) {
          item.append(
            this.checkbox(c.hunk.viewed, c.hunk.viewed ? `Mark change ${c.k} as not viewed` : `Mark change ${c.k} as viewed`, (v) =>
              void this.deps.viewed?.set({ fingerprints: [c.hunk.fingerprint], viewed: v }),
            ),
          );
        }
        cl.append(item);
      }
      sec.append(cl);
      ul.append(sec);
    }
    return ul;
  }
}
