/** Changed-pages panel: files in GitHub order → sections → changes. */
import type { ApiFile, ApiHunk } from "../shared/api.js";
import { ATTR_SRC } from "../shared/attrs.js";
import { icon } from "./dom.js";
import { disposeHunkDiff, frontmatterSummary, renderDiffNote, renderHunkDiff, type DiffLoader } from "./diff-view.js";
import { hunkRendering, renderingOf } from "./rendered.js";
import { goToChange, goToSection, normPath, readCursor } from "./nav.js";
import { directionBetween } from "./vt.js";
import { bucketOf, computeProgress, progressLabel } from "./viewed-model.js";
import type { ViewedStore } from "./viewed.js";
import { disposeBinaryPreview, renderBinaryPreview, renderTextDiff, type BlobPreviewDeps } from "./blob-preview.js";
import type { Target } from "./nav.js";

export interface SectionGroup {
  headingLine: number | null;
  title: string;
  changes: Array<{ hunk: ApiHunk; k: number; label: string }>;
}

export function changeLabel(h: ApiHunk, k: number): string {
  if (h.newEnd < h.newStart) {
    const n = h.removed.reduce((s, r) => s + r.count, 0) || 1;
    const after = h.removed[0]?.afterNewLine ?? h.newEnd;
    return `Change ${k} · ${n} line${n === 1 ? "" : "s"} removed after line ${after}`;
  }
  return `Change ${k} · ${h.newStart === h.newEnd ? `line ${h.newStart}` : `lines ${h.newStart}–${h.newEnd}`}`;
}

/** Group hunks by their section heading, keeping first-appearance order. k is the 1-based change number within the file. */
export function groupSections(hunks: ApiHunk[], keep: (h: ApiHunk) => boolean = () => true): SectionGroup[] {
  const groups = new Map<number | null, SectionGroup>();
  hunks.forEach((hunk, i) => {
    if (!keep(hunk)) return;
    const key = hunk.sectionHeadingLine;
    let g = groups.get(key);
    if (!g) {
      g = { headingLine: key, title: hunk.sectionTitle ?? (key == null ? "Top of page" : `Line ${key}`), changes: [] };
      groups.set(key, g);
    }
    g.changes.push({ hunk, k: i + 1, label: changeLabel(hunk, i + 1) });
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
  return { key: "~other", label: f.isPage ? "Top level" : "Other files" };
}
/** Filter box semantics: every whitespace-separated term must appear in the title, route or path. */
export function matchesFilter(f: FileX, q: string): boolean {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return true;
  const hay = `${fileTitle(f)} ${f.url ?? ""} ${f.path} ${f.previousPath ?? ""}`.toLowerCase();
  return terms.every((t) => hay.includes(t));
}
/** Group in first-appearance order; files keep GitHub order inside a group. */
export function groupFiles<T extends FileX>(files: T[]): Array<{ key: string; label: string; files: T[] }> {
  const m = new Map<string, { key: string; label: string; files: T[] }>();
  for (const f of files) {
    const s = fileSection(f);
    let g = m.get(s.key);
    if (!g) m.set(s.key, (g = { key: s.key, label: s.label, files: [] }));
    g.files.push(f);
  }
  return [...m.values()];
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

/** What the panel needs to show a change's source diff (T1.21). */
export interface PanelDiffDeps {
  loader: DiffLoader;
  canComment(path: string): boolean;
  onLineComment(path: string, side: "LEFT" | "RIGHT", line: number, text: string): void;
  commentOnFile(path: string): void;
}

export interface PanelDeps {
  /** Highlight the change on the page, switching to the variant (tab) that holds it first. */
  showOnPage?(file: ApiFile, hunk: ApiHunk): void;
  onChange(target: Target | null, ref?: { file: ApiFile; hunk: ApiHunk }): void;
  diff?: PanelDiffDeps;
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
  private diffOpen = new Set<string>();
  private diffKeysOpen = new Set<string>();
  private diffWidgets = new Map<string, { el: HTMLElement; closed: boolean }>();
  // persistent header (kept across renders so typing in the filter keeps focus)
  private progText = el("div", "progress-text");
  private barFill = el("div", "bar-fill");
  private bar = el("div", "bar-track");
  private filterInput = el("input", "filter");
  private goCurrent = el("button", "go-current", "Current page");
  private lists = el("div", "lists");

  constructor(private deps: PanelDeps) {
    try {
      const raw = JSON.parse(sessionStorage.getItem(UI_KEY) ?? "null");
      if (raw) this.ui = { viewedOpen: !!raw.viewedOpen, expanded: raw.expanded ?? [], expandedViewed: raw.expandedViewed ?? [] };
    } catch {
      /* default */
    }
    this.bar.setAttribute("role", "progressbar");
    this.bar.setAttribute("aria-valuemin", "0");
    this.bar.setAttribute("aria-label", "Changes viewed");
    this.bar.append(this.barFill);
    this.filterInput.type = "search";
    this.filterInput.placeholder = "Filter files by title or path";
    this.filterInput.setAttribute("aria-label", "Filter changed files by title or path");
    this.filterInput.addEventListener("input", () => {
      this.filter = this.filterInput.value;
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
    this.goCurrent.title = "Scroll the list to the page you are on";
    this.goCurrent.addEventListener("click", () => {
      this.filterInput.value = "";
      this.filter = "";
      this.renderLists();
      this.root.querySelector(".current")?.scrollIntoView({ block: "center" });
    });
    const head = el("div", "panel-head");
    const tools = el("div", "panel-tools");
    tools.append(this.filterInput, this.goCurrent);
    const prog = el("div", "progress");
    prog.append(this.progText, this.bar);
    head.append(prog, tools);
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
    this.pruneDiffs(new Set());
  }

  private dkey = (path: string, index: number) => `${path}\u0000${index}`;
  private pruneDiffs(keep: Set<string>) {
    for (const [k, w] of this.diffWidgets) {
      if (keep.has(k)) continue;
      w.closed = true; // a late load must not render into a removed widget
      w.el.querySelectorAll<HTMLElement>(".pdv").forEach(disposeHunkDiff);
      this.diffWidgets.delete(k);
    }
  }

  /** The PR head changed: drop every loaded diff widget now. Nothing is rebuilt until the new files arrive and the panel renders again. */
  disposeDiffs() {
    this.pruneDiffs(new Set());
  }

  /** Widgets are keyed by head too, so a hunk of a new head can never inherit the old one's labels. */
  private wkey = (key: string) => `${this.deps.head?.() ?? ""}\u0001${key}`;

  /** Expand the file, open the change's source diff and bring it into view (also used when a change has nothing to point at on the page). */
  openDiff(path: string, hunkIndex: number) {
    const f = this.files.find((x) => x.path === path);
    const h = f?.hunks.find((x) => x.index === hunkIndex);
    if (!f || !h) return;
    this.diffOpen.add(this.dkey(path, hunkIndex));
    const list = h.viewed ? this.ui.expandedViewed : this.ui.expanded;
    if (h.viewed) this.ui.viewedOpen = true;
    if (!list.includes(path)) list.push(path);
    this.persist();
    this.renderLists();
    const box = this.root.querySelector(`[data-diff-key="${CSS.escape(this.dkey(path, hunkIndex))}"]`);
    box?.scrollIntoView({ block: "nearest" });
  }

  private changeTags(f: ApiFile, hk: ApiHunk): HTMLElement[] {
    const out: HTMLElement[] = [];
    if (hk.region === "frontmatter") {
      out.push(Object.assign(el("span", "tag tag-fm", "Frontmatter"), { title: "Only the page's metadata changed; nothing on the rendered page shows it" }));
      const s = frontmatterSummary(hk);
      if (s) out.push(el("span", "tag-sum", s));
    } else {
      const r = renderingOf(f.path, hk);
      if (r?.kind === "source") out.push(Object.assign(el("span", "tag tag-src", "Source only"), { title: "Nothing on the rendered page shows this change; its source diff does" }));
      else if (r?.kind === "other-version") out.push(Object.assign(el("span", "tag tag-src", "Other version"), { title: `${r.label}: this change is in a version that is not selected on the page; its source diff shows it` }), el("span", "tag-sum", r.label));
    }
    return out;
  }

  private buildDiff(f: ApiFile, hk: ApiHunk): { el: HTMLElement; closed: boolean } {
    const d = this.deps.diff!;
    const rec = { el: el("div", "change-diff"), closed: false };
    const head = el("div", "change-diff-head");
    for (const t of this.changeTags(f, hk)) head.append(t);
    const actions = el("span", "change-diff-actions");
    if (this.deps.showOnPage && f.isPage && hk.region !== "frontmatter" && hunkRendering(document, f.path, hk).state === "other-version") {
      const show = el("button", "link-btn show-on-page", "Show on page");
      show.type = "button";
      show.title = "Switch to the variant that shows this change, then highlight it";
      show.addEventListener("click", () => this.deps.showOnPage!(f, hk));
      actions.append(show);
    }
    const onFile = el("button", "link-btn", "Comment on the file");
    onFile.type = "button";
    onFile.addEventListener("click", () => d.commentOnFile(f.path));
    const gh = el("a", "link-btn", "Open on GitHub");
    gh.href = f.diffUrl;
    gh.target = "_blank";
    gh.rel = "noopener noreferrer";
    actions.append(onFile, gh);
    head.append(actions);
    const body = el("div", "change-diff-body");
    body.append(renderDiffNote("Loading the diff…"));
    rec.el.append(head, body);
    d.loader.load(f.path).then(
      (resp) => {
        if (rec.closed) return;
        const dh = resp.hunks.find((x) => x.index === hk.index);
        body.replaceChildren(
          dh
            ? renderHunkDiff(dh, { canComment: () => d.canComment(f.path), onLineComment: (side, line, text) => d.onLineComment(f.path, side, line, text) })
            : renderDiffNote("This change is not in the diff the server loaded. Refresh the review to see it."),
        );
      },
      (e: { status?: number; error?: string; details?: { diffUrl?: string } }) => {
        if (rec.closed) return;
        body.replaceChildren(
          e?.status === 413
            ? renderDiffNote("This file's diff is too large to show here.", e.details?.diffUrl ? { href: e.details.diffUrl, label: "Open on GitHub" } : undefined)
            : renderDiffNote(`Couldn't load the diff: ${e?.error ?? "unknown error"}`),
        );
      },
    );
    return rec;
  }

  private persist() {
    try {
      sessionStorage.setItem(UI_KEY, JSON.stringify(this.ui));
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
    const prog = computeProgress(files);
    this.progText.textContent = progressLabel(files);
    this.bar.setAttribute("aria-valuemax", String(prog.total));
    this.bar.setAttribute("aria-valuenow", String(prog.viewed));
    this.barFill.style.width = `${prog.total ? Math.round((prog.viewed / prog.total) * 100) : 0}%`;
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
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", String(this.ui.viewedOpen));
    toggle.textContent = `${this.ui.viewedOpen ? "▾" : "▸"} Viewed (${nViewed})`;
    toggle.addEventListener("click", () => {
      this.ui.viewedOpen = !this.ui.viewedOpen;
      this.persist();
      this.renderLists();
    });
    frag.append(toggle);
    if (this.ui.viewedOpen) frag.append(this.groupedList(viewed, "viewed"));
    this.lists.replaceChildren(frag);
    this.pruneWidgets(new Set([...this.lists.querySelectorAll<HTMLElement>("li.file[data-path]")].map((li) => li.dataset.path!)));
    this.pruneDiffs(new Set([...this.lists.querySelectorAll<HTMLElement>("[data-diff-key]")].map((e) => this.wkey(e.dataset.diffKey!))));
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
    const chip = el("span", `chip chip-${f.status}`, CHIP_WORD[f.status] ?? "Modified");
    const name = el("span", "fname");
    name.title = f.path;
    const a = el("a", "link", fileTitle(f));
    if (f.isPage && f.url) a.href = f.url;
    else {
      a.href = f.diffUrl;
      a.target = "_blank";
      a.rel = "noreferrer noopener";
      a.title = `${f.path} (open diff on GitHub)`;
    }
    name.append(a);
    const tail = fileTail(f);
    if (tail) name.append(el("span", "ftail", tail));
    const counts = el("span", "counts");
    counts.append(el("span", "add", `+${f.additions}`), document.createTextNode(" "), el("span", "del", `−${f.deletions}`));
    head.append(tw, fileCheck, chip, name);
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
    head.append(counts);
    li.append(head);
    if (f.previousUrl && f.previousUrl !== f.url) li.append(el("div", "rename", `${f.previousUrl} → ${f.url}`));
    else if (f.previousPath && !f.isPage) li.append(el("div", "rename", `${f.previousPath} → ${f.path}`));
    if (f.disabled === "deleted") li.append(el("div", "note", "Deleted — page no longer exists; comment on GitHub."));
    if (!f.isPage) this.appendPreview(li, f);
    const err = this.deps.viewed?.syncErrors.get(f.path);
    if (err) li.append(Object.assign(el("div", "banner err", `Saved here, but GitHub's Viewed state did not sync: ${err}`), { role: "alert" }));
    if (canExpand) {
      tw.addEventListener("click", () => {
        this.toggleIn(list, f.path);
        li.replaceWith(this.row(f, isCurrent, bucket));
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
      const b = el("button", "diff-toggle", open ? "Hide diff" : "Show diff");
      b.type = "button";
      b.setAttribute("aria-expanded", String(open));
      const box = el("div", "diff-box");
      box.hidden = !open;
      if (open) box.append(renderTextDiff(f.patch));
      b.addEventListener("click", () => {
        const now = !this.diffOpen.has(f.path);
        if (now) this.diffOpen.add(f.path);
        else this.diffOpen.delete(f.path);
        b.textContent = now ? "Hide diff" : "Show diff";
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
    for (const g of groupSections(f.hunks, keep)) {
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
        if (c.hunk.fingerprint) {
          item.append(
            this.checkbox(c.hunk.viewed, c.hunk.viewed ? `Mark change ${c.k} as not viewed` : `Mark change ${c.k} as viewed`, (v) =>
              void this.deps.viewed?.set({ fingerprints: [c.hunk.fingerprint], viewed: v }),
            ),
          );
        }
        const b = el("button", "change-link", c.label);
        b.type = "button";
        b.dataset.hunk = String(c.hunk.index);
        b.addEventListener("click", () =>
          goToChange(f, c.hunk.index, (t, hk) => this.deps.onChange(t, hk ? { file: f, hunk: hk } : undefined), { dir: directionBetween(this.files, readCursor(), location.pathname, { path: f.path, hunkIndex: c.hunk.index }) }),
        );
        item.append(b);
        for (const t of this.changeTags(f, c.hunk)) item.append(t);
        if (this.deps.diff) {
          const key = this.dkey(f.path, c.hunk.index);
          const open = this.diffOpen.has(key);
          const db = el("button", "change-diff-btn");
          db.type = "button";
          db.append(icon("code"), " Diff");
          db.title = "Show the source diff of this change (d)";
          db.setAttribute("aria-expanded", String(open));
          db.addEventListener("click", () => {
            if (this.diffOpen.has(key)) this.diffOpen.delete(key);
            else this.diffOpen.add(key);
            this.renderLists();
          });
          item.append(db);
          if (open) {
            let rec = this.diffWidgets.get(this.wkey(key));
            if (!rec) this.diffWidgets.set(this.wkey(key), (rec = this.buildDiff(f, c.hunk)));
            const box = el("div", "change-diff-box");
            box.dataset.diffKey = key;
            box.append(rec.el);
            item.append(box);
          }
        }
        cl.append(item);
      }
      sec.append(cl);
      ul.append(sec);
    }
    return ul;
  }
}
