/** The review drawer: a fixed right overlay inside one Shadow DOM host. Never touches the page layout. */
import css from "./styles.css?inline";
import { api, bootstrap, isMock, type ApiError } from "./api.js";
import { button, icon, iconButton } from "./dom.js";
import { defaultBlobApi, openImageDiff, type BlobPreviewDeps, type ImageDiffHandle } from "./blob-preview.js";
import type { ApiFile, ApiHunk, ApiState } from "../shared/api.js";
import { Anchor, GOTO_KEY, findGotoTarget, goToChange, goToLine, Highlighter, normPath, readCursor, takeGoto, writeCursor, findTarget, type Target } from "./nav.js";
import { ChangeBar } from "./changebar.js";
import { installShortcuts, type Shortcut } from "./keys.js";
import { targetFromElement, type GutterTarget } from "./gutter.js";
import { snapToHunks } from "./snap.js";
import { allChanges, computeProgress, hunkOf, nextChange, progressLabel } from "./viewed-model.js";
import { ViewedStore } from "./viewed.js";
import { restoreScrollRestoration } from "./vt.js";
import { clearCache, clearPerPrState, clearStaleChangeState, identityOf, loadCacheEntry, reconcile, saveCache, SCROLL_KEY } from "./state-cache.js";
import { clearPrefetch, prefetchPages } from "./prefetch.js";
import { createDiffLoader, defaultDiffApi } from "./diff-view.js";
import { clientAdapter, clientThemeVars } from "./adapter.js";
import { setContentPrefix } from "./ctx.js";
import { clearSourceOnly, hunkRendering, recordSourceOnly, renderedOnPage, revealAncestors, sourceOnlyIdentity } from "./rendered.js";
import { actorLabel } from "./avatar.js";
import { noPrDetails, renderNoPr, renderSwitchNotice, switchNoticeText } from "./pr-detect-ui.js";
import type { CheckoutStatus, NoPrDetails } from "../shared/api.js";
import { ThreadBubbles } from "./bubbles.js";
import { ThreadStore } from "./threads.js";
import { ThreadsPanel } from "./threads-panel.js";
import { remoteHeadings } from "./nav.js";
import { Panel } from "./panel.js";
import { DiffModal } from "./diff-modal.js";
import { describeLines } from "./hunk-lines.js";
import { alignToAnchor, anchorOffset, anchorY, changeKey, KeepVisible, ScrollSpy, siteHeaderBottom, type SpyBlock } from "./spy.js";
import { Composer } from "./composer.js";
import { DraftList } from "./draft-list.js";
import { DraftStore } from "./drafts.js";
import { Gutter } from "./gutter.js";
import { SubmitDialog } from "./submit.js";
import type { Ctx, Gate } from "./ctx.js";
import { local, session } from "./storage.js";
import { DOCK_ATTR, DOCK_CSS, markDockBars } from "./dock.js";

const W_KEY = "pr-review:width";
const C_KEY = "pr-review:collapsed";
const HINT_KEY = "pr-review:hint-seen";
const DOCK_KEY = "pr-review:dock";
const HINT_SESSIONS_KEY = "pr-review:hint-sessions";
const HINT_COUNTED_KEY = "pr-review:hint-counted";
/** The tip is retired after this many sessions even when never dismissed. */
export const HINT_MAX_SESSIONS = 3;
const MIN_W = 280;
/** The most the highlight waits for the page transition to finish. */
const VT_SETTLE_MS = 120;
const RAIL_W = 34;
const DOCK_STYLE_ID = "pr-review-dock-style";
/** Count this session once and say whether the tip should still show: not after "Got it", and not after HINT_MAX_SESSIONS sessions. */
export function shouldShowTip(): boolean {
  try {
    if (local().getItem(HINT_KEY)) return false;
    let n = Number(local().getItem(HINT_SESSIONS_KEY)) || 0;
    if (!session().getItem(HINT_COUNTED_KEY)) {
      n += 1;
      local().setItem(HINT_SESSIONS_KEY, String(n));
      session().setItem(HINT_COUNTED_KEY, "1");
    }
    return n <= HINT_MAX_SESSIONS;
  } catch {
    return false;
  }
}

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

/** After a view-transition navigation the head script leaves a static placeholder drawer; reuse that element (no flash). */
function adoptHost(): HTMLElement {
  const ph = document.querySelector<HTMLElement>("pr-review-host[data-placeholder]");
  if (!ph) return document.createElement("pr-review-host");
  ph.removeAttribute("data-placeholder");
  ph.removeAttribute("inert");
  ph.shadowRoot?.replaceChildren();
  document.documentElement.style.removeProperty("padding-inline-end"); // the placeholder's early dock room; the real drawer sets its own
  return ph;
}

export class Drawer {
  readonly host = adoptHost();
  readonly shadow = this.host.shadowRoot ?? this.host.attachShadow({ mode: "open" });
  readonly layer = h("div", "layer");
  readonly aside = h("aside", "drawer");
  /** Mount point for the drafts list / composer (T1.10). */
  readonly draftsEl = h("section", "drafts");
  /** Scrollable area (panel lives here; 1.10+ may add tabs). */
  readonly bodyEl = h("div", "body");
  private fullEl!: HTMLElement;
  readonly headerEl = h("header", "top");
  readonly highlighter = new Highlighter(this.layer, () => this.visibleRight());
  state?: ApiState;
  /** Set when the server answered 409 reload-required: the PR number it is on now (null = none). Every write stays off until a reload. */
  private reloadFor?: number | null;
  /** True once /state has been revalidated against the server (always true in mock mode). Cached renders are read-only. */
  private fresh = isMock();
  /** Why writes are off right now, or null. */
  private writeBlock(): string | null {
    if (this.reloadFor !== undefined) return "This review is now for another PR. Reload the page.";
    const s = this.state;
    if (!s) return "Review data is still loading.";
    if (!this.fresh) return "Syncing with the dev server… writes are off until it answers.";
    if (s.drift.indexStale) return "The PR was updated on GitHub. Refresh the review to work on the new changes.";
    return null;
  }
  readonly viewed = new ViewedStore(() => this.state, () => this.writeBlock());
  /** Wiring for inline previews of non-page files (T1.20). Viewing is always allowed; every write goes through gate(). */
  private blobDeps: BlobPreviewDeps = {
    api: defaultBlobApi(bootstrap),
    onComment: (path) => this.commentOnFile(path),
    // "Used on" always means an image reference: land on the <img>, not on the paragraph that contains it
    onNavigate: (url, path, line) => goToLine(url, path, line, (t) => this.showTarget(t), { kind: "image" }),
    onOpen: (file) => this.openViewer(file),
  };
  private viewer?: ImageDiffHandle;
  /** Source diffs (T1.21): one shared loader, reset whenever the PR head moves. */
  private diffLoader = createDiffLoader(defaultDiffApi(bootstrap));
  /** {repo, pr, head, base} of the data the diffs were loaded for: two PRs can share a head SHA. */
  private lastIdentity?: string;
  private identityKey = (s: ApiState) => `${sourceOnlyIdentity(s)}/${s.pr.baseRefName}`;
  private panel = new Panel({
    onChange: (t, ref) => this.onChangeNav(t, ref?.hunk, ref?.file),
    openDiff: (path, idx, opener) => this.diffModal.open(path, idx, opener),
    prefetchDiff: (path) => this.prefetchDiff(path),
    onNavStart: (path, idx) => {
      this.setBusy("nav", true);
      this.panel.setPendingChange(path, idx);
    },
    alive: () => this.alive,
    viewed: this.viewed,
    writable: () => this.writeBlock() === null,
    blob: this.blobDeps,
    head: () => (this.state ? this.identityKey(this.state) : undefined),
  });
  /** The source diff of one change, in a large modal over the page. */
  private diffModal = new DiffModal({
    root: this.shadow,
    loader: this.diffLoader,
    files: () => this.state?.files ?? [],
    changes: () => allChanges(this.state?.files ?? []).map((c) => ({ path: this.state!.files[c.fileIndex]!.path, hunkIndex: c.hunkIndex })),
    canComment: (p) => this.gate(p).ok,
    onLineComment: (p, side, line, text) => this.commentOnLine(p, side, line, text),
    commentOnFile: (p) => this.commentOnFile(p),
    showOnPage: (file, hunk) => this.showChangeOnPage(file, hunk),
    composerEl: () => this.composer?.el ?? null,
    reserve: () => Math.round(this.aside.getBoundingClientRect().width) || parseInt(this.aside.style.getPropertyValue("--prr-w"), 10) || 380,
    restoreFocus: (p, i) => this.panel.diffButton(p, i),
    onClose: () => this.spy.resume(),
  });
  /** Which change the reader is looking at on the rendered page; the drawer marks its row. */
  private spy = new ScrollSpy({
    blocks: () => this.spyBlocks(),
    onCurrent: (key) => this.markCurrentChange(key),
    paused: () => this.diffModal.isOpen,
    headerBottom: siteHeaderBottom,
  });
  private keep?: KeepVisible;
  /** Why the drawer is busy (a navigation is landing, the state is being refreshed); a thin indeterminate line shows while any is set. */
  private busy = new Set<string>();
  private busyLine = h("div", "busyline");
  private setBusy(why: string, on: boolean) {
    if (on) this.busy.add(why);
    else this.busy.delete(why);
    const b = this.busy.size > 0;
    this.busyLine.toggleAttribute("data-busy", b);
    this.aside.setAttribute("aria-busy", String(b));
  }
  /** Diffs asked for ahead of time (a navigation landing, a row under the pointer): deduplicated by the loader, and bounded here. */
  private prefetched = new Set<string>();
  private prefetchDiff(path: string) {
    if (this.prefetched.has(path) || this.prefetched.size >= 8 || !this.alive) return;
    this.prefetched.add(path);
    this.diffLoader.load(path).catch(() => this.prefetched.delete(path));
  }
  private syncEl = h("span", "badge sync", "Syncing…");
  private bar = new ChangeBar(this.layer, () => this.visibleRight());
  private includeViewed = session().getItem("pr-review:incl-viewed") === "1";
  private unKeys?: () => void;
  private helpEl?: HTMLElement;
  private prev = iconButton("up", "Previous unviewed change");
  private next = iconButton("down", "Next unviewed change");
  /** Thin progress under the byline (the one progress bar; it holds the accessible label). */
  private hbar = h("div", "hbar");
  private hfill = h("div", "hbar-fill");
  private counter = h("span", "meta");
  private collapseBtn = iconButton("chevrons-right", "Collapse PR review (Esc)");
  private railBtn = iconButton("chevrons-left", "Expand PR review");
  /** Dock toggle: the label says what pressing it does, in place. Overlay is the default. */
  private dockBtn = h("button", "dock-btn", "Dock");
  private docked = local().getItem(DOCK_KEY) === "1";
  /** The slim rail's glanceable state: unsent drafts and review progress. */
  private railDrafts = h("span", "rail-drafts");
  private railProg = h("span", "rail-prog");
  private railFill = h("span", "rail-prog-fill");
  private railCount = h("span", "rail-count");
  private railDone = h("span", "rail-done");
  /** The collapsed rail's vertical label: "#n · title" once the state is loaded, "PR review" before and on errors. */
  private railTitle = h("span", "vt", "PR review");
  /** The tip's first-session decision, taken once per drawer so re-renders do not count sessions again. */
  private tipOn = shouldShowTip();
  /** Polite live region: screen readers hear where a navigation landed. */
  private liveEl = Object.assign(h("div", "sr-only"), { role: "status" });
  private submitBtn = h("button", "primary", "Submit review");
  /** Footer bar: the draft count and the one place to submit (kept apart from the navigation controls above). */
  private readonly footerEl = h("footer", "foot");
  private footCount = h("span", "foot-count");
  /** The full gate for one path (drift, deleted file, not in the PR) at the moment of a write; without a path, just the state-wide block. */
  private blockReason(path?: string): string | null {
    const w = this.writeBlock();
    if (w || !path) return w;
    const g = this.gate(path);
    return g.ok ? null : g.reason;
  }
  readonly drafts = new DraftStore(() => this.state, (p) => this.blockReason(p));
  /** Teammates' review threads (T1.19): loaded lazily after /state; reply and resolve go through the same write gate. */
  readonly threads = new ThreadStore(this.drafts, () => this.writeBlock());
  private threadsPanel = new ThreadsPanel({
    store: this.threads,
    getState: () => this.state,
    gate: (p) => this.gate(p),
    writable: () => this.writeBlock() === null,
    flash: (m, k) => this.flash(m, k),
    goTo: (t) => this.goToThread(t),
    editDraft: (d) => this.composer.edit(d),
  });
  private bubbles = new ThreadBubbles(
    this.layer,
    () => this.threads.threads(),
    () => this.state,
    () => this.visibleRight(),
    (id) => {
      this.setCollapsed(false);
      this.threadsPanel.reveal(id);
    },
  );
  private composerEl = h("div");
  private ctx: Ctx;
  private composer: Composer;
  private stateSubs = new Set<() => void>();
  /** Land focus on the list container (never on the body or a removed node). */
  /** A variant switch changed which blocks are shown: forget what the other pages showed and re-label from this page. */
  private stopVariantWatch?: () => void;
  private onVersion = () => {
    if (!this.alive || !this.state) return;
    clearSourceOnly();
    recordSourceOnly(document, this.state.files, sourceOnlyIdentity(this.state));
    this.panel.render(this.state.files);
    this.spy.rebuild(); // another variant is showing: other blocks count
  };
  private focusList() {
    this.bodyEl.tabIndex = -1;
    this.bodyEl.focus({ preventScroll: true });
  }
  private gutter: Gutter;
  private submitDlg: SubmitDialog;
  private list: DraftList;

  constructor() {
    // An adopted placeholder already has "all: initial" plus the head script's inline view-transition-name; the `all` shorthand would reset it.
    if (!this.host.hasAttribute("style")) this.host.style.setProperty("all", "initial");
    // The inline `all: initial` (so page styles can't leak in) also resets color-scheme, and inline beats :host rules:
    // re-inherit the page's light/dark here so native controls (checkboxes, scrollbars) match the theme.
    this.host.style.setProperty("color-scheme", "inherit");
    for (const [k, v] of Object.entries(clientThemeVars())) this.host.style.setProperty(k, v);
    const style = document.createElement("style");
    style.textContent = css;
    this.aside.setAttribute("aria-label", "PR review");
    const resize = h("div", "resize");
    resize.setAttribute("role", "separator");
    resize.setAttribute("aria-orientation", "vertical");
    resize.setAttribute("aria-label", "Resize review drawer");
    resize.tabIndex = 0;
    const rail = h("div", "rail");
    this.railDrafts.hidden = true;
    this.railProg.setAttribute("role", "progressbar");
    this.railProg.setAttribute("aria-valuemin", "0");
    this.railProg.setAttribute("aria-valuemin", "0");
    const track = h("span", "rail-track");
    track.append(this.railFill);
    this.railDone.append(icon("check", undefined, 12));
    this.railDone.hidden = true;
    this.railProg.append(this.railDone, this.railCount, track);
    this.railProg.hidden = true;
    rail.append(this.railBtn, this.railProg, this.railDrafts, this.railTitle);
    const full = (this.fullEl = h("div", "full"));
    this.footerEl.append(this.footCount, this.submitBtn);
    full.append(this.headerEl, this.bodyEl, this.draftsEl, this.footerEl);
    this.ctx = {
      shadow: this.shadow,
      layer: this.layer,
      draftsEl: this.draftsEl,
      drafts: this.drafts,
      getState: () => this.state,
      reloadState: () => this.reloadState(),
      expand: () => this.setCollapsed(false),
      composing: (on) => this.setComposing(on),
      onStateChange: (fn) => (this.stateSubs.add(fn), () => void this.stateSubs.delete(fn)),
      focusFallback: () => (this.diffModal.isOpen && !this.composer.isOpen ? this.diffModal.focusInside() : this.focusList()),
      editDraft: (d) => this.composer.edit(d),
      gate: (p) => this.gate(p),
      visibleRight: () => this.visibleRight(),
      writable: () => this.writeBlock() === null,
      flash: (m, k) => this.flash(m, k),
      showTarget: (t) => this.showTarget(t),
      openSubmit: () => this.submitDlg.open(),
    };
    this.composer = new Composer(this.ctx);
    this.list = new DraftList(this.ctx, this.composer);
    this.submitDlg = new SubmitDialog(this.ctx);
    this.gutter = new Gutter(this.ctx, this.host, (t) => this.openComposerOn(t));
    this.draftsEl.append(this.composer.el, this.list.el);
    this.drafts.subscribe(() => {
      this.panel.counts = this.drafts.counts();
      if (this.state) this.panel.render(this.state.files);
      this.updateSubmit();
    });
    this.submitBtn.addEventListener("click", () => this.submitDlg.open());
    this.viewed.onError = (m) => this.flash(m, "err");
    this.viewed.onUnsure = () => {
      this.flash("Could not confirm that a change was saved. Showing the current state.", "err");
      void this.reloadState();
    };
    this.viewed.onConflict = () => {
      this.flash("A change was not saved: it was changed elsewhere in the meantime. Showing the current state.", "err");
      void this.reloadState();
    };
    this.viewed.onStale = (d) => {
      const s2 = this.state;
      if (!s2) return;
      s2.drift = { ...s2.drift, indexStale: true, indexedHead: d.indexedHead ?? s2.drift.indexedHead, prHead: d.prHead ?? s2.drift.prHead };
      this.stateChanged();
    };
    this.viewed.subscribe(() => {
      if (!this.state) return;
      this.panel.render(this.state.files);
      this.updateCounter();
      this.bar.render();
    });
    this.drafts.subscribe(() => this.saveSoon());
    this.viewed.subscribe(() => this.saveSoon());
    window.addEventListener("pagehide", this.onHide);
    window.addEventListener("pageshow", this.onShow);
    this.unKeys = installShortcuts(document, this.shadow, (k) => this.runShortcut(k));
    document.addEventListener("click", this.onPageClick, true);
    this.stopVariantWatch = clientAdapter().observeVariantChanges(this.onVersion);
    this.liveEl.setAttribute("aria-live", "polite");
    this.liveEl.setAttribute("aria-atomic", "true");
    this.busyLine.setAttribute("aria-hidden", "true");
    this.aside.append(this.busyLine, resize, rail, full, this.liveEl);
    this.shadow.append(style, this.layer, this.aside);
    this.bodyEl.append(this.panel.root, this.threadsPanel.root);
    this.threads.subscribe(() => this.bubbles.rebuild());
    this.drafts.subscribe(() => this.threadsPanel.render());
    this.setWidth(Number(local().getItem(W_KEY)) || 380);
    // Without an explicit choice, a narrow window starts on the slim rail (at 1024px the drawer would cover over a third of the page).
    const pref = local().getItem(C_KEY);
    this.setCollapsed(pref === "1" || (pref === null && innerWidth < 1200), false);
    this.setDocked(this.docked, false);
    this.wire(resize);
    api.onReloadRequired?.((pr) => {
      if (!this.alive || this.reloadFor === pr) return;
      this.reloadFor = pr;
      this.stateChanged();
    });
    this.renderHeader();
    if (session().getItem(GOTO_KEY)) this.setBusy("nav", true); // a change navigation is landing on this page
    this.setBusy("state", !isMock());
  }

  private listScroll = 0;
  /** The composer takes over the drawer body while it is open; the list's scroll position comes back afterwards. */
  private setComposing(on: boolean) {
    if (on === this.fullEl.classList.contains("composing")) return;
    if (on) this.listScroll = this.bodyEl.scrollTop;
    this.fullEl.classList.toggle("composing", on);
    if (!on) requestAnimationFrame(() => (this.bodyEl.scrollTop = this.listScroll));
    this.diffModal.setComposing(on);
  }

  /** Where the visible page ends: the left edge of whatever the drawer currently occupies (the 34px rail when collapsed, the whole drawer when expanded), minus a clearance. */
  visibleRight(): number {
    const CLEARANCE = 8;
    const r = this.aside.getBoundingClientRect();
    if (r.width > 0) return r.left - CLEARANCE;
    // not laid out (or no layout engine): derive the same edge from the drawer's own sizing
    const w = this.collapsed ? RAIL_W : parseInt(this.aside.style.getPropertyValue("--prr-w"), 10) || 380;
    return innerWidth - w - CLEARANCE;
  }

  /** The drawer's width or state changed: everything anchored to the page re-places itself. */
  private relayout() {
    if (!this.alive) return;
    this.highlighter.reposition();
    this.bar.reposition();
    this.bubbles.reposition();
    this.gutter?.reposition();
  }

  private setWidth(w: number) {
    const w2 = Math.max(MIN_W, Math.min(w, Math.round(innerWidth * 0.9)));
    this.aside.style.setProperty("--prr-w", `${w2}px`);
    this.placeHelp();
    this.applyDock();
    this.relayout();
    return w2;
  }

  setCollapsed(c: boolean, persist = true) {
    this.aside.classList.toggle("collapsed", c);
    this.collapseBtn.setAttribute("aria-expanded", String(!c));
    if (persist) local().setItem(C_KEY, c ? "1" : "0");
    this.applyDock();
    this.relayout();
  }

  get isDocked() {
    return this.docked;
  }
  /** Overlay (default): the panel floats over the page. Docked: the page gives it room and reflows beside it. */
  setDocked(on: boolean, persist = true) {
    this.docked = on;
    this.aside.classList.toggle("docked", on);
    this.dockBtn.textContent = on ? "Undock" : "Dock";
    this.dockBtn.title = on ? "Float the panel over the page again" : "Dock the panel beside the page so it never covers content";
    this.dockBtn.setAttribute("aria-label", on ? "Undock panel: float it over the page" : "Dock panel beside the page");
    if (persist) local().setItem(DOCK_KEY, on ? "1" : "0");
    this.applyDock();
    this.relayout();
  }
  private applyDock() {
    const root = document.documentElement;
    if (!this.docked || !this.alive) {
      root.removeAttribute(DOCK_ATTR);
      document.querySelectorAll("[data-pr-review-dock-bar]").forEach((e) => e.removeAttribute("data-pr-review-dock-bar"));
      root.style.removeProperty("--prr-dock-w");
      return;
    }
    if (!document.getElementById(DOCK_STYLE_ID)) {
      const st = document.createElement("style");
      st.id = DOCK_STYLE_ID;
      st.textContent = DOCK_CSS;
      document.head.append(st);
    }
    const w = this.collapsed ? RAIL_W : parseInt(this.aside.style.getPropertyValue("--prr-w"), 10) || 380;
    root.style.setProperty("--prr-dock-w", `${w}px`);
    root.setAttribute(DOCK_ATTR, "");
    markDockBars(document); // a bar no known selector covers still stops short of the panel
  }
  get collapsed() {
    return this.aside.classList.contains("collapsed");
  }

  private wire(resize: HTMLElement) {
    this.collapseBtn.addEventListener("click", () => {
      this.setCollapsed(true);
      this.railBtn.focus();
    });
    this.dockBtn.type = "button";
    this.dockBtn.addEventListener("click", () => this.setDocked(!this.docked));
    this.railBtn.addEventListener("click", () => {
      this.setCollapsed(false);
      this.collapseBtn.focus();
    });
    resize.addEventListener("pointerdown", (e) => {
      resize.setPointerCapture(e.pointerId);
      resize.classList.add("drag");
      const move = (ev: PointerEvent) => this.setWidth(innerWidth - ev.clientX);
      const up = () => {
        resize.classList.remove("drag");
        resize.removeEventListener("pointermove", move);
        resize.removeEventListener("pointerup", up);
        local().setItem(W_KEY, String(parseInt(this.aside.style.getPropertyValue("--prr-w"), 10)));
      };
      resize.addEventListener("pointermove", move);
      resize.addEventListener("pointerup", up);
    });
    resize.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      const cur = parseInt(this.aside.style.getPropertyValue("--prr-w"), 10);
      const w = this.setWidth(cur + (e.key === "ArrowLeft" ? 24 : -24));
      local().setItem(W_KEY, String(w));
    });
    this.prev.addEventListener("click", () => this.step(-1));
    this.next.addEventListener("click", () => this.step(1));
    this.onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        // innermost first: image viewer, submit dialog, composer, and only then the drawer
        if (this.helpEl) {
          e.preventDefault();
          return this.closeHelp(true);
        }
        if (this.viewer) return this.viewer.close();
        if (this.diffModal.isOpen && !this.composer.isOpen && !this.submitDlg.isOpen) return this.diffModal.close();
        if (this.submitDlg.isOpen) return this.submitDlg.close();
        if (this.composer.isOpen) return this.composer.requestClose();
      }
      if (e.key === "Escape" && !this.collapsed && !e.defaultPrevented) {
        const t = e.composedPath()[0] as HTMLElement | undefined;
        if (t && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) && !this.shadow.contains(t)) return;
        this.setCollapsed(true);
        this.railBtn.focus();
      }
    };
    document.addEventListener("keydown", this.onKey);
  }
  private onKey!: (e: KeyboardEvent) => void;

  /** False once destroy() ran; every async continuation must check this before touching the DOM or adding listeners. */
  private alive = true;
  get isAlive() {
    return this.alive;
  }

  /** Shift-click on a page block while the composer is open widens its range. Never touches the site DOM. */
  private onPageClick = (e: MouseEvent) => {
    if (!e.shiftKey || !this.composer.isOpen || e.composedPath().includes(this.host)) return;
    const t = targetFromElement(e.target as Element | null);
    if (t && this.composer.extend(t)) {
      e.preventDefault();
      e.stopPropagation();
      getSelection()?.removeAllRanges();
    }
  };

  private saveTimer = 0;
  private saveSoon() {
    if (!this.alive) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => this.alive && this.state && saveCache(this.viewed.confirmedView(this.state)), 50);
  }
  /** Back/forward cache restore: what was queued or in flight may not have been saved. Send it again (observing the outcome), then revalidate. */
  private onShow = (e: PageTransitionEvent) => {
    if (!e.persisted || !this.alive) return;
    void this.viewed.resync().then(() => { if (this.alive) void this.reloadState(); });
  };
  /** Leaving the page: persist state and drawer scroll so the next page renders the drawer synchronously. */
  private onHide = () => {
    if (!this.alive) return;
    this.viewed.flush(); // best effort (keepalive); the durable queue keeps every unconfirmed toggle either way. The cache holds only confirmed state
    if (this.state) saveCache(this.viewed.confirmedView(this.state));
    try {
      session().setItem(SCROLL_KEY, String(this.bodyEl.scrollTop));
    } catch {
      /* ignore */
    }
  };

  /** Idempotent. Tears down listeners, timers, overlays and detaches the host; in-flight loads become no-ops. */
  destroy() {
    if (!this.alive) return;
    this.alive = false;
    api.onReloadRequired?.(() => {});
    clearInterval(this.checkoutTimer);
    document.removeEventListener("visibilitychange", this.pollCheckout);
    document.removeEventListener("keydown", this.onKey);
    this.unKeys?.();
    document.removeEventListener("click", this.onPageClick, true);
    this.stopVariantWatch?.();
    this.stopVariantWatch = undefined;
    this.anchor?.stop();
    this.diffLoader.dispose();
    this.panel.dispose();
    this.viewer?.close();
    restoreScrollRestoration();
    window.removeEventListener("pagehide", this.onHide);
    window.removeEventListener("pageshow", this.onShow);
    clearTimeout(this.saveTimer);
    clearPrefetch();
    this.bar.dispose();
    this.viewed.dispose();
    this.helpEl?.remove();
    document.removeEventListener("pointerdown", this.onHelpOutside, true);
    this.gutter.stop();
    this.bubbles.stop();
    this.threadsPanel.dispose();
    this.threads.dispose();
    this.highlighter.dispose();
    this.clearRowFlash();
    this.spy.dispose();
    this.keep?.dispose();
    this.diffModal.dispose();
    this.composer.destroy();
    this.submitDlg.destroy();
    this.list.dispose();
    this.drafts.dispose();
    this.applyDock();
    this.host.remove();
  }

  showTarget(t: Target | null, scroll: boolean | "none" = true) {
    if (!this.alive) return;
    if (t) {
      this.announceChange();
      const cur = readCursor();
      if (cur && this.state?.files.some((f) => f.path === cur.path && f.url && normPath(f.url) === normPath(location.pathname))) this.spy.setCurrent(changeKey(cur.path, cur.hunkIndex));
      revealAncestors(t.el); // before the highlight: a hidden tab or a closed <details> has no box to draw around
      this.highlighter.show(t, 4500, scroll);
      this.showBar(t);
      this.prefetchNeighbours();
    } else this.unmappable();
  }

  /** Thread card → "Go to line": same page scrolls and highlights; another page navigates; no page opens the thread on GitHub. */
  private goToThread(t: { path: string; line: number | null; originalLine: number | null; comments: Array<{ url: string }> }) {
    const f = this.state?.files.find((x) => x.path === t.path);
    const line = t.line ?? t.originalLine ?? 1;
    if (f?.url) return goToLine(f.url, t.path, line, (tg) => this.showTarget(tg));
    const href = t.comments[0]?.url;
    if (href && href.startsWith("https://github.com/")) window.open(href, "_blank", "noopener,noreferrer");
  }

  /** "Change 12 of 417, Passwords, lines 160–162": what the reviewer just landed on, for assistive technology. */
  private announceChange() {
    const s = this.state;
    const cur = readCursor();
    if (!s || !cur) return;
    const list = allChanges(s.files);
    const i = list.findIndex((c) => s.files[c.fileIndex].path === cur.path && c.hunkIndex === cur.hunkIndex);
    const f = s.files.find((x) => x.path === cur.path);
    const hk = f && hunkOf(f, cur.hunkIndex);
    if (i < 0 || !f || !hk) return;
    const name = f.title ?? f.path.split("/").pop();
    const where = describeLines(hk, f);
    this.liveEl.textContent = `Change ${i + 1} of ${list.length}, ${name}, ${where}${hk.viewed ? ", viewed" : ""}`;
  }

  /** The visible rendered blocks of this page's changes, one per element, in document order. Blocks of hidden variants do not count. */
  private spyBlocks(): SpyBlock[] {
    const s = this.state;
    if (!s) return [];
    const seen = new Set<Element>();
    const out: SpyBlock[] = [];
    for (const f of s.files) {
      if (!f.isPage || !f.url || normPath(f.url) !== normPath(location.pathname)) continue;
      for (const h of f.hunks) {
        if (h.region === "frontmatter" || hunkRendering(document, f.path, h).state !== "visible") continue;
        const t = findTarget(document, f.path, h);
        if (!t || seen.has(t.el) || t.el.getClientRects().length === 0) continue;
        seen.add(t.el);
        out.push({ key: changeKey(f.path, h.index), el: t.el });
      }
    }
    return out.sort((a, b) => (a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
  }

  /** Mark the current change's row (aria-current, no announcement) and keep it in view unless the reader is using the drawer. */
  private markCurrentChange(key: string | null) {
    if (!this.alive) return;
    if (!key) return this.panel.setCurrentChange(null);
    const i = key.indexOf("\u0000");
    const path = key.slice(0, i);
    const hunkIndex = Number(key.slice(i + 1));
    this.panel.setCurrentChange(path, hunkIndex);
    if (!this.spy.isPinned) writeCursor(path, hunkIndex); // the reader scrolled here: this is the cursor now
    const row = this.panel.currentRow();
    if (!row) return; // its file is collapsed: only the file row stays tinted; nothing is expanded for the reader
    this.keep ??= new KeepVisible(this.bodyEl, this.aside, () => !!this.shadow.activeElement && this.aside.contains(this.shadow.activeElement));
    this.keep.reveal(row);
  }

  /** Neutral (not an error): the change exists, but this page has no block to point at. Offer the next step. */
  private unmappable() {
    const note = h("div", "banner note");
    note.setAttribute("role", "status");
    note.append("Couldn't point at that change on this page: it may sit inside a component or a code block the page can't map. ");
    const cur = readCursor();
    const f = cur && this.state?.files.find((x) => x.path === cur.path);
    if (f) {
      note.append(button("Comment on the file", () => {
        const g = this.gate(f.path);
        if (!g.ok) return this.flash(g.reason, "info");
        this.composer.openFile(f.path);
        note.remove();
      }));
      const a = h("a", "", "Open the diff on GitHub");
      a.href = f.diffUrl;
      a.target = "_blank";
      a.rel = "noreferrer noopener";
      note.append(" ", a);
    }
    this.headerEl.append(note);
    setTimeout(() => note.remove(), 12000);
  }

  flash(msg: string, kind: "info" | "err" = "err") {
    if (!this.alive) return;
    const b = h("div", kind === "err" ? "banner err" : "banner ok", msg);
    b.setAttribute("role", kind === "err" ? "alert" : "status");
    this.headerEl.append(b);
    setTimeout(() => b.remove(), kind === "err" ? 8000 : 4000);
  }

  gate(path: string): Gate {
    const s = this.state;
    if (!s) return { ok: false, reason: "Review data is still loading." };
    const block = this.writeBlock();
    if (block) return s.drift.indexStale ? { ok: false, reason: block, commands: `npm run review -- --refresh ${s.pr.number}` } : { ok: false, reason: block };
    if (!s.drift.ok)
      return {
        ok: false,
        reason: "Local checkout is not at the PR head, so comments are blocked (they would land on the wrong lines).",
        commands: `git fetch origin pull/${s.pr.number}/head\ngit checkout ${s.drift.prHead ?? "FETCH_HEAD"}`,
      };
    const f = s.files.find((x) => x.path === path);
    if (!f) return { ok: false, reason: "This page is not part of the PR. Open a changed page to comment." };
    if (f.disabled) return { ok: false, reason: "This file is deleted in the PR; comment on it on GitHub." };
    return { ok: true };
  }

  private commentOnFile(path: string) {
    const g = this.gate(path);
    if (!g.ok) return this.flash(g.reason, "info");
    this.composer.openFile(path);
  }

  private openViewer(file: ApiFile) {
    this.viewer?.close();
    const wrap = h("div", "viewer-wrap");
    const panel = h("div", "viewer-panel");
    wrap.append(panel);
    this.shadow.append(wrap);
    wrap.addEventListener("pointerdown", (e) => {
      if (e.target === wrap) this.viewer?.close();
    });
    this.viewer = openImageDiff(file, this.blobDeps, panel, {
      onClose: () => {
        wrap.remove();
        this.viewer = undefined;
      },
    });
  }

  /** Header, submit button and write gates after the state's own flags changed. */
  private stateChanged() {
    if (!this.alive) return;
    this.renderHeader();
    this.panel.refreshEnabled();
    this.updateSubmit();
    this.bar.render();
  }

  async reloadState() {
    try {
      const fresh = await api.state();
      if (!this.alive) return;
      const moved = this.noteHead(fresh);
      if (this.state) Object.assign(this.state, fresh);
      else this.state = fresh;
      this.viewed.overlay(this.state); // what the user did and the server has not answered yet stays shown
      setContentPrefix(fresh.contentPrefix);
      this.drafts.replaceAll(fresh.drafts);
      if (moved) this.renderAll(); // new hunks: rebuild the panel (and its open diffs) from them
      this.stateChanged();
      if (moved) this.diffModal.refresh();
      void this.composer.headArrived();
    } catch {
      void this.composer.headArrived();
      /* keep the old state */
    }
  }

  private updateSubmit() {
    const n = this.drafts.list().length;
    this.railDrafts.hidden = !n;
    this.railDrafts.replaceChildren(icon("comment"), String(n));
    this.railDrafts.title = this.railDrafts.ariaLabel = `${n} draft comment${n === 1 ? "" : "s"}`;
    this.footCount.textContent = n ? `${n} draft comment${n === 1 ? "" : "s"}` : "No comments yet";
    this.submitBtn.textContent = "Submit review…";
    this.stateSubs.forEach((f) => f());
    this.submitBtn.disabled = !this.state || this.writeBlock() !== null;
    this.submitBtn.title = this.writeBlock() ?? "";
  }

  private step(dir: 1 | -1) {
    const s = this.state;
    if (!s) return;
    const cursor = this.effectiveCursor();
    const c = nextChange(s.files, cursor, dir, this.includeViewed, location.pathname);
    if (c && cursor) {
      // announce wrap-around instead of wrapping silently
      const list = allChanges(s.files);
      const at = list.findIndex((x) => s.files[x.fileIndex].path === cursor.path && x.hunkIndex === cursor.hunkIndex);
      const to = list.findIndex((x) => x.fileIndex === c.fileIndex && x.hunkIndex === c.hunkIndex);
      if (at >= 0 && ((dir === 1 && to <= at) || (dir === -1 && to >= at))) {
        this.flash(dir === 1 ? `Back to the first ${this.includeViewed ? "" : "unviewed "}change` : `Back to the last ${this.includeViewed ? "" : "unviewed "}change`, "info");
      }
    }
    if (!c) {
      this.flash(s.files.length && computeProgress(s.files).viewed >= computeProgress(s.files).total ? "Nothing left to review: every change is viewed. Tick “include viewed” to browse them." : "No changes to go to.", "info");
      this.bar.render();
      return;
    }
    const file = s.files[c.fileIndex]!;
    goToChange(file, c.hunkIndex, (t, hk) => this.onChangeNav(t, hk, file), { dir: dir === 1 ? "forward" : "backward" });
    this.updateCounter();
  }

  /**
   * Where j/k step from and what v, c and d act on. After the reader scrolled by hand, that is the change the scroll-spy highlights
   * (it is also written to the cursor, so every consumer agrees). While an explicit navigation is pinned (j/k, a row click, "Show on
   * page") it is the navigation's target. With nothing current (nothing of this page in view) the last cursor is kept, as before:
   * j/k continue from where the reader last was, and with no cursor on this page the block nearest the viewport centre is used.
   */
  private effectiveCursor(): { path: string; hunkIndex: number } | null {
    const key = this.spy.current;
    if (key && !this.spy.isPinned) {
      const i = key.indexOf("\u0000");
      return { path: key.slice(0, i), hunkIndex: Number(key.slice(i + 1)) };
    }
    return readCursor();
  }

  /** The change the reviewer is "on": last navigated/highlighted, else the block nearest the viewport centre. */
  private currentRef(): { fileIndex: number; hunkIndex: number } | null {
    const s = this.state;
    if (!s) return null;
    const cur = this.effectiveCursor();
    if (cur) {
      const fi = s.files.findIndex((f) => f.path === cur.path);
      const f = s.files[fi];
      if (f?.url && normPath(f.url) === normPath(location.pathname) && hunkOf(f, cur.hunkIndex)) return { fileIndex: fi, hunkIndex: cur.hunkIndex };
    }
    let best: { fileIndex: number; hunkIndex: number } | null = null;
    let bestD = Infinity;
    const mid = innerHeight / 2;
    for (const c of allChanges(s.files)) {
      const f = s.files[c.fileIndex];
      if (!f.url || normPath(f.url) !== normPath(location.pathname)) continue;
      const hk = hunkOf(f, c.hunkIndex);
      const t = hk && findTarget(document, f.path, hk);
      if (!t) continue;
      const r = t.el.getBoundingClientRect();
      const d = Math.abs((r.top + r.bottom) / 2 - mid);
      if (d < bestD) {
        bestD = d;
        best = { fileIndex: c.fileIndex, hunkIndex: c.hunkIndex };
      }
    }
    return best;
  }

  /** Warm the next/previous unviewed change's page (HTTP prefetch + heading ids) so navigation lands instantly. */
  private prefetchNeighbours() {
    const s = this.state;
    if (!s || isMock()) return;
    const cur = readCursor();
    const urls: string[] = [];
    for (const d of [1, -1] as const) {
      const c = nextChange(s.files, cur, d, this.includeViewed, location.pathname);
      const u = c && s.files[c.fileIndex].url;
      if (u && normPath(u) !== normPath(location.pathname)) urls.push(u);
    }
    prefetchPages(urls);
    for (const u of urls) void remoteHeadings(u);
  }

  /**
   * Arriving at a change: point at it on the page when the page shows it; otherwise (frontmatter, source-only, nothing
   * mappable) show its source diff in the drawer instead of an apology.
   */
  private onChangeNav(t: Target | null, hunk?: ApiHunk, file?: ApiFile) {
    if (hunk && file?.url && normPath(file.url) === normPath(location.pathname)) this.spy.setCurrent(changeKey(file.path, hunk.index)); // pinned until the reader scrolls, even for a change with no block
    if (hunk && file && (!t || hunk.region === "frontmatter" || !renderedOnPage(document, file.path, hunk))) return this.openDiff(file.path, hunk.index);
    this.showTarget(t);
  }

  /** Open one change's source diff in the modal (the drawer lists its file) and announce it. */
  openDiff(path: string, hunkIndex: number) {
    this.setCollapsed(false);
    this.panel.openDiff(path, hunkIndex);
    this.liveEl.textContent = "Showing the source diff of this change";
  }

  /** The modal's "Show on page" (it has already closed): same page highlights the block, switching a hidden variant first; another page navigates there. */
  private showChangeOnPage(file: ApiFile, hunk: ApiHunk) {
    if (file.url && normPath(file.url) !== normPath(location.pathname)) {
      goToChange(file, hunk.index, (t, hk) => this.onChangeNav(t, hk, file), { dir: "forward" });
      return;
    }
    const t = findTarget(document, file.path, hunk);
    if (!t) return this.flash("Nothing on this page shows that change.", "info");
    this.spy.setCurrent(changeKey(file.path, hunk.index)); // before the scroll: the spy carries on from here
    this.showTarget(t);
  }

  /** A "+" on a line of a source diff: RIGHT uses the normal flow (suggestions included), LEFT is a comment on a removed line. */
  private commentOnLine(path: string, side: "LEFT" | "RIGHT", line: number, text: string) {
    const g = this.gate(path);
    if (!g.ok) return this.flash(g.reason, "info");
    if (side === "LEFT") this.composer.openLeft(path, line, text);
    else this.composer.openLine(path, line, text);
  }

  private showBar(t: Target) {
    const s = this.state;
    const cur = readCursor();
    if (!s || !cur) return;
    const f = s.files.find((x) => x.path === cur.path);
    const hk = f && hunkOf(f, cur.hunkIndex);
    if (!f || !hk || !hk.fingerprint) return this.bar.hide();
    this.bar.show(t, {
      isViewed: () => !!hunkOf(f, cur.hunkIndex)?.viewed,
      toggle: () => void this.viewed.set({ fingerprints: [hk.fingerprint], viewed: !hunkOf(f, cur.hunkIndex)?.viewed }),
      markAndNext: () => {
        void this.viewed.set({ fingerprints: [hk.fingerprint], viewed: true });
        this.step(1);
      },
      next: () => this.step(1),
      diff: () => this.openDiff(f.path, cur.hunkIndex),
      message: () => {
        const p = computeProgress(s.files);
        return p.viewed >= p.total && p.total > 0 && !this.includeViewed ? "All changes viewed" : null;
      },
    });
  }

  private flashRowTimer = 0;
  private flashRow?: HTMLElement;
  private clearRowFlash() {
    window.clearTimeout(this.flashRowTimer);
    this.flashRow?.removeAttribute("data-flash");
    this.flashRow = undefined;
  }
  /**
   * `h`: show the page highlight of the current change again (the one `v`, `c` and `d` act on). It only re-draws: the current change,
   * the cursor, viewed state and history are untouched and focus does not move. A block hidden in a tab or a closed <details> is revealed
   * the way navigation reveals it, and the page is aligned with the same anchor geometry. Highlighter.show() clears the previous box,
   * timers and listeners, so a repeat (mid-fade or after the fade) leaves exactly one highlight.
   */
  private replayHighlight() {
    const s = this.state;
    const c = this.currentRef();
    if (!s || !c) return this.flash("Click a change or press j to pick one first.", "info");
    const f = s.files[c.fileIndex]!;
    const hk = hunkOf(f, c.hunkIndex);
    const t = hk && f.url && normPath(f.url) === normPath(location.pathname) && hk.region !== "frontmatter" ? findTarget(document, f.path, hk) : null;
    if (!hk || !t || hunkRendering(document, f.path, hk).state === "none") return this.flash("This change isn't on this page. Press d to see its diff.", "info");
    // the replay scroll must not change the selection: pin the current change with the same mechanism explicit navigation uses, so the
    // spy's intermediate blocks cannot select another change or write the cursor (it releases on the reader's own scroll, as after j/k)
    this.spy.setCurrent(changeKey(f.path, hk.index));
    revealAncestors(t.el);
    this.highlighter.show(t, 4500, true);
    const row = this.panel.currentRow();
    if (row) {
      this.keep ??= new KeepVisible(this.bodyEl, this.aside, () => !!this.shadow.activeElement && this.aside.contains(this.shadow.activeElement));
      this.keep.reveal(row, true);
      this.clearRowFlash(); // a previously emphasized row (another change) must not stay tinted
      void row.offsetWidth;
      row.setAttribute("data-flash", "");
      this.flashRow = row;
      this.flashRowTimer = window.setTimeout(() => this.clearRowFlash(), 1200);
    }
  }

  private runShortcut(k: Shortcut) {
    if (!this.alive) return;
    if (k === "help") return this.toggleHelp();
    if (k === "comment") return this.commentOnCurrent();
    if (k === "highlight") return this.replayHighlight();
    if (k === "diff") {
      const c = this.currentRef();
      const f = c && this.state?.files[c.fileIndex];
      if (!f || !c) return this.flash("Click a change or press j to pick one first.", "info");
      return this.openDiff(f.path, c.hunkIndex);
    }
    if (k === "next") return this.step(1);
    if (k === "prev") return this.step(-1);
    const s = this.state;
    const c = this.currentRef();
    if (!s || !c) return this.flash("Click a change or press j to pick one first.", "info");
    const f = s.files[c.fileIndex];
    if (k === "file") void this.viewed.set({ paths: [f.path], viewed: !f.viewed });
    else {
      const hk = hunkOf(f, c.hunkIndex);
      if (hk?.fingerprint) void this.viewed.set({ fingerprints: [hk.fingerprint], viewed: !hk.viewed });
    }
  }

  /** `c`: open the composer on the current change (the block, or the changed code lines' block). */
  private commentOnCurrent() {
    const s = this.state;
    const c = this.currentRef();
    if (!s || !c) return this.flash("Click a change or press j to pick one first.", "info");
    const f = s.files[c.fileIndex];
    const hk = hunkOf(f, c.hunkIndex);
    const t = hk && findTarget(document, f.path, hk);
    const target = t && targetFromElement(t.lines[0] ?? t.el);
    if (!target) return this.flash("Could not find that change on this page to comment on.", "info");
    const g = this.gate(target.path);
    if (!g.ok) return this.flash(g.reason, "info");
    this.openComposerOn(target);
  }

  /** Default the range to the part of the block inside one hunk, so the comment can post inline. */
  private openComposerOn(t: GutterTarget) {
    const f = this.state?.files.find((x) => x.path === t.path);
    const snap = t.kind === "block" && f ? snapToHunks({ start: t.start, end: t.end }, f.hunks) : null;
    this.composer.open(t, snap?.snapped ? { start: snap.start, end: snap.end } : undefined);
  }

  /** The "?" button of the current header render (the header is rebuilt on every state change). */
  private helpBtn?: HTMLButtonElement;
  private static HELP_ID = "pr-review-help";

  /** A popover inside the drawer, under the header and right-aligned to the "?" button: it can never sit under or outside the drawer. */
  private toggleHelp() {
    if (this.helpEl) return this.closeHelp(true);
    if (this.collapsed) this.setCollapsed(false);
    const d = h("div", "help");
    d.id = Drawer.HELP_ID;
    d.setAttribute("role", "region");
    d.setAttribute("aria-label", "Keyboard shortcuts");
    d.tabIndex = -1;
    d.innerHTML =
      "<div><kbd>j</kbd> / <kbd>k</kbd> next / previous unviewed change</div><div><kbd>v</kbd> toggle viewed for the current change</div><div><kbd>Shift</kbd>+<kbd>V</kbd> toggle the whole file</div><div><kbd>c</kbd> comment on the current change</div><div><kbd>h</kbd> highlight the current change again</div><div><kbd>Shift</kbd>+click a block while commenting: extend the line range</div><div><kbd>?</kbd> this help · <kbd>Esc</kbd> closes the innermost panel, then collapses the drawer</div>";
    const incl = h("label", "opt");
    const cb = h("input");
    cb.type = "checkbox";
    cb.checked = this.includeViewed;
    cb.addEventListener("change", () => {
      this.includeViewed = cb.checked;
      session().setItem("pr-review:incl-viewed", cb.checked ? "1" : "0");
    });
    incl.append(cb, "Include viewed changes when stepping with j / k");
    d.append(incl);
    this.aside.append(d);
    this.helpEl = d;
    this.syncHelpButton();
    this.placeHelp();
    d.focus({ preventScroll: true });
    document.addEventListener("pointerdown", this.onHelpOutside, true);
  }

  private closeHelp(returnFocus: boolean) {
    const d = this.helpEl;
    if (!d) return;
    const hadFocus = d.contains(this.shadow.activeElement);
    d.remove();
    this.helpEl = undefined;
    document.removeEventListener("pointerdown", this.onHelpOutside, true);
    this.syncHelpButton();
    if (returnFocus || hadFocus) this.helpBtn?.focus();
  }

  /** A click anywhere outside the popover and its button closes it. */
  private onHelpOutside = (e: Event) => {
    const path = e.composedPath();
    if (this.helpEl && !path.includes(this.helpEl) && !(this.helpBtn && path.includes(this.helpBtn))) this.closeHelp(false);
  };

  private syncHelpButton() {
    const b = this.helpBtn;
    if (!b) return;
    b.setAttribute("aria-expanded", String(!!this.helpEl));
    b.setAttribute("aria-controls", Drawer.HELP_ID);
    b.setAttribute("aria-haspopup", "true");
  }

  /** Below the "?" button, right-aligned to it, inside the drawer; taller than the drawer allows: it scrolls. */
  private placeHelp() {
    const d = this.helpEl;
    const b = this.helpBtn;
    if (!d || !b) return;
    const a = this.aside.getBoundingClientRect();
    const r = b.getBoundingClientRect();
    const top = Math.max(0, Math.round(r.bottom - a.top) + 4);
    d.style.top = `${top}px`;
    // right-aligned to the button, but never so far right-inset that the popover pokes out of the drawer's left edge
    d.style.right = "8px";
    const room = a.width - d.offsetWidth - 8;
    d.style.right = `${Math.max(8, Math.min(Math.round(a.right - r.right), room))}px`;
    d.style.maxHeight = `${Math.max(120, Math.round(a.height - top - 8))}px`;
  }

  /** The rail's label and the expand button's name. Text only: the PR title is never parsed as HTML. */
  private updateRailTitle() {
    const s = this.state;
    const label = s ? `#${s.pr.number} · ${s.pr.title}` : "PR review";
    this.railTitle.textContent = label;
    this.railTitle.title = s ? label : "";
    const name = s ? `Expand review of PR #${s.pr.number}: ${s.pr.title}` : "Expand PR review";
    this.railBtn.setAttribute("aria-label", name);
    this.railBtn.title = name;
  }

  private updateCounter() {
    this.updateRailTitle();
    const s = this.state;
    if (!s) return;
    const p = computeProgress(s.files);
    this.counter.textContent = `${p.viewed}/${p.total} viewed`; // the full label (progressLabel) is the tooltip and the accessible name
    this.counter.title = progressLabel(s.files);
    this.counter.setAttribute("aria-hidden", "true"); // the bar below carries the one accessible label
    this.hfill.style.width = `${p.total ? Math.round((p.viewed / p.total) * 100) : 0}%`;
    this.hbar.setAttribute("role", "progressbar");
    this.hbar.setAttribute("aria-label", progressLabel(s.files));
    this.hbar.setAttribute("aria-valuetext", progressLabel(s.files));
    this.hbar.setAttribute("aria-valuemin", "0");
    this.hbar.setAttribute("aria-valuemax", String(p.total));
    this.hbar.setAttribute("aria-valuenow", String(p.viewed));
    this.railProg.hidden = !p.total;
    this.railFill.style.height = `${p.total ? Math.round((p.viewed / p.total) * 100) : 0}%`;
    this.railProg.setAttribute("aria-valuemax", String(p.total));
    this.railProg.setAttribute("aria-valuenow", String(p.viewed));
    this.railProg.setAttribute("aria-label", progressLabel(s.files));
    this.railProg.setAttribute("aria-valuetext", progressLabel(s.files));
    this.railProg.title = progressLabel(s.files);
    this.railCount.textContent = `${p.viewed}/${p.total}`;
    this.railDone.hidden = !(p.total > 0 && p.viewed >= p.total);
    this.railProg.classList.toggle("done", !this.railDone.hidden);
    this.prev.disabled = this.next.disabled = !allChanges(s.files).length;
  }

  private renderHeader(err?: string) {
    const s = this.state;
    this.updateRailTitle();
    // line 1: "PR #5 · title" (a link, underlined on hover only) and the controls
    const top = h("div", "bar head-line");
    const title = h("span", "title grow");
    if (s) {
      title.append(`PR #${s.pr.number} · `);
      const a = h("a", "pr-link", s.pr.title);
      a.href = s.pr.url;
      a.target = "_blank";
      a.rel = "noreferrer noopener";
      a.title = s.pr.title;
      title.append(a);
    } else title.textContent = "PR review";
    this.prev.title = "Previous unviewed change (k)";
    this.next.title = "Next unviewed change (j)";
    this.prev.setAttribute("aria-label", "Previous unviewed change");
    this.next.setAttribute("aria-label", "Next unviewed change");
    this.prev.setAttribute("aria-keyshortcuts", "k");
    this.next.setAttribute("aria-keyshortcuts", "j");
    const seg = h("div", "seg");
    seg.setAttribute("role", "group");
    seg.setAttribute("aria-label", "Move between changes");
    seg.append(this.prev, this.next);
    const help = h("button", "help-btn", "?");
    help.type = "button";
    help.title = "Keyboard shortcuts and options (?)";
    help.setAttribute("aria-label", "Keyboard shortcuts");
    help.setAttribute("aria-controls", Drawer.HELP_ID);
    help.addEventListener("click", () => this.toggleHelp());
    this.helpBtn = help;
    this.syncHelpButton();
    this.collapseBtn.title = "Collapse (Esc)";
    this.collapseBtn.setAttribute("aria-label", "Collapse PR review (Esc)");
    top.append(title, seg, help, this.dockBtn, this.collapseBtn);
    this.headerEl.replaceChildren(top);
    if (this.helpEl) this.placeHelp(); // the header was rebuilt: keep the popover under its (new) button
    if (err) {
      const b = h("div", "banner err", err);
      b.setAttribute("role", "alert");
      this.headerEl.append(b);
    }
    if (!s) return;
    // line 2: "@author · Dry run · 0/19 viewed"
    const meta = h("div", "meta who");
    meta.title = s.repo;
    const author = s.prAuthor?.login ?? s.pr.author;
    const by = h("span", "who-by");
    by.append(actorLabel({ login: author, avatarUrl: s.prAuthor?.avatarUrl }, 16));
    meta.append(by);
    // "as you" only says something when the reviewer is not the author, and only as a tooltip
    if (s.viewer.login !== author) {
      const me = h("span", "who-me");
      me.title = `You are reviewing as @${s.viewer.login}`;
      me.append(actorLabel({ login: s.viewer.login, avatarUrl: s.viewer.avatarUrl }, 16));
      me.querySelector(".actor-login")?.classList.add("sr-only");
      meta.append(me);
    }
    const line = h("div", "bar meta-line");
    line.append(meta);
    if (s.dryRun) line.append(Object.assign(h("span", "dry", "Dry run"), { title: "Nothing is posted to GitHub" }));
    if (isMock()) line.append(h("span", "dry mock", "Mock data"));
    this.syncEl.hidden = this.fresh;
    this.syncEl.setAttribute("role", "status");
    line.append(this.syncEl, this.counter);
    this.hbar.replaceChildren(this.hfill);
    this.headerEl.append(line, this.hbar);
    if (s.drift.indexStale) {
      const st = h("div", "banner err stale");
      st.setAttribute("role", "alert");
      st.append(
        "PR updated on GitHub, refresh to review the new changes. Viewed marks and new comments are off until you do.",
        Object.assign(h("code"), { textContent: `npm run review -- --refresh ${s.pr.number}` }),
      );
      this.headerEl.append(st);
    }
    if (!s.drift.ok) {
      const b = h("div", "banner err");
      b.setAttribute("role", "alert");
      b.append(
        `Local checkout is not at the PR head (local ${s.drift.localHead?.slice(0, 7) ?? "?"}, PR ${s.drift.prHead?.slice(0, 7) ?? "?"}${s.drift.error ? `: ${s.drift.error}` : ""}). Comments are blocked until they match.`,
        Object.assign(h("code"), { textContent: `git fetch origin pull/${s.pr.number}/head\ngit checkout ${s.drift.prHead ?? "FETCH_HEAD"}` }),
      );
      this.headerEl.append(b);
    }
    if (this.reloadFor !== undefined) {
      const b = h("div", "banner err stale");
      b.setAttribute("role", "alert");
      const msg = h("span", "grow", this.reloadFor === null ? "This review is no longer for an open PR. Reload." : `This review is now for PR #${this.reloadFor} — Reload.`);
      const btn = h("button", "reload", "Reload");
      btn.type = "button";
      btn.addEventListener("click", () => {
        clearPerPrState();
        location.reload();
      });
      b.append(msg, btn);
      this.headerEl.append(b);
    }
    const notice = switchNoticeText(this.checkout, this.drafts.list().length);
    if (notice) this.headerEl.append(renderSwitchNotice(notice, () => this.switchToCurrent()));
    if (this.tipOn && !local().getItem(HINT_KEY)) {
      // one muted line, retired by ×, or after 3 sessions
      const tip = h("div", "banner tip");
      tip.setAttribute("role", "status");
      const k = (t: string) => Object.assign(h("kbd"), { textContent: t });
      tip.append(h("span", "grow"), "");
      tip.firstElementChild!.append(k("j"), " ", k("k"), " move between changes · ", k("v"), " viewed · ", k("?"), " help");
      const x = iconButton("close", "Dismiss tip", () => {
        local().setItem(HINT_KEY, "1");
        this.tipOn = false;
        tip.remove();
      }, "x", 12);
      x.title = "Dismiss";
      tip.append(x);
      this.headerEl.append(tip);
    }
    this.updateCounter();
    this.updateSubmit();
  }

  private renderAll() {
    const s = this.state!;
    recordSourceOnly(document, s.files, sourceOnlyIdentity(s));
    this.renderHeader();
    this.panel.counts = this.drafts.counts();
    this.panel.render(s.files);
    this.updateCounter();
    this.list.render();
    this.bubbles.rebuild();
    this.spy.rebuild();
  }

  /** The PR head moved: diffs loaded for the old head are stale. Forget them (an open modal reloads once the new files are in). */
  private noteHead(state: ApiState): boolean {
    const head = this.identityKey(state);
    const moved = !!(this.lastIdentity && head !== this.lastIdentity);
    if (moved) {
      if (this.composer.isOpen) this.composer.headMoved(); // keep the reviewer's text; Save waits for the new index
      this.diffLoader.invalidate();
      this.prefetched.clear();
      clearSourceOnly(); // what the old head's pages showed says nothing about the new one
    }
    this.lastIdentity = head;
    return moved;
  }

  /** Consume a pending cross-page change navigation: wait for the view transition, then fine-tune and highlight. */
  private async runGoto() {
    try {
      await this.runGotoCore();
    } finally {
      this.setBusy("nav", false);
      this.panel.setPendingChange(null);
    }
  }
  private async runGotoCore() {
    const s = this.state;
    const g = takeGoto();
    if (!s || !g) return;
    // A change (hunk of a changed page) or a plain line of any page (e.g. the <img> a "used on" link points at).
    const hk = g.hunkIndex >= 0 ? s.files.find((x) => x.path === g.path)?.hunks.find((x) => x.index === g.hunkIndex) : undefined;
    const target = hk ?? (g.lo ? { newStart: g.lo, newEnd: g.hi ?? g.lo, removed: [] } : undefined);
    if (!target) return;
    const path = g.path;
    if (hk) this.panel.setPendingChange(path, hk.index);
    // A change the page cannot show is a diff: ask for it now, and open the modal at once. It lives in the drawer's own (still) layer, so
    // the page transition does not matter to it. Nothing here waits for the fresh /state: the cached one is enough to act on.
    if (hk && s.files.find((x) => x.path === path) && (hk.region === "frontmatter" || !renderedOnPage(document, path, hk))) {
      this.prefetchDiff(path);
      return this.openDiff(path, hk.index);
    }
    // Wait for the reveal (or its absence): until then the head script owns the scroll position.
    // (the slide is cosmetic: do not sit through all of it, the highlight can appear once it has all but settled)
    await Promise.race([(window as any).__PR_VT__ ?? Promise.resolve(), new Promise((r) => setTimeout(r, VT_SETTLE_MS))]);
    if (!this.alive) return;
    const t = findGotoTarget(document, g, target);
    if (hk && s.files.find((x) => x.path === path) && (hk.region === "frontmatter" || !renderedOnPage(document, path, hk))) return this.openDiff(path, hk.index);
    if (!t) return hk ? this.openDiff(path, hk.index) : this.showTarget(null);
    const el = t.lines[0] ?? t.el;
    const before = scrollY;
    const early = !!(window as any).__PR_EARLY__;
    const r = el.getBoundingClientRect();
    // the same geometry the scroll-spy reads: the block's top just above the reading anchor
    const delta = r.top - (anchorY() - anchorOffset(r.height));
    if (!early) {
      // nothing positioned the page (no view-transition support, or the target was not parsed at reveal): this is the one scroll
      alignToAnchor(el, "instant");
    } else if (Math.abs(delta) > 24 && Math.abs(delta) <= 400) {
      // the head script placed it with the default code-line rule; the loaded adapter's exact rule corrects it here, by a bounded amount
      scrollBy({ top: delta, behavior: "instant" as ScrollBehavior });
    }
    (window as any).__PR_METRICS__ = { adjustPx: Math.abs(scrollY - before), early, driftPx: Math.round(delta) };
    this.anchor?.stop();
    this.anchor = new Anchor(el);
    this.anchor.start();
    requestAnimationFrame(() => {
      if (!this.alive) return;
      this.showTarget(t, "none");
      (window as any).__PR_METRICS__.highlightAt = performance.now();
    });
  }
  private anchor?: Anchor;

  async load() {
    // 1. instant: render from the cached state of the previous page (sync, before any await). Read-only until revalidated.
    let shown = false;
    const entry = isMock() ? null : loadCacheEntry();
    if (entry) {
      this.state = entry.state;
      setContentPrefix(entry.state.contentPrefix);
      this.lastIdentity = this.identityKey(entry.state);
      this.drafts.replaceAll(entry.state.drafts);
      this.renderAll();
      this.panel.refreshEnabled();
      this.gutter.start();
      const sc = Number(session().getItem(SCROLL_KEY));
      if (sc) this.bodyEl.scrollTop = sc;
      shown = true;
      void this.runGoto();
    }
    try {
      // status and state are asked for together (the state is only used once the status says the API is on)
      const stateP = api.state();
      stateP.catch(() => {});
      const st = await api.status();
      if (!this.alive) return;
      if (!st.enabled) {
        this.setBusy("state", false);
        clearCache();
        this.state = undefined;
        this.fresh = false;
        this.renderHeader();
        this.headerEl.append(
          Object.assign(h("div", "banner err", `Review API disabled (${st.reason}). The dev server must bind to loopback only: restart without --host.`), {
            role: "alert",
          }),
        );
        this.panel.root.replaceChildren();
        return;
      }
      // 2. revalidate in the background
      const fresh = await stateP;
      if (!this.alive) return;
      const was = entry?.identity;
      const now = identityOf(fresh);
      let state = fresh;
      let changed = true;
      if (was && (was.repo !== now.repo || was.pr !== now.pr)) {
        // the server answers for another PR (port reuse): nothing cached applies
        clearPerPrState();
        this.bar.hide();
      } else {
        if (was && was.head !== now.head) {
          clearStaleChangeState();
          this.bar.hide();
        } else ({ state, changed } = reconcile(this.state, fresh));
      }
      this.showNoPr(null); // a PR was found after the "no PR" empty state
      const moved = this.noteHead(state);
      this.state = state;
      setContentPrefix(state.contentPrefix);
      this.fresh = true;
      saveCache(this.viewed.confirmedView(state));
      // intents a previous page left unconfirmed (it was closed or navigated away before the server answered): replay, then revalidate
      void this.viewed.resume(state).then((r) => { if (r !== "none" && this.alive) void this.reloadState(); });
      if (changed) {
        this.drafts.replaceAll(state.drafts);
        this.renderAll();
      } else this.renderHeader();
      // the PR head moved while a diff was open on the cached (old) state: show that change at the new head, or say it is gone; never the old diff
      if (moved) this.diffModal.refresh();
      this.panel.refreshEnabled();
      this.updateSubmit();
      void this.composer.headArrived();
      this.bubbles.start();
      this.startCheckoutWatch();
      void this.threads.load();
      this.setBusy("state", false);
      if (!shown) {
        this.gutter.start();
        void this.runGoto();
      }
    } catch (e) {
      if (!this.alive) return;
      this.setBusy("state", false);
      const none = noPrDetails(e);
      if (none) {
        clearCache();
        this.state = undefined;
        this.fresh = false;
        this.renderHeader();
        this.showNoPr(none);
        return;
      }
      const er = e as ApiError;
      this.renderHeader(`Review API error${er.status ? ` (${er.status})` : ""}: ${er.error ?? String(e)}`);
    }
  }

  private noPrEl?: HTMLElement;
  /**
   * Show the "no PR" empty state next to the panel, or (null) remove it. The panel's own children (its header and list container)
   * are never touched: they are built once and every later render fills them.
   */
  private showNoPr(d: NoPrDetails | null) {
    this.noPrEl?.remove();
    this.noPrEl = undefined;
    this.panel.root.hidden = d !== null;
    if (!d) return;
    this.noPrEl = renderNoPr(d, () => this.retryDetect());
    this.bodyEl.prepend(this.noPrEl);
  }

  /** Empty state's Retry: detect again (on demand only), then load as usual. A new "no PR" answer re-renders the empty state. */
  private async retryDetect() {
    try {
      await api.redetect();
    } catch (e) {
      if (!this.alive) return;
      const none = noPrDetails(e);
      if (none) this.showNoPr(none);
      else this.flash(`Could not look for a PR: ${(e as ApiError).error ?? String(e)}`, "err");
      return;
    }
    await this.load();
  }

  /** Last known answer of GET /checkout (only meaningful when the branch changed). */
  private checkout: CheckoutStatus | null = null;
  private checkoutTimer?: ReturnType<typeof setInterval>;
  private pollCheckout = async () => {
    if (!this.alive || !this.state || !this.fresh || isMock() || document.hidden) return;
    try {
      const c = await api.checkout();
      if (!this.alive) return;
      const before = switchNoticeText(this.checkout, this.drafts.list().length);
      this.checkout = c;
      if (switchNoticeText(c, this.drafts.list().length) !== before) this.renderHeader();
    } catch {
      /* the server may be restarting; the next tick tries again */
    }
  };
  /** Local-only check every 15 s (the server asks GitHub only after the branch changed, once per change), and when the tab is shown again. */
  private startCheckoutWatch() {
    if (this.checkoutTimer || isMock()) return;
    this.checkoutTimer = setInterval(() => void this.pollCheckout(), 15_000);
    document.addEventListener("visibilitychange", this.pollCheckout);
  }
  /** Notice's Reload: the server re-detects for the new checkout, then the page reloads. Drafts of this PR stay on disk for it. */
  private async switchToCurrent() {
    try {
      await api.redetect();
    } catch (e) {
      if (!noPrDetails(e)) {
        this.flash(`Could not switch: ${(e as ApiError).error ?? String(e)}`, "err");
        return;
      }
    }
    clearPerPrState();
    location.reload();
  }

  /** Re-highlight current page in the panel after soft navigation. */
  refresh() {
    if (this.alive) this.applyDock(); // a view-transition swap may have replaced the site's header bar: find it again
    if (this.alive && this.state) {
      this.panel.render(this.state.files);
      this.updateCounter();
    }
  }
}
