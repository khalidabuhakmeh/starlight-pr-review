import matter from "gray-matter";
import type { ApiDiffHunk } from "../../shared/api.js";

/** Line number (1-based, inclusive) of the closing `---` of a leading frontmatter block; 0 when the text has none. */
export function frontmatterEnd(text: string): number {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines[0]?.trimEnd() !== "---") return 0;
  for (let i = 1; i < lines.length; i++) if (/^(---|\.\.\.)\s*$/.test(lines[i]!)) return i + 1;
  return 0;
}

/** Key path (e.g. "sidebar.order") each frontmatter line belongs to, by indentation; null for blank/comment/delimiter lines. */
function pathsByLine(text: string, end: number): (string | null)[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n").slice(0, end);
  const out: (string | null)[] = lines.map(() => null);
  const stack: { indent: number; key: string }[] = [];
  for (let n = 1; n < end - 1; n++) {
    const l = lines[n]!;
    if (!l.trim() || /^\s*#/.test(l)) continue;
    const indent = l.length - l.trimStart().length;
    const body = l.trimStart();
    const listItem = body.startsWith("- ") || body === "-";
    const km = listItem ? null : /^("[^"]*"|'[^']*'|[^\s:#][^:#]*?)\s*:(\s|$)/.exec(body);
    if (km) {
      while (stack.length && stack[stack.length - 1]!.indent >= indent) stack.pop();
      stack.push({ indent, key: km[1]!.replace(/^["']|["']$/g, "") });
    } else {
      while (stack.length && stack[stack.length - 1]!.indent > indent) stack.pop();
      if (!listItem) while (stack.length && stack[stack.length - 1]!.indent >= indent) stack.pop();
    }
    out[n] = stack.map((s) => s.key).join(".") || null;
  }
  return out;
}

const getPath = (data: unknown, path: string): unknown => {
  let cur: any = data;
  for (const k of path.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = cur[k];
  }
  return cur;
};
/** Frontmatter larger than this is never parsed for key detail (the hunk is still "frontmatter"). */
export const MAX_FRONTMATTER_CHARS = 64 * 1024;
const MAX_NODES = 10_000;
const MAX_DEPTH = 20;
/** A YAML anchor (`&a`) or alias (`*a`) token. Aliases are the only way a small block expands exponentially ("billion laughs"), so any block with one yields no keys. Over-matching only costs the key detail. */
const ANCHOR_OR_ALIAS = /(^|[\s,\[{:-])[&*][^\s,\]}]/m;

/** The frontmatter block (first `end` lines) as text. */
const blockOf = (text: string, end: number) => text.replace(/\r\n/g, "\n").split("\n").slice(0, end).join("\n");
/** Safe to parse and compare: bounded size and no anchors/aliases. */
const parseable = (block: string) => block.length <= MAX_FRONTMATTER_CHARS && !ANCHOR_OR_ALIAS.test(block);

/**
 * Structural equality with a node budget and a depth limit (never recurses without bound, never stringifies). Running out of
 * budget or depth reports "different", i.e. "changed" with no nested detail.
 */
export function boundedEqual(a: unknown, b: unknown, budget = { nodes: MAX_NODES }, depth = 0): boolean {
  if (a === b) return true;
  if (--budget.nodes < 0 || depth > MAX_DEPTH) return false;
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return Number.isNaN(a) && Number.isNaN(b);
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const bb = b as unknown[];
    if (a.length !== bb.length) return false;
    for (let i = 0; i < a.length; i++) if (!boundedEqual(a[i], bb[i], budget, depth + 1)) return false;
    return true;
  }
  const ka = Object.keys(a as object);
  if (ka.length !== Object.keys(b as object).length) return false;
  for (const k of ka) {
    if (!Object.hasOwn(b as object, k) || !boundedEqual((a as any)[k], (b as any)[k], budget, depth + 1)) return false;
  }
  return true;
}
const same = (a: unknown, b: unknown) => boundedEqual(a, b);

/**
 * Top-level (and nested, e.g. "sidebar.order") frontmatter keys whose lines this hunk changed, filtered to those whose
 * parsed value really differs between the two sides. Any parse failure (either side) returns [] and never throws.
 */
export function changedFrontmatterKeys(hunk: ApiDiffHunk, oldText: string | undefined, newText: string | undefined): string[] {
  try {
    const oldEnd = oldText ? frontmatterEnd(oldText) : 0;
    const newEnd = newText ? frontmatterEnd(newText) : 0;
    // gray-matter caches by content when called without options, and a cached FAILED parse returns {} instead of throwing:
    // always pass an options object so a parse failure really throws (and degrades to no keys).
    if ((oldText && oldEnd && !parseable(blockOf(oldText, oldEnd))) || (newText && newEnd && !parseable(blockOf(newText, newEnd)))) return [];
    const oldData = oldText && oldEnd ? matter(oldText, {}).data : {};
    const newData = newText && newEnd ? matter(newText, {}).data : {};
    const oldPaths = oldText && oldEnd ? pathsByLine(oldText, oldEnd) : [];
    const newPaths = newText && newEnd ? pathsByLine(newText, newEnd) : [];
    const keys: string[] = [];
    const add = (p: string | null | undefined) => {
      if (!p || keys.includes(p)) return;
      if (!same(getPath(oldData, p), getPath(newData, p))) keys.push(p);
    };
    for (const l of hunk.lines) {
      if (l.type === "add") add(newPaths[l.newNo! - 1]);
      else if (l.type === "del") add(oldPaths[l.oldNo! - 1]);
    }
    return keys;
  } catch {
    return [];
  }
}
