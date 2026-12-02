/** Which changes have something to point at on the rendered page? The rest are "Source only" or "Other version" (T1.21). */
import { ATTR_LINES, ATTR_SRC } from "../shared/attrs.js";
import type { ApiFile, ApiHunk } from "../shared/api.js";
import { clientAdapter } from "./adapter.js";
import { normPath, parseRange } from "./nav.js";
import { session } from "./storage.js";

type H = Pick<ApiHunk, "newStart" | "newEnd" | "removed" | "region">;

/** "visible": a block on this page shows it. "other-version": only blocks of a version that is not selected do. "none": nothing does. */
export type Rendering = { state: "visible" | "none" } | { state: "other-version"; label: string };

interface Span {
  a: number;
  b: number;
  /** Label of the hidden variant block (adapter `hiddenVariantLabel`) this span sits in; `hidden` is also set for other ways of being hidden. */
  version?: string;
  hidden: boolean;
}

/** Walk up from a block: hidden variant block, hidden by `hidden`/`display:none`, or shown. A closed <details> still counts as shown (it opens on navigation). */
function classify(e: Element): { hidden: boolean; version?: string } {
  for (let p: Element | null = e; p; p = p.parentElement) {
    const variant = clientAdapter().hiddenVariantLabel(p);
    if (variant !== undefined) return { hidden: true, version: variant };
    if (p.hasAttribute("hidden")) return { hidden: true }; // never rendered, whatever its parent (a <details>' own children are not `hidden` when closed)
    if ((p as HTMLElement).style?.display === "none") return { hidden: true };
  }
  return { hidden: false };
}

function spansOf(root: ParentNode, path: string): Span[] {
  const spans: Span[] = [];
  for (const e of root.querySelectorAll(`[${ATTR_SRC}][${ATTR_LINES}]`)) {
    if (e.getAttribute(ATTR_SRC) !== path) continue;
    const r = parseRange(e.getAttribute(ATTR_LINES));
    if (r) spans.push({ a: r[0], b: r[1], ...classify(e) });
  }
  return spans;
}

/**
 * How the hunk shows on this page. A pure deletion counts when a block contains the line it follows or starts right after
 * it. Frontmatter is never rendered. Blocks that are hidden do not count.
 */
export function hunkRendering(root: ParentNode, path: string, hunk: H): Rendering {
  if (hunk.region === "frontmatter") return { state: "none" };
  const spans = spansOf(root, path);
  const hit = (s: Span) => {
    if (hunk.newEnd < hunk.newStart) {
      const after = hunk.removed[0]?.afterNewLine ?? hunk.newEnd;
      return (s.a <= after && after <= s.b) || (s.a <= after + 1 && after + 1 <= s.b);
    }
    return s.a <= hunk.newEnd && hunk.newStart <= s.b;
  };
  const hits = spans.filter(hit);
  if (hits.some((s) => !s.hidden)) return { state: "visible" };
  const v = hits.find((s) => s.version);
  if (v && hits.every((s) => s.version)) return { state: "other-version", label: v.version! };
  return { state: "none" };
}

/** True when a visible tagged block of `path` shows the hunk. */
export function renderedOnPage(root: ParentNode, path: string, hunk: H): boolean {
  return hunkRendering(root, path, hunk).state === "visible";
}

/** Open the closed <details> around a block, and switch a hidden variant (tab) to the one that holds it, so a highlight lands on something the reviewer can see. */
export function revealAncestors(el: Element | null | undefined) {
  if (el) {
    for (let p: Element | null = el; p; p = p.parentElement) {
      if (clientAdapter().hiddenVariantLabel(p) !== undefined) {
        clientAdapter().revealHiddenVariant(el);
        break;
      }
    }
  }
  for (let p = el?.parentElement; p; p = p.parentElement) if (p instanceof HTMLDetailsElement && !p.open) p.open = true;
}

// ---- remembered per page, scoped to {repo, pr, head} so a new head or a reused port never inherits another PR's labels ----
export const SOURCE_ONLY_KEY = "pr-review:source-only";
type Entry = { i: number; l?: string };
interface Store {
  id: string;
  pages: Record<string, Entry[]>;
}
let currentId = "";
const empty = (): Store => ({ id: currentId, pages: {} });
const read = (): Store => {
  try {
    const j = JSON.parse(session().getItem(SOURCE_ONLY_KEY) ?? "null") as Store | null;
    return j && j.id === currentId && j.pages ? j : empty();
  } catch {
    return empty();
  }
};

/** The identity of the data the labels describe: set before recording or reading. */
export const sourceOnlyIdentity = (s: { repo: string; pr: { number: number; headRefOid: string } }) => `${s.repo}#${s.pr.number}@${s.pr.headRefOid}`;

/** Evaluate every changed page that is the current page and remember how each of its hunks shows (for the panel, also after leaving). */
export function recordSourceOnly(root: ParentNode, files: ApiFile[], identity: string, pathname = location.pathname) {
  currentId = identity;
  const reg = read();
  let changed = reg.id !== identity || session().getItem(SOURCE_ONLY_KEY) === null;
  for (const f of files) {
    if (!f.isPage || !f.url || normPath(f.url) !== normPath(pathname)) continue;
    const list: Entry[] = [];
    for (const h of f.hunks) {
      const r = hunkRendering(root, f.path, h);
      if (r.state === "none") list.push({ i: h.index });
      else if (r.state === "other-version") list.push({ i: h.index, l: r.label });
    }
    if (JSON.stringify(reg.pages[f.path]) !== JSON.stringify(list)) {
      reg.pages[f.path] = list;
      changed = true;
    }
  }
  if (changed) {
    try {
      session().setItem(SOURCE_ONLY_KEY, JSON.stringify(reg));
    } catch {
      /* optional */
    }
  }
}

/** How the hunk was last seen: "source" (nothing shows it), an "other version" label, "rendered", or undefined while its page has not been visited. Frontmatter is labelled separately. */
export function renderingOf(path: string, hunk: Pick<ApiHunk, "index" | "region">): { kind: "source" } | { kind: "other-version"; label: string } | { kind: "rendered" } | undefined {
  if (hunk.region === "frontmatter") return undefined;
  const list = read().pages[path];
  if (!list) return undefined;
  const e = list.find((x) => x.i === hunk.index);
  return !e ? { kind: "rendered" } : e.l ? { kind: "other-version", label: e.l } : { kind: "source" };
}
export const isSourceOnly = (path: string, hunk: Pick<ApiHunk, "index" | "region">): boolean | undefined => {
  if (hunk.region === "frontmatter") return false;
  const r = renderingOf(path, hunk);
  return r ? r.kind === "source" : undefined;
};
export const clearSourceOnly = () => {
  try {
    session().removeItem(SOURCE_ONLY_KEY);
  } catch {
    /* ignore */
  }
};
