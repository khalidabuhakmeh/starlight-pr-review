/**
 * Inline previews for non-page files (T1.20): a thumbnail row for images and other binaries, a before/after image viewer
 * (2-up, swipe, onion skin), and a minimal unified-diff renderer for non-page text files.
 *
 * Self-contained: it imports only shared/ contracts, brings its own CSS (a <style> inside every root it returns, so it also
 * works inside the drawer's shadow root) and touches no other client module.
 *
 * Security:
 *  - Images are only ever rendered through <img src="blob:...">. SVG markup is never parsed into this document.
 *  - The bytes come from GET /blob, fetched with the secret HEADER and wrapped in a Blob of an allowlisted image type;
 *    the only URLs ever put on an <img> are the object URLs this module creates (and are revoked when done).
 *  - All text (paths, titles, patch lines) is set with textContent; there is no innerHTML anywhere.
 *  - "Used on" links only accept same-origin route paths ("/…", not "//…").
 */
import { IMAGE_MIME, extOf, isImagePath } from "../shared/blob.js";
import type { ApiFile } from "../shared/api.js";

export type BlobSide = "head" | "base";
export interface BlobApi {
  /** Fetch one side of `file.path` (the server resolves the revision). Rejects with { status, error } on failure; 404 = that side does not exist. */
  blob(path: string, side: BlobSide, signal?: AbortSignal): Promise<Blob>;
}
export interface BlobPreviewDeps {
  api: BlobApi;
  /** "Comment on this file": start the FILE comment flow for `path`. */
  onComment(path: string): void;
  /** A "used on" link was activated: navigate to `url`, then scroll to the <img data-pr-src="path" data-pr-lines="line-…">. */
  onNavigate(url: string, path: string, line: number): void;
  /** Open the viewer (Track D hosts it in the drawer's dialog layer). Default: a fixed overlay appended to the row's root. */
  onOpen?(file: ApiFile): void;
}
export interface ImageDiffHandle {
  readonly el: HTMLElement;
  setMode(mode: "2up" | "swipe" | "onion"): void;
  close(): void;
}
export interface ImageDiffOptions {
  onClose?(): void;
  /** Initial mode (default "2up"). */
  mode?: "2up" | "swipe" | "onion";
}

/** Build the API from the client's bootstrap() (client/api.ts): `defaultBlobApi(bootstrap)`. */
export function defaultBlobApi(boot: () => Promise<{ secret: string; prefix: string; binding?: string; onReloadRequired?: (status: number, details: unknown) => void }>): BlobApi {
  return {
    async blob(path, side, signal) {
      const { secret, prefix, binding, onReloadRequired } = await boot();
      let res: Response;
      try {
        res = await fetch(`${prefix}/blob?${new URLSearchParams({ path, side })}`, { headers: { "x-pr-review-secret": secret, ...(binding ? { "x-pr-review-binding": binding } : {}) }, cache: "no-store", signal });
      } catch (e) {
        throw { status: 0, error: (e as Error).message };
      }
      if (!res.ok) {
        let error = res.statusText;
        let details: unknown;
        try {
          const j = await res.json();
          error = j.error ?? error;
          details = j.details;
        } catch {
          /* keep statusText */
        }
        onReloadRequired?.(res.status, details);
        throw { status: res.status, error, details };
      }
      const type = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
      if (!ALLOWED_TYPES.has(type)) throw { status: 415, error: `unexpected content type ${type || "(none)"}` };
      return new Blob([await res.arrayBuffer()], { type });
    },
  };
}
const ALLOWED_TYPES: ReadonlySet<string> = new Set(Object.values(IMAGE_MIME));

// ---------------------------------------------------------------- helpers

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};
const btn = (label: string, cls: string, onClick: () => void): HTMLButtonElement => {
  const b = el("button", cls, label);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
};
const styleEl = (): HTMLStyleElement => {
  const s = el("style");
  s.textContent = BLOB_PREVIEW_CSS;
  return s;
};
const basename = (p: string) => p.slice(p.lastIndexOf("/") + 1);

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
/** "+1.2 KB (+8%)" / "−3 KB (−40%)" / "no size change". Needs both sides. */
export function sizeDelta(base?: number, head?: number): string | undefined {
  if (base === undefined || head === undefined) return undefined;
  const d = head - base;
  if (d === 0) return "no size change";
  const sign = d > 0 ? "+" : "−";
  const r = base > 0 ? Math.round((Math.abs(d) / base) * 100) : 0;
  const pct = base > 0 ? (r < 1 ? " (<1%)" : ` (${sign}${r}%)`) : "";
  return `${sign}${formatBytes(Math.abs(d))}${pct}`;
}
const STATUS_LABEL: Record<string, string> = { added: "Added", removed: "Deleted", modified: "Modified", renamed: "Renamed", copied: "Copied", changed: "Changed", unchanged: "Unchanged" };
const hasSide = (f: ApiFile, side: BlobSide) => (side === "head" ? f.status !== "removed" : f.status !== "added");

/** Only same-origin route paths are ever linked. */
const safeRoute = (u: string) => typeof u === "string" && u.startsWith("/") && !u.startsWith("//") && !u.includes("\\");

type Loaded = { url: string; blob: Blob };
/** Fetch → Blob → object URL. Caller revokes. */
async function loadObjectUrl(api: BlobApi, path: string, side: BlobSide): Promise<Loaded> {
  const blob = await api.blob(path, side);
  if (!ALLOWED_TYPES.has(blob.type)) throw { status: 415, error: "not an allowlisted image type" };
  return { url: URL.createObjectURL(blob), blob };
}
const errText = (e: unknown): string => {
  const x = e as { status?: number; error?: string };
  if (x?.status === 404) return "This version does not exist.";
  if (x?.status === 413) return "Too large to preview (over 10 MB).";
  return x?.error ? `Couldn't load: ${x.error}` : "Couldn't load this image.";
};

// ---------------------------------------------------------------- thumbnail row

/**
 * The row widget for a non-page binary file: a thumbnail (images; click opens the viewer), status, sizes, "used on" links,
 * and the "Comment on this file" action. Other binaries show their type, size and a GitHub link.
 */
/** Cleanup for widgets made by renderBinaryPreview (observer, pending fetch, outstanding object URL). */
const DISPOSERS = new WeakMap<HTMLElement, () => void>();
/** Tear a thumbnail widget down: disconnect its observer, abort the fetch, revoke any outstanding URL. Idempotent. */
export function disposeBinaryPreview(widget: HTMLElement) {
  DISPOSERS.get(widget)?.();
  DISPOSERS.delete(widget);
}

export function renderBinaryPreview(file: ApiFile, deps: BlobPreviewDeps): HTMLElement {
  const bin = file.binary;
  const root = el("div", "pbp");
  root.dataset.prBinary = bin?.kind ?? "other";
  root.append(styleEl());
  const isImage = bin?.kind === "image" && isImagePath(file.path);
  const name = basename(file.path);

  const open = () => (deps.onOpen ? deps.onOpen(file) : openImageDiffOverlay(file, deps, root));

  if (isImage) {
    const thumb = el("button", "pbp-thumb");
    thumb.type = "button";
    thumb.setAttribute("aria-label", `Compare ${name}: open the before and after viewer`);
    thumb.title = "Open before/after viewer";
    const img = el("img", "pbp-img");
    img.alt = "";
    img.decoding = "async";
    thumb.append(img);
    thumb.addEventListener("click", open);
    root.append(thumb);
    // Show the head version, else the deleted base version. Lazy: only when the row scrolls into view.
    const side: BlobSide = hasSide(file, "head") ? "head" : "base";
    let started = false;
    let disposed = false;
    let outstanding: string | undefined;
    const ac = new AbortController();
    let io: IntersectionObserver | undefined;
    const revoke = () => {
      if (outstanding) URL.revokeObjectURL(outstanding);
      outstanding = undefined;
    };
    const start = () => {
      if (started || disposed) return;
      started = true;
      deps.api.blob(file.path, side, ac.signal).then(
        (blob) => {
          // a late answer after dispose must never create an object URL
          if (disposed) return;
          if (!ALLOWED_TYPES.has(blob.type)) return void thumb.classList.add("pbp-failed");
          const url = (outstanding = URL.createObjectURL(blob));
          // the decoded image stays in the <img>; the object URL is no longer needed after it loads
          img.addEventListener("load", revoke, { once: true });
          img.addEventListener("error", revoke, { once: true });
          img.src = url;
        },
        () => {
          if (!disposed) thumb.classList.add("pbp-failed");
        },
      );
    };
    DISPOSERS.set(root, () => {
      disposed = true;
      ac.abort();
      io?.disconnect();
      io = undefined;
      img.removeEventListener("load", revoke);
      img.removeEventListener("error", revoke);
      revoke();
    });
    if (typeof IntersectionObserver === "function") {
      io = new IntersectionObserver((entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          io?.disconnect();
          io = undefined;
          start();
        }
      });
      io.observe(thumb);
    } else start();
  } else {
    const tile = el("div", "pbp-tile", (extOf(file.path) || "file").slice(0, 5).toUpperCase());
    tile.setAttribute("aria-hidden", "true");
    root.append(tile);
  }

  const meta = el("div", "pbp-meta");
  const line = el("div", "pbp-line");
  // the row above already says Added / Modified / Deleted; the card carries only what the row does not: sizes
  const sizes = sizeText(file);
  if (sizes) line.append(el("span", "pbp-sizes", sizes));
  const delta = sizeDelta(bin?.baseBytes, bin?.headBytes);
  if (delta && delta !== "no size change" && file.status !== "added" && file.status !== "removed") line.append(el("span", "pbp-delta", delta));

  if (bin?.usedOn?.length) {
    const used = el("div", "pbp-used");
    used.append(el("span", "pbp-used-label", "Used on"));
    const list = el("ul", "pbp-used-list");
    const MAX = 3;
    const items = bin.usedOn.map((u) => {
      const li = el("li");
      if (safeRoute(u.url)) {
        const a = el("a", "pbp-link", u.title || u.path.split("/").pop() || u.path);
        a.href = u.url;
        a.title = `${u.path}:${u.line}`;
        a.addEventListener("click", (ev) => {
          if (ev.defaultPrevented || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.button !== 0) return;
          ev.preventDefault();
          deps.onNavigate(u.url, u.path, u.line);
        });
        li.append(a);
      } else li.textContent = u.title || u.path;
      return li;
    });
    items.forEach((li, i) => {
      if (i >= MAX) li.hidden = true;
      list.append(li);
    });
    used.append(list);
    if (items.length > MAX) {
      const more = btn(`${items.length - MAX} more`, "pbp-more", () => {
        items.forEach((li) => (li.hidden = false));
        more.remove();
      });
      used.append(more);
    }
    line.append(used); // sizes and "Used on" share one line
  }
  if (line.childElementCount) meta.append(line);

  const actions = el("div", "pbp-actions");
  if (isImage) actions.append(btn("Compare", "pbp-btn", open));
  const comment = btn("Comment", "pbp-btn", () => deps.onComment(file.path));
  comment.title = "Comment on this file";
  comment.setAttribute("aria-label", `Comment on ${name}`);
  actions.append(comment);
  if (!isImage || file.diffUrl) {
    const gh = el("a", "pbp-btn pbp-gh", "GitHub");
    gh.title = "View on GitHub";
    if (/^https:\/\/github\.com\//.test(file.diffUrl)) {
      gh.href = file.diffUrl;
      gh.target = "_blank";
      gh.rel = "noopener noreferrer";
      actions.append(gh);
    }
  }
  meta.append(actions);
  root.append(meta);
  return root;
}

function sizeText(f: ApiFile): string {
  const { headBytes: h, baseBytes: b } = f.binary ?? {};
  if (h !== undefined && b !== undefined) return `${formatBytes(b)} → ${formatBytes(h)}`;
  if (h !== undefined) return formatBytes(h);
  if (b !== undefined) return formatBytes(b);
  return "";
}

// ---------------------------------------------------------------- viewer

type Mode = "2up" | "swipe" | "onion";
const MODES: { id: Mode; label: string }[] = [
  { id: "2up", label: "2-up" },
  { id: "swipe", label: "Swipe" },
  { id: "onion", label: "Onion skin" },
];
const BACKGROUNDS = [
  { id: "checker", label: "Checkerboard" },
  { id: "light", label: "Light" },
  { id: "dark", label: "Dark" },
] as const;
const FOCUSABLE = 'button:not([disabled]), a[href], input:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Before/after viewer rendered INTO `container` (it fills it; the host provides the dialog frame/backdrop and sizing).
 * Added/deleted images show one side, labelled. Keys: 1/2/3 = modes, Esc = close, Tab is trapped inside.
 * Closing revokes every object URL, removes the viewer and restores focus.
 */
export function openImageDiff(file: ApiFile, deps: BlobPreviewDeps, container: HTMLElement, opts: ImageDiffOptions = {}): ImageDiffHandle {
  const sides: BlobSide[] = (["base", "head"] as const).filter((s) => hasSide(file, s));
  const both = sides.length === 2;
  const labels: Record<BlobSide, string> = { base: both ? "Before" : "Deleted", head: both ? "After" : file.status === "added" ? "Added" : "Image" };
  const name = basename(file.path);
  const opener = (container.getRootNode() as Document | ShadowRoot).activeElement as HTMLElement | null;

  const root = el("div", "pbv");
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-modal", "true");
  root.setAttribute("aria-label", `Image changes: ${name}`);
  root.append(styleEl());

  let mode: Mode = both ? (opts.mode ?? "2up") : "2up";
  let bg: (typeof BACKGROUNDS)[number]["id"] = "checker";
  let split = 50;
  let opacity = 50;
  let closed = false;
  const urls: Partial<Record<BlobSide, string>> = {};
  const dims: Partial<Record<BlobSide, [number, number]>> = {};
  const failed: Partial<Record<BlobSide, string>> = {};
  const pending = new Set<BlobSide>(sides);

  // header
  const head = el("div", "pbv-head");
  const title = el("div", "pbv-title");
  title.append(el("span", "pbv-name", name), el("span", `pbp-badge pbp-${file.status}`, STATUS_LABEL[file.status] ?? file.status));
  const closeBtn = btn("Close", "pbv-btn", () => close());
  closeBtn.setAttribute("aria-keyshortcuts", "Escape");
  head.append(title, closeBtn);

  // toolbar
  const bar = el("div", "pbv-bar");
  const modeGroup = el("div", "pbv-seg");
  modeGroup.setAttribute("role", "radiogroup");
  modeGroup.setAttribute("aria-label", "Comparison mode");
  const modeBtns = new Map<Mode, HTMLButtonElement>();
  MODES.forEach((m, i) => {
    const b = el("button", "pbv-seg-btn", m.label);
    b.type = "button";
    b.setAttribute("role", "radio");
    b.dataset.mode = m.id;
    b.setAttribute("aria-keyshortcuts", String(i + 1));
    b.title = `${m.label} (${i + 1})`;
    b.addEventListener("click", () => setMode(m.id));
    modeBtns.set(m.id, b);
    modeGroup.append(b);
  });
  if (both) bar.append(modeGroup);
  const bgGroup = el("div", "pbv-seg");
  bgGroup.setAttribute("role", "radiogroup");
  bgGroup.setAttribute("aria-label", "Background");
  const bgBtns = new Map<string, HTMLButtonElement>();
  for (const b of BACKGROUNDS) {
    const x = el("button", "pbv-seg-btn", b.label);
    x.type = "button";
    x.setAttribute("role", "radio");
    x.dataset.bg = b.id;
    x.addEventListener("click", () => setBg(b.id));
    bgBtns.set(b.id, x);
    bgGroup.append(x);
  }
  bar.append(bgGroup);

  const stage = el("div", "pbv-stage");
  const info = el("div", "pbv-info");
  info.setAttribute("aria-live", "polite");
  const foot = el("div", "pbv-foot");

  // footer: used on + comment
  const used = bin(file);
  if (used.length) {
    const wrap = el("div", "pbp-used");
    wrap.append(el("span", "pbp-used-label", "Used on"));
    const list = el("ul", "pbp-used-list");
    for (const u of used) {
      const li = el("li");
      if (safeRoute(u.url)) {
        const a = el("a", "pbp-link", u.title || u.path.split("/").pop() || u.path);
        a.href = u.url;
        a.title = `${u.path}:${u.line}`;
        a.addEventListener("click", (ev) => {
          if (ev.defaultPrevented || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.button !== 0) return;
          ev.preventDefault();
          close();
          deps.onNavigate(u.url, u.path, u.line);
        });
        li.append(a);
      } else li.textContent = u.title || u.path;
      list.append(li);
    }
    wrap.append(list);
    foot.append(wrap);
  }
  foot.append(
    btn("Comment on this file", "pbv-btn", () => {
      close();
      deps.onComment(file.path);
    }),
  );

  root.append(head, bar, stage, info, foot);
  container.append(root);

  // ---- loading
  for (const s of sides) {
    loadObjectUrl(deps.api, file.path, s).then(
      ({ url }) => {
        if (closed) return void URL.revokeObjectURL(url);
        urls[s] = url;
        pending.delete(s);
        renderStage();
      },
      (e) => {
        failed[s] = errText(e);
        pending.delete(s);
        if (!closed) renderStage();
      },
    );
  }

  function figure(side: BlobSide, cls = ""): HTMLElement {
    const fig = el("figure", `pbv-fig ${cls}`);
    const box = el("div", "pbv-box");
    box.append(imageFor(side));
    const cap = el("figcaption", "pbv-cap");
    cap.append(el("strong", undefined, labels[side]));
    const d = dims[side];
    const bytes = side === "head" ? file.binary?.headBytes : file.binary?.baseBytes;
    const parts = [d ? (d[0] && d[1] ? `${d[0]} × ${d[1]} px` : "size unknown") : "", bytes !== undefined ? formatBytes(bytes) : ""].filter(Boolean);
    if (parts.length) cap.append(el("span", undefined, parts.join(" · ")));
    fig.append(box, cap);
    return fig;
  }
  function imageFor(side: BlobSide): HTMLElement {
    if (failed[side]) return el("div", "pbv-msg", failed[side]);
    if (!urls[side]) return el("div", "pbv-msg", pending.has(side) ? "Loading…" : "Unavailable");
    const img = el("img", "pbv-img");
    img.alt = `${labels[side]}: ${name}`;
    img.dataset.side = side;
    img.addEventListener("load", () => {
      if (!dims[side] || dims[side]![0] !== img.naturalWidth || dims[side]![1] !== img.naturalHeight) {
        dims[side] = [img.naturalWidth, img.naturalHeight];
        renderInfo();
        for (const c of stage.querySelectorAll(".pbv-fig figcaption")) c.parentElement?.dataset.side === side && updateCap(c as HTMLElement, side);
      }
    });
    img.src = urls[side]!;
    return img;
  }
  function updateCap(cap: HTMLElement, side: BlobSide) {
    const d = dims[side];
    const bytes = side === "head" ? file.binary?.headBytes : file.binary?.baseBytes;
    const parts = [d ? (d[0] && d[1] ? `${d[0]} × ${d[1]} px` : "size unknown") : "", bytes !== undefined ? formatBytes(bytes) : ""].filter(Boolean);
    cap.replaceChildren(el("strong", undefined, labels[side]));
    if (parts.length) cap.append(el("span", undefined, parts.join(" · ")));
  }

  function renderStage() {
    stage.className = `pbv-stage pbv-bg-${bg} pbv-mode-${both ? mode : "single"}`;
    stage.replaceChildren();
    if (!both) {
      const f = figure(sides[0]!);
      f.dataset.side = sides[0]!;
      stage.append(f);
    } else if (mode === "2up") {
      for (const s of sides) {
        const f = figure(s);
        f.dataset.side = s;
        stage.append(f);
      }
    } else {
      const layers = el("div", "pbv-layers");
      const baseLayer = el("div", "pbv-layer");
      baseLayer.append(imageFor("base"));
      const headLayer = el("div", "pbv-layer pbv-layer-head");
      headLayer.append(imageFor("head"));
      layers.append(baseLayer, headLayer);
      if (mode === "swipe") {
        headLayer.style.clipPath = `inset(0 0 0 ${split}%)`;
        const handle = el("div", "pbv-handle");
        handle.setAttribute("role", "slider");
        handle.tabIndex = 0;
        handle.setAttribute("aria-label", "Swipe divider: left shows Before, right shows After");
        handle.setAttribute("aria-valuemin", "0");
        handle.setAttribute("aria-valuemax", "100");
        handle.setAttribute("aria-valuenow", String(Math.round(split)));
        handle.style.left = `${split}%`;
        const set = (v: number) => {
          split = Math.max(0, Math.min(100, v));
          headLayer.style.clipPath = `inset(0 0 0 ${split}%)`;
          handle.style.left = `${split}%`;
          handle.setAttribute("aria-valuenow", String(Math.round(split)));
        };
        const fromEvent = (ev: PointerEvent) => {
          const r = layers.getBoundingClientRect();
          if (r.width > 0) set(((ev.clientX - r.left) / r.width) * 100);
        };
        handle.addEventListener("pointerdown", (ev) => {
          ev.preventDefault();
          handle.setPointerCapture?.(ev.pointerId);
          const move = (e: PointerEvent) => fromEvent(e);
          const up = () => {
            handle.removeEventListener("pointermove", move);
            handle.removeEventListener("pointerup", up);
            handle.removeEventListener("pointercancel", up);
          };
          handle.addEventListener("pointermove", move);
          handle.addEventListener("pointerup", up);
          handle.addEventListener("pointercancel", up);
        });
        handle.addEventListener("keydown", (ev) => {
          const step = ev.shiftKey ? 10 : 2;
          if (ev.key === "ArrowLeft") (ev.preventDefault(), set(split - step));
          else if (ev.key === "ArrowRight") (ev.preventDefault(), set(split + step));
          else if (ev.key === "Home") (ev.preventDefault(), set(0));
          else if (ev.key === "End") (ev.preventDefault(), set(100));
        });
        layers.append(handle);
        stage.append(layers);
      } else {
        headLayer.style.opacity = String(opacity / 100);
        const slider = el("input", "pbv-range");
        slider.type = "range";
        slider.min = "0";
        slider.max = "100";
        slider.value = String(opacity);
        slider.setAttribute("aria-label", "Onion skin: Before (0) to After (100)");
        slider.addEventListener("input", () => {
          opacity = Number(slider.value);
          headLayer.style.opacity = String(opacity / 100);
        });
        const row = el("div", "pbv-onion");
        row.append(el("span", undefined, "Before"), slider, el("span", undefined, "After"));
        stage.append(layers, row);
      }
    }
    renderInfo();
    syncControls();
  }
  function renderInfo() {
    const parts: string[] = [];
    const b = dims.base;
    const h = dims.head;
    if (both && b && h) parts.push(b[0] === h[0] && b[1] === h[1] ? `${h[0]} × ${h[1]} px` : `${b[0]} × ${b[1]} → ${h[0]} × ${h[1]} px`);
    else if (!both && (b || h)) parts.push(`${(b ?? h)![0]} × ${(b ?? h)![1]} px`);
    const delta = sizeDelta(file.binary?.baseBytes, file.binary?.headBytes);
    if (both && delta) parts.push(`${formatBytes(file.binary!.baseBytes!)} → ${formatBytes(file.binary!.headBytes!)}, ${delta}`);
    else if (!both) {
      const n = file.binary?.headBytes ?? file.binary?.baseBytes;
      if (n !== undefined) parts.push(formatBytes(n));
    }
    info.textContent = parts.join("  ·  ");
  }
  function syncControls() {
    for (const [id, b] of modeBtns) {
      b.setAttribute("aria-checked", String(id === mode));
      b.tabIndex = id === mode ? 0 : -1;
    }
    for (const [id, b] of bgBtns) {
      b.setAttribute("aria-checked", String(id === bg));
      b.tabIndex = id === bg ? 0 : -1;
    }
  }
  function setMode(m: Mode) {
    if (!both || m === mode) return;
    mode = m;
    renderStage();
  }
  function setBg(b: typeof bg) {
    bg = b;
    stage.className = stage.className.replace(/pbv-bg-\w+/, `pbv-bg-${bg}`);
    syncControls();
  }

  // radiogroup arrows
  for (const [group, btns] of [[modeGroup, modeBtns], [bgGroup, bgBtns]] as const) {
    group.addEventListener("keydown", (ev) => {
      if (ev.key !== "ArrowRight" && ev.key !== "ArrowLeft") return;
      const list = [...btns.values()];
      const i = list.indexOf(ev.target as HTMLButtonElement);
      if (i < 0) return;
      ev.preventDefault();
      const next = list[(i + (ev.key === "ArrowRight" ? 1 : list.length - 1)) % list.length]!;
      next.click();
      next.focus();
    });
  }

  root.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      close();
      return;
    }
    if (ev.key === "Tab") {
      const items = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((x) => !x.hidden && x.tabIndex >= 0);
      if (!items.length) return ev.preventDefault();
      const active = (root.getRootNode() as Document | ShadowRoot).activeElement;
      const first = items[0]!;
      const last = items[items.length - 1]!;
      if (ev.shiftKey && (active === first || !root.contains(active))) (ev.preventDefault(), last.focus());
      else if (!ev.shiftKey && (active === last || !root.contains(active))) (ev.preventDefault(), first.focus());
      return;
    }
    const t = ev.target as HTMLElement;
    if (ev.altKey || ev.ctrlKey || ev.metaKey || t instanceof HTMLInputElement && t.type !== "range") return;
    const idx = ["1", "2", "3"].indexOf(ev.key);
    if (idx >= 0 && both) {
      ev.preventDefault();
      setMode(MODES[idx]!.id);
    }
  });
  // keep focus in the dialog if something outside grabs it
  root.addEventListener("focusout", (ev) => {
    const to = ev.relatedTarget as Node | null;
    if (!closed && to && !root.contains(to)) queueMicrotask(() => !closed && (modeBtns.get(mode) ?? closeBtn).focus());
  });

  function close() {
    if (closed) return;
    closed = true;
    for (const s of ["base", "head"] as const) if (urls[s]) URL.revokeObjectURL(urls[s]!);
    urls.base = urls.head = undefined;
    root.remove();
    if (opener && opener.isConnected) opener.focus?.();
    opts.onClose?.();
  }

  renderStage();
  (both ? modeBtns.get(mode)! : closeBtn).focus();
  return { el: root, setMode, close };
}
const bin = (f: ApiFile) => f.binary?.usedOn ?? [];

/** Default host: a fixed, backdropped overlay appended next to `anchor` (its shadow root or the document body). */
export function openImageDiffOverlay(file: ApiFile, deps: BlobPreviewDeps, anchor: HTMLElement): ImageDiffHandle {
  const rootNode = anchor.getRootNode();
  const host: ParentNode = rootNode instanceof ShadowRoot ? rootNode : document.body;
  const wrap = el("div", "pbv-overlay");
  wrap.append(styleEl());
  const panel = el("div", "pbv-panel");
  wrap.append(panel);
  host.append(wrap);
  wrap.addEventListener("pointerdown", (ev) => {
    if (ev.target === wrap) h.close();
  });
  const h = openImageDiff(file, deps, panel, { onClose: () => wrap.remove() });
  return h;
}

// ---------------------------------------------------------------- text diff

/**
 * Minimal unified-diff renderer for a GitHub patch (hunks without the file header). Every piece of text goes through
 * textContent. Rows: old line number, new line number, marker, text.
 */
export function renderTextDiff(patch: string): HTMLElement {
  const wrap = el("div", "pbd");
  wrap.append(styleEl());
  const scroll = el("div", "pbd-scroll");
  scroll.tabIndex = 0;
  scroll.setAttribute("role", "region");
  scroll.setAttribute("aria-label", "File diff");
  const table = el("table", "pbd-table");
  const tbody = el("tbody");
  let o = 0;
  let n = 0;
  const lines = patch.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  for (const raw of lines) {
    const tr = el("tr");
    const num = (v: number | "") => el("td", "pbd-num", v === "" ? "" : String(v));
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(raw);
    if (hunk) {
      o = Number(hunk[1]);
      n = Number(hunk[2]);
      tr.className = "pbd-hunk";
      const t = el("td", "pbd-text", raw);
      t.colSpan = 3;
      tr.append(num(""), num(""), t);
      tr.children[0]!.setAttribute("aria-hidden", "true");
      tr.children[1]!.setAttribute("aria-hidden", "true");
    } else if (raw.startsWith("\\")) {
      tr.className = "pbd-meta";
      const t = el("td", "pbd-text", raw);
      t.colSpan = 3;
      tr.append(num(""), num(""), t);
    } else {
      const c = raw[0];
      const body = raw.slice(1);
      const kind = c === "+" ? "add" : c === "-" ? "del" : "ctx";
      tr.className = `pbd-${kind}`;
      const marker = el("td", "pbd-mark", kind === "add" ? "+" : kind === "del" ? "−" : "");
      marker.setAttribute("aria-label", kind === "add" ? "added" : kind === "del" ? "removed" : "unchanged");
      tr.append(num(kind === "add" ? "" : o), num(kind === "del" ? "" : n), marker, el("td", "pbd-text", c === "+" || c === "-" || c === " " ? body : raw));
      if (kind !== "add") o++;
      if (kind !== "del") n++;
    }
    tbody.append(tr);
  }
  table.append(tbody);
  scroll.append(table);
  // long lines scroll sideways; an edge shade shows there is more to the right (or left) and a thin scrollbar stays visible
  const frame = el("div", "pbd-frame");
  frame.append(scroll);
  const sync = () => {
    const max = scroll.scrollWidth - scroll.clientWidth;
    frame.dataset.moreRight = String(max > 1 && scroll.scrollLeft < max - 1);
    frame.dataset.moreLeft = String(scroll.scrollLeft > 1);
  };
  scroll.addEventListener("scroll", sync, { passive: true });
  if (typeof ResizeObserver !== "undefined") new ResizeObserver(sync).observe(scroll);
  sync();
  wrap.append(frame);
  return wrap;
}

// ---------------------------------------------------------------- CSS

const FONT = "var(--prr-font, var(--sl-font, var(--sl-font-system, ui-sans-serif, system-ui, sans-serif)))";
const MONO = "var(--prr-mono, var(--sl-font-mono, var(--sl-font-system-mono, ui-monospace, SFMono-Regular, Menlo, monospace)))";
/** Starlight variables for both themes; tonal surfaces, 12px radius, no shadows. */
export const BLOB_PREVIEW_CSS = `
.pbp, .pbv, .pbd, .pbv-overlay { font-family: ${FONT}; font-size: 13px; line-height: 1.45; color: var(--sl-color-text, #23262f); box-sizing: border-box; }
.pbp *, .pbv *, .pbd *, .pbv-overlay * { box-sizing: border-box; }
.pbp-badge { display: inline-block; padding: 1px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; background: var(--sl-color-gray-5, #d8dbe3); color: var(--sl-color-text, #23262f); }
.pbp-added { background: color-mix(in srgb, var(--sl-color-green, #2e9f5b) 22%, transparent); }
.pbp-removed { background: color-mix(in srgb, var(--sl-color-red, #d4443c) 22%, transparent); }
.pbp-modified, .pbp-renamed, .pbp-changed, .pbp-copied { background: color-mix(in srgb, var(--sl-color-orange, #c9822b) 22%, transparent); }

.pbp { display: flex; gap: 8px; align-items: center; padding: 4px 0 4px 24px; }
.pbp-thumb { flex: none; width: 40px; height: 40px; padding: 2px; border-radius: 6px; border: 0; background-color: var(--prr-surface-2); cursor: pointer; overflow: hidden; display: grid; place-items: center; color: inherit; ${checker("8px")} }
.pbp-thumb:hover { background-color: var(--prr-surface-2); outline: 2px solid color-mix(in srgb, var(--prr-accent) 40%, transparent); }
.pbp-thumb.pbp-failed::after { content: "?"; font-weight: 700; color: var(--prr-muted); }
.pbp-img { max-width: 100%; max-height: 100%; object-fit: contain; }
.pbp-tile { flex: none; width: 40px; height: 40px; display: grid; place-items: center; border-radius: 6px; background: var(--prr-surface-2); font-weight: 500; font-size: 11px; letter-spacing: 0.04em; color: var(--prr-muted); }
.pbp-meta { min-width: 0; flex: 1; display: flex; flex-direction: column; gap: 2px; font-size: 12px; }
.pbp-line { display: flex; flex-wrap: wrap; gap: 0 8px; align-items: baseline; font-variant-numeric: tabular-nums; color: var(--prr-muted); }
.pbp-delta { color: var(--prr-muted); }
.pbp-used { display: flex; flex-wrap: wrap; gap: 0 8px; align-items: baseline; }
.pbp-used-label { color: var(--prr-muted); }
.pbp-used-list { display: flex; flex-wrap: wrap; gap: 0 8px; margin: 0; padding: 0; list-style: none; }
.pbp-link { color: var(--sl-color-text-accent, var(--prr-accent)); text-underline-offset: 3px; }
.pbp-actions { display: flex; flex-wrap: wrap; gap: 0 4px; align-items: baseline; }
.pbp-actions > * + *::before { content: "·"; color: var(--prr-muted); margin-right: 4px; }
.pbp-btn, .pbp-more, .pbv-btn { font: inherit; min-height: 24px; padding: 0 2px; border: 0; background: none; color: var(--sl-color-text-accent, var(--prr-accent)); cursor: pointer; text-decoration: none; display: inline-flex; align-items: center; border-radius: 4px; }
.pbp-btn:hover, .pbp-more:hover { text-decoration: underline; text-underline-offset: 3px; background: var(--prr-surface-2); }
.pbv-btn { min-height: 32px; padding: 4px 12px; border: 1px solid var(--prr-border); border-radius: 12px; background: var(--sl-color-bg, #fff); color: inherit; }
.pbv-btn:hover { border-color: var(--prr-accent); }
.pbp-more { min-height: 20px; }
.pbp button:focus-visible, .pbp a:focus-visible, .pbv button:focus-visible, .pbv a:focus-visible, .pbv [tabindex]:focus-visible, .pbv input:focus-visible, .pbd [tabindex]:focus-visible { outline: 2px solid var(--prr-accent, var(--sl-color-accent, #4b6bfb)); outline-offset: 2px; }

.pbv-overlay { position: fixed; inset: 0; z-index: 2147483002; display: grid; place-items: center; background: color-mix(in srgb, #000 55%, transparent); pointer-events: auto; padding: 24px; }
.pbv-panel { width: min(1100px, 100%); height: min(760px, 100%); background: var(--sl-color-bg, #fff); border-radius: 12px; border: 1px solid var(--sl-color-hairline, #8884); overflow: hidden; display: flex; }
.pbv { display: flex; flex-direction: column; gap: 10px; width: 100%; height: 100%; min-height: 0; padding: 14px; background: var(--sl-color-bg, #fff); }
.pbv-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; }
.pbv-title { display: flex; gap: 10px; align-items: center; min-width: 0; }
.pbv-name { font-weight: 650; font-size: 15px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pbv-bar { display: flex; flex-wrap: wrap; gap: 8px 16px; }
.pbv-seg { display: inline-flex; padding: 3px; gap: 2px; border-radius: 12px; background: var(--sl-color-gray-6, #f1f2f6); border: 1px solid var(--sl-color-hairline, #8884); }
.pbv-seg-btn { font: inherit; min-height: 28px; padding: 2px 12px; border: 0; border-radius: 9px; background: transparent; color: var(--sl-color-gray-2, #444); cursor: pointer; }
.pbv-seg-btn[aria-checked="true"] { background: var(--sl-color-bg, #fff); color: var(--sl-color-text, #23262f); font-weight: 600; outline: 1px solid var(--sl-color-hairline, #8884); }
.pbv-stage { flex: 1; min-height: 0; overflow: auto; border-radius: 12px; border: 1px solid var(--sl-color-hairline, #8884); padding: 12px; display: flex; gap: 12px; justify-content: center; align-items: flex-start; }
.pbv-bg-checker { ${checker("16px")} }
.pbv-bg-light { background: #fff; --pbv-fg: #23262f; }
.pbv-bg-dark { background: #1b1d24; --pbv-fg: #e8eaf0; }
.pbv-fig { margin: 0; display: flex; flex-direction: column; gap: 6px; min-width: 0; flex: 1 1 0; align-items: center; }
.pbv-mode-single .pbv-fig { flex: 0 1 auto; }
.pbv-box { max-width: 100%; display: grid; place-items: center; }
.pbv-img { display: block; max-width: 100%; height: auto; }
.pbv-cap { display: flex; gap: 8px; flex-wrap: wrap; justify-content: center; padding: 2px 10px; border-radius: 999px; background: var(--sl-color-bg, #fff); border: 1px solid var(--sl-color-hairline, #8884); color: var(--sl-color-text, #23262f); font-variant-numeric: tabular-nums; }
.pbv-msg { padding: 24px; color: var(--sl-color-text, #23262f); background: var(--sl-color-bg, #fff); border-radius: 12px; }
.pbv-mode-swipe, .pbv-mode-onion { flex-direction: column; align-items: center; }
.pbv-layers { position: relative; display: grid; max-width: 100%; touch-action: none; }
.pbv-layer { grid-area: 1 / 1; min-width: 0; }
.pbv-handle { position: absolute; top: 0; bottom: 0; width: 28px; margin-left: -14px; cursor: ew-resize; display: grid; place-items: center; }
.pbv-handle::before { content: ""; width: 3px; height: 100%; background: var(--sl-color-accent, #4b6bfb); border-radius: 2px; }
.pbv-handle::after { content: ""; position: absolute; top: 50%; width: 20px; height: 36px; margin-top: -18px; border-radius: 10px; background: var(--sl-color-accent, #4b6bfb); }
.pbv-onion { display: flex; gap: 10px; align-items: center; padding: 4px 12px; border-radius: 12px; background: var(--sl-color-bg, #fff); border: 1px solid var(--sl-color-hairline, #8884); color: var(--sl-color-text, #23262f); }
.pbv-range { width: 260px; max-width: 50vw; accent-color: var(--sl-color-accent, #4b6bfb); }
.pbv-info { color: var(--sl-color-gray-2, #444); font-variant-numeric: tabular-nums; min-height: 1.45em; }
.pbv-foot { display: flex; flex-wrap: wrap; gap: 8px 16px; justify-content: space-between; align-items: center; }
@media (prefers-reduced-motion: no-preference) { .pbv-layer-head { transition: opacity 80ms linear; } }

.pbd-frame { position: relative; border-radius: 12px; overflow: hidden; border: 1px solid var(--sl-color-hairline, #8884); background: var(--sl-color-gray-6, #f1f2f6); }
.pbd-frame::before, .pbd-frame::after { content: ""; position: absolute; top: 0; bottom: 14px; width: 28px; pointer-events: none; opacity: 0; transition: opacity 120ms linear; z-index: 2; }
.pbd-frame::before { left: 0; background: linear-gradient(to right, color-mix(in srgb, var(--sl-color-text, #23262f) 14%, transparent), transparent); }
.pbd-frame::after { right: 0; background: linear-gradient(to left, color-mix(in srgb, var(--sl-color-text, #23262f) 18%, transparent), transparent); }
.pbd-frame[data-more-right="true"]::after, .pbd-frame[data-more-left="true"]::before { opacity: 1; }
.pbd-scroll { overflow: auto; max-height: 420px; max-width: 100%; scrollbar-color: var(--sl-color-gray-3, #5a5f6b) transparent; scrollbar-width: thin; }
.pbd-table { border-collapse: collapse; min-width: 100%; width: max-content; font-family: ${MONO}; font-size: 12px; line-height: 1.5; }
.pbd-num { width: 1%; min-width: 3.2ch; padding: 0 8px; text-align: right; color: var(--sl-color-gray-3, #5a5f6b); user-select: none; font-variant-numeric: tabular-nums; }
.pbd-mark { width: 2ch; text-align: center; user-select: none; }
.pbd-text { padding: 0 8px 0 4px; white-space: pre; }
.pbd-add { background: color-mix(in srgb, var(--sl-color-green, #2e9f5b) 20%, transparent); }
.pbd-del { background: color-mix(in srgb, var(--sl-color-red, #d4443c) 20%, transparent); }
.pbd-hunk { background: color-mix(in srgb, var(--sl-color-accent, #4b6bfb) 14%, transparent); color: var(--sl-color-gray-2, #444); }
.pbd-meta { color: var(--sl-color-gray-3, #5a5f6b); font-style: italic; }
`;
function checker(size: string): string {
  return `background-color: var(--sl-color-bg, #fff); background-image: conic-gradient(var(--sl-color-gray-5, #d8dbe3) 25%, transparent 0 50%, var(--sl-color-gray-5, #d8dbe3) 0 75%, transparent 0); background-size: ${size} ${size};`;
}
