/**
 * Source diff for one change (T1.21): a unified-diff hunk with old/new line numbers, add/del/context styling, a "+"
 * comment affordance per line, and a loader for GET /diff.
 *
 * Self-contained: it imports only shared/ contracts, brings its own CSS (a <style> inside every root it returns, so it also
 * works inside the drawer's shadow root) and touches no other client module.
 *
 * Security: every piece of text from the diff (line text, header, paths) is set with textContent. There is no innerHTML,
 * no insertAdjacentHTML and no attribute built from diff text except aria-labels (set as plain attribute values).
 *
 * Comment targets: added and context lines comment on the RIGHT side with `newNo`; deleted lines on the LEFT side with `oldNo`.
 */
import type { ApiDiffHunk, ApiDiffLine, ApiHunk, DiffResponse } from "../shared/api.js";

export interface DiffApi {
  /** GET /diff?path. Rejects with { status, error, details? } on failure (413: details.diffUrl links to GitHub). */
  diff(path: string, signal?: AbortSignal): Promise<DiffResponse>;
}
export interface HunkDiffOptions {
  /** A "+" was activated on a line. `text` is that line's source text. */
  onLineComment?(side: "LEFT" | "RIGHT", line: number, text: string): void;
  /** Re-evaluated on hover/focus and on click: false for the read-only cache or a stale index. */
  canComment(): boolean;
  /** Wrap long lines instead of scrolling horizontally. */
  wrap?: boolean;
  /** Side by side: removed text on the left, added text on the right (lines always wrap). */
  split?: boolean;
}

/** Build the API from the client's bootstrap() (client/api.ts): `defaultDiffApi(bootstrap)`. */
export function defaultDiffApi(boot: () => Promise<{ secret: string; prefix: string; binding?: string; onReloadRequired?: (status: number, details: unknown) => void }>): DiffApi {
  return {
    async diff(path, signal) {
      const { secret, prefix, binding, onReloadRequired } = await boot();
      let res: Response;
      try {
        res = await fetch(`${prefix}/diff?${new URLSearchParams({ path })}`, { headers: { "x-pr-review-secret": secret, ...(binding ? { "x-pr-review-binding": binding } : {}) }, cache: "no-store", signal });
      } catch (e) {
        throw { status: 0, error: (e as Error).message };
      }
      let body: any;
      try {
        body = await res.json();
      } catch {
        body = undefined;
      }
      if (!res.ok) {
        onReloadRequired?.(res.status, body?.details);
        throw { status: res.status, error: body?.error ?? res.statusText, details: body?.details };
      }
      return body as DiffResponse;
    },
  };
}

export interface DiffLoader {
  /** Fetches once per path: later calls share the cached (or in-flight) promise. A failure is not cached. */
  load(path: string): Promise<DiffResponse>;
  /** The loaded response, if any (no fetch). */
  peek(path: string): DiffResponse | undefined;
  /** Forget the cache (e.g. after the PR head moved). In-flight requests are not aborted. */
  invalidate(): void;
  /** Abort everything in flight and refuse further loads. Idempotent. */
  dispose(): void;
}
export function createDiffLoader(api: DiffApi): DiffLoader {
  const life = new AbortController(); // dispose
  let gen = 0; // invalidate() starts a new generation; answers from an older one never write
  let genAc = new AbortController();
  const cache = new Map<string, Promise<DiffResponse>>();
  const done = new Map<string, DiffResponse>();
  let disposed = false;
  const signalFor = (g: AbortController) => (typeof AbortSignal.any === "function" ? AbortSignal.any([life.signal, g.signal]) : g.signal);
  life.signal.addEventListener("abort", () => genAc.abort(), { once: true });
  return {
    load(path) {
      if (disposed) return Promise.reject({ status: 0, error: "diff loader disposed" });
      let p = cache.get(path);
      if (!p) {
        const mine = gen;
        const ac = genAc;
        const q: Promise<DiffResponse> = (p = api.diff(path, signalFor(ac)).then(
          (r) => {
            if (!disposed && gen === mine) done.set(path, r);
            return r;
          },
          (e) => {
            if (gen === mine && cache.get(path) === q) cache.delete(path); // retry on the next call
            throw e;
          },
        ));
        cache.set(path, q);
        return q;
      }
      return p;
    },
    peek: (path) => done.get(path),
    invalidate() {
      gen++;
      genAc.abort(); // in-flight requests of the old generation are cancelled; their late answers are ignored anyway
      genAc = new AbortController();
      cache.clear();
      done.clear();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      life.abort();
      genAc.abort();
      cache.clear();
      done.clear();
    },
  };
}

/** "title, sidebar.order changed" for a frontmatter change; "Frontmatter changed" without key detail; "" for body changes. */
export function frontmatterSummary(hunk: Pick<ApiHunk, "region" | "frontmatterKeys"> | Pick<ApiDiffHunk, "region"> & { frontmatterKeys?: string[] }): string {
  if (hunk.region !== "frontmatter") return "";
  const keys = hunk.frontmatterKeys ?? [];
  return keys.length ? `${keys.join(", ")} changed` : "Frontmatter changed";
}

// ---------------------------------------------------------------- rendering

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};
const plusIcon = (): SVGSVGElement => {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  for (const [k, v] of Object.entries({ viewBox: "0 0 16 16", width: "12", height: "12", fill: "none", stroke: "currentColor", "stroke-width": "1.8", "stroke-linecap": "round", "aria-hidden": "true", focusable: "false" })) svg.setAttribute(k, v);
  svg.setAttribute("class", "pdv-plus-icon");
  const p = document.createElementNS(ns, "path");
  p.setAttribute("d", "M8 3.5v9M3.5 8h9");
  svg.append(p);
  return svg;
};
const styleEl = (): HTMLStyleElement => {
  const s = el("style");
  s.textContent = DIFF_VIEW_CSS;
  return s;
};

const DISPOSERS = new WeakMap<HTMLElement, () => void>();
/** Remove listeners and the resize observer of a widget made by renderHunkDiff. Idempotent. */
export function disposeHunkDiff(widget: HTMLElement) {
  DISPOSERS.get(widget)?.();
  DISPOSERS.delete(widget);
}

const LABEL_MAX = 160;
function lineLabel(l: ApiDiffLine): string {
  const what = l.type === "add" ? "Added" : l.type === "del" ? "Removed" : "Unchanged";
  const no = l.type === "del" ? l.oldNo : l.newNo;
  const t = l.text.length > LABEL_MAX ? `${l.text.slice(0, LABEL_MAX)}…` : l.text;
  return `${what} line ${no}: ${t === "" ? "(empty)" : t}${l.noNewline ? " (no newline at end of file)" : ""}`;
}
const MARK: Record<ApiDiffLine["type"], string> = { add: "+", del: "−", ctx: "" };

/** One hunk: header, then one row per line. All text via textContent. */
export function renderHunkDiff(hunk: ApiDiffHunk, opts: HunkDiffOptions): HTMLElement {
  const root = el("div", "pdv");
  root.dataset.prDiffHunk = String(hunk.index);
  root.dataset.region = hunk.region;
  root.append(styleEl());

  const head = el("div", "pdv-head");
  head.append(el("span", "pdv-range", hunk.header.replace(/^(@@ .*? @@).*$/, "$1")));
  const sum = frontmatterSummary(hunk);
  if (hunk.region === "frontmatter") head.append(el("span", "pdv-tag", "Frontmatter"));
  if (sum) head.append(el("span", "pdv-sum", sum));
  root.append(head);

  const frame = el("div", "pdv-frame");
  const scroll = el("div", "pdv-scroll");
  scroll.tabIndex = 0;
  scroll.setAttribute("role", "region");
  scroll.setAttribute("aria-label", `Source diff, change ${hunk.index + 1}`);
  const list = el("div", "pdv-lines");
  list.setAttribute("role", "list");
  if (opts.wrap) root.classList.add("pdv-wrap");

  const buttons: HTMLButtonElement[] = [];
  const sync = () => {
    const ok = !!opts.canComment() && !!opts.onLineComment;
    for (const b of buttons) {
      b.disabled = !ok;
      b.title = ok ? b.dataset.hint! : "Commenting is unavailable right now";
    }
  };

  const gutter = (l: ApiDiffLine, both: boolean, only?: "old" | "new") => {
    const gut = el("span", "pdv-gut");
    const side: "LEFT" | "RIGHT" = l.type === "del" ? "LEFT" : "RIGHT";
    const no = side === "LEFT" ? l.oldNo : l.newNo;
    if (both || only === "old") gut.append(Object.assign(el("span", "pdv-no", l.oldNo === undefined ? "" : String(l.oldNo)), { ariaHidden: "true" }));
    if (both || only === "new") gut.append(Object.assign(el("span", "pdv-no", l.newNo === undefined ? "" : String(l.newNo)), { ariaHidden: "true" }));
    for (const n of gut.children) n.setAttribute("aria-hidden", "true");
    const plus = el("button", "pdv-plus");
    plus.append(plusIcon());
    plus.type = "button";
    plus.dataset.side = side;
    plus.dataset.line = String(no);
    plus.dataset.hint = side === "LEFT" ? `Comment on removed line ${no}` : `Comment on line ${no}`;
    plus.setAttribute("aria-label", plus.dataset.hint);
    buttons.push(plus);
    gut.append(plus);
    return gut;
  };
  const textOf = (l: ApiDiffLine, cls = "pdv-text") => el("span", cls, l.text);

  if (opts.split) {
    root.classList.add("pdv-split", "pdv-wrap");
    const pairs: Array<{ l?: ApiDiffLine; r?: ApiDiffLine }> = [];
    let dels: ApiDiffLine[] = [];
    let adds: ApiDiffLine[] = [];
    const flushRun = () => {
      for (let i = 0; i < Math.max(dels.length, adds.length); i++) pairs.push({ l: dels[i], r: adds[i] });
      dels = [];
      adds = [];
    };
    for (const l of hunk.lines) {
      if (l.type === "del") dels.push(l);
      else if (l.type === "add") adds.push(l);
      else {
        flushRun();
        pairs.push({ l, r: l });
      }
    }
    flushRun();
    for (const p of pairs) {
      const row = el("div", "pdv-row pdv-srow");
      row.setAttribute("role", "listitem");
      for (const [l, which] of [[p.l, "old"], [p.r, "new"]] as const) {
        const half = el("div", `pdv-half pdv-${l ? l.type : "blank"} pdv-${which}`);
        if (l) {
          half.setAttribute("aria-label", `${which === "old" ? "Old" : "New"} side. ${lineLabel(l)}`);
          const gut = gutter(l, false, which);
          if (which === "old" && l.type === "ctx") gut.querySelector("button")!.remove(); // a context line is commented on the new side
          const mark = el("span", "pdv-mark", MARK[l.type]);
          mark.setAttribute("aria-hidden", "true");
          half.append(gut, mark, textOf(l));
          if (l.noNewline) half.append(el("span", "pdv-nonl", "\\ No newline at end of file"));
        }
        row.append(half);
      }
      list.append(row);
    }
  } else
  for (const l of hunk.lines) {
    const row = el("div", `pdv-row pdv-${l.type}`);
    row.setAttribute("role", "listitem");
    row.setAttribute("aria-label", lineLabel(l));
    const mark = el("span", "pdv-mark", MARK[l.type]);
    mark.setAttribute("aria-hidden", "true");
    row.append(gutter(l, true), mark, textOf(l));
    if (l.noNewline) row.append(el("span", "pdv-nonl", "\\ No newline at end of file"));
    list.append(row);
  }
  if (!hunk.lines.length) list.append(el("div", "pdv-empty", "No lines in this change."));

  const onClick = (ev: Event) => {
    const b = (ev.target as Element | null)?.closest?.("button.pdv-plus") as HTMLButtonElement | null;
    if (!b || !list.contains(b)) return;
    ev.preventDefault();
    if (!opts.canComment() || !opts.onLineComment) return sync();
    const rowText = b.closest(".pdv-half, .pdv-row")?.querySelector(".pdv-text")?.textContent ?? "";
    opts.onLineComment(b.dataset.side as "LEFT" | "RIGHT", Number(b.dataset.line), rowText);
  };
  list.addEventListener("click", onClick);
  list.addEventListener("pointerover", sync);
  list.addEventListener("focusin", sync);
  sync();

  scroll.append(list);
  frame.append(scroll);
  root.append(frame);

  // visible affordance for long lines: a fade on whichever edge has more content
  const edges = () => {
    const max = scroll.scrollWidth - scroll.clientWidth;
    frame.dataset.moreRight = String(max > 1 && scroll.scrollLeft < max - 1);
    frame.dataset.moreLeft = String(scroll.scrollLeft > 1);
  };
  scroll.addEventListener("scroll", edges, { passive: true });
  let ro: ResizeObserver | undefined;
  if (typeof ResizeObserver !== "undefined") {
    ro = new ResizeObserver(edges);
    ro.observe(scroll);
  }
  edges();

  DISPOSERS.set(root, () => {
    list.removeEventListener("click", onClick);
    list.removeEventListener("pointerover", sync);
    list.removeEventListener("focusin", sync);
    scroll.removeEventListener("scroll", edges);
    ro?.disconnect();
    ro = undefined;
    for (const b of buttons) b.disabled = true; // a disposed diff can no longer comment
    buttons.length = 0;
  });
  return root;
}

/** Loading / error / empty note for the diff area. `href` is only used when it is an https URL (the 413 GitHub link). */
export function renderDiffNote(message: string, link?: { href: string; label: string }): HTMLElement {
  const root = el("div", "pdv pdv-note");
  root.append(styleEl());
  root.setAttribute("role", "status");
  root.append(el("span", "", message));
  if (link && /^https:\/\//.test(link.href)) {
    const a = el("a", "pdv-link", link.label);
    a.href = link.href;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    root.append(" ", a);
  }
  return root;
}

// ---------------------------------------------------------------- CSS

const FONT = "var(--prr-font, var(--sl-font, var(--sl-font-system, ui-sans-serif, system-ui, sans-serif)))";
const MONO = "var(--prr-mono, var(--sl-font-mono, var(--sl-font-system-mono, ui-monospace, SFMono-Regular, Menlo, monospace)))";
const SURFACE = "var(--prr-surface, var(--sl-color-bg, #fff))";
const SURFACE2 = "var(--prr-surface-2, var(--sl-color-gray-6, #eceef2))";
const BORDER = "var(--prr-border, var(--sl-color-hairline, #8884))";
const TEXT = "var(--prr-text, var(--sl-color-text, #353841))";
const MUTED = "var(--prr-muted, var(--sl-color-gray-3, #545861))";
const ACCENT = "var(--prr-accent, var(--sl-color-accent, #1a5bb7))";
/** Both themes follow Starlight's variables; tonal rows (opaque, so the sticky gutter can cover scrolled text), 12px radius, no side bars. */
export const DIFF_VIEW_CSS = `
.pdv { font-family: ${FONT}; font-size: 13px; line-height: 1.45; color: ${TEXT}; box-sizing: border-box; min-width: 0; }
.pdv *, .pdv *::before, .pdv *::after { box-sizing: border-box; }
.pdv-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 10px; padding: 2px 2px 6px; }
.pdv-range { font-family: ${MONO}; font-size: 12px; color: ${MUTED}; font-variant-numeric: tabular-nums; }
.pdv-tag { padding: 0 8px; border-radius: 999px; font-size: 12px; font-weight: 600; background: color-mix(in srgb, ${ACCENT} 16%, ${SURFACE}); color: ${TEXT}; }
.pdv-sum { color: ${TEXT}; font-weight: 600; }
.pdv-frame { position: relative; border-radius: 12px; border: 1px solid ${BORDER}; background: ${SURFACE2}; overflow: hidden; }
.pdv-frame::before, .pdv-frame::after { content: ""; position: absolute; top: 0; bottom: 0; width: 28px; pointer-events: none; opacity: 0; transition: opacity 120ms linear; z-index: 2; }
.pdv-frame::before { left: 7.4em; background: linear-gradient(to right, color-mix(in srgb, ${TEXT} 14%, transparent), transparent); }
.pdv-frame::after { right: 0; background: linear-gradient(to left, color-mix(in srgb, ${TEXT} 18%, transparent), transparent); }
.pdv-frame[data-more-right="true"]::after, .pdv-frame[data-more-left="true"]::before { opacity: 1; }
.pdv-scroll { overflow-x: auto; overflow-y: hidden; max-width: 100%; scrollbar-color: ${MUTED} transparent; scrollbar-width: thin; }
.pdv-scroll:focus-visible, .pdv-plus:focus-visible, .pdv-link:focus-visible { outline: 2px solid ${ACCENT}; outline-offset: 2px; }
.pdv-lines { min-width: max-content; padding: 4px 0; font-family: ${MONO}; font-size: 12px; line-height: 1.55; }
.pdv-wrap .pdv-lines { min-width: 0; }
.pdv-row { --row-bg: ${SURFACE2}; display: flex; align-items: flex-start; background: var(--row-bg); }
.pdv-add { --row-bg: color-mix(in srgb, var(--sl-color-green, #2e9f5b) 20%, ${SURFACE2}); }
.pdv-del { --row-bg: color-mix(in srgb, var(--sl-color-red, #d4443c) 20%, ${SURFACE2}); }
.pdv-gut { position: sticky; left: 0; z-index: 1; flex: none; display: flex; align-items: flex-start; width: 7.4em; padding-left: 4px; background: var(--row-bg); }
.pdv-no { width: 3.2em; padding: 0 6px; text-align: right; color: ${MUTED}; user-select: none; font-variant-numeric: tabular-nums; }
.pdv-plus { position: absolute; margin: 1px 0 0 0; left: 0; width: 20px; height: 20px; padding: 0; display: grid; place-items: center; border-radius: 6px; border: 1px solid transparent; background: transparent; color: ${ACCENT}; line-height: 0; cursor: pointer; opacity: 0; }
.pdv-row:hover .pdv-plus, .pdv-row:focus-within .pdv-plus, .pdv-plus:focus-visible { opacity: 1; background: color-mix(in srgb, ${ACCENT} 16%, ${SURFACE}); }
.pdv-plus:hover:not(:disabled) { background: color-mix(in srgb, ${ACCENT} 28%, ${SURFACE}); }
.pdv-plus-icon { display: block; flex: none; }
.pdv-plus:disabled { cursor: not-allowed; color: ${MUTED}; }
.pdv-plus:disabled:hover { opacity: 0.45; }
@media (hover: none) { .pdv-plus:not(:disabled) { opacity: 0.7; } }
.pdv-mark { flex: none; width: 2ch; text-align: center; color: ${MUTED}; user-select: none; }
.pdv-text { white-space: pre; padding-right: 16px; tab-size: 4; }
.pdv-wrap .pdv-text { white-space: pre-wrap; overflow-wrap: anywhere; }
.pdv-nonl { margin-left: 8px; color: ${MUTED}; font-family: ${FONT}; font-size: 12px; font-style: italic; white-space: nowrap; user-select: none; }
.pdv-srow { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); background: ${SURFACE2}; }
.pdv-half { --row-bg: ${SURFACE2}; display: flex; align-items: flex-start; min-width: 0; background: var(--row-bg); }
.pdv-half.pdv-ctx { --row-bg: ${SURFACE2}; }
.pdv-half.pdv-blank { background: color-mix(in srgb, ${TEXT} 5%, ${SURFACE2}); }
.pdv-half.pdv-new { border-inline-start: 1px solid ${BORDER}; }
.pdv-half .pdv-gut { width: 4.4em; }
.pdv-half .pdv-text { min-width: 0; }
.pdv-empty { padding: 8px 12px; color: ${MUTED}; font-family: ${FONT}; }
.pdv-note { padding: 10px 12px; border-radius: 12px; background: ${SURFACE2}; border: 1px solid ${BORDER}; }
.pdv-link { color: var(--sl-color-text-accent, ${ACCENT}); text-underline-offset: 3px; }
@media (prefers-reduced-motion: reduce) { .pdv-frame::before, .pdv-frame::after { transition: none; } }
`;
