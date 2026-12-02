/**
 * Pre-Expressive-Code rehype plugin. Only ADDS data-pr-* attributes (never wraps, never inserts
 * nodes, never touches existing attributes or ids), so the dev DOM/layout equals production.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { ATTR_HEADING_LINE, ATTR_LINES, ATTR_SRC } from "../shared/attrs.js";

export interface CodeBlockRecord {
  /** fenceStart-fenceEnd */
  lines: string;
  codeLines: number;
  first: string;
}
export interface PrReviewFileData {
  src?: string;
  codeBlocks: CodeBlockRecord[];
}

const TAGGED = new Set(["p", "li", "blockquote", "h1", "h2", "h3", "h4", "h5", "h6", "table", "tr", "img", "figure"]);

let cachedRoot: string | undefined;
/** Git toplevel, computed once. Outside a git checkout (or without git) falls back to the working directory. */
export function repoRoot(): string {
  if (cachedRoot === undefined) {
    try {
      cachedRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      cachedRoot = "";
    }
    if (!cachedRoot) cachedRoot = process.cwd();
  }
  return cachedRoot;
}

/** Returns a function that calls `warn` only the first time. */
export function warnOnce(warn?: (m: string) => void): (m: string) => void {
  let done = false;
  const w = warn ?? ((m: string) => console.warn(`[pr-review] ${m}`));
  return (m) => {
    if (done) return;
    done = true;
    try {
      w(m);
    } catch {
      /* ignore */
    }
  };
}

export function repoRelative(abs: string, root = repoRoot()): string {
  return path.relative(root, abs).split(path.sep).join("/");
}

function textOf(n: any): string {
  if (n.type === "text") return n.value ?? "";
  return (n.children ?? []).map(textOf).join("");
}

/**
 * Astro strips frontmatter from .md before parsing, so node lines are relative to the body.
 * Returns how many lines precede file.value in the file on disk (0 when value is the whole file),
 * or undefined when the body can't be located (then the file is left untagged).
 */
export function bodyLineOffset(abs: string, value: string): number | undefined {
  let disk: string;
  try {
    // With core.autocrlf the checkout has CRLF while Astro's body text may be LF (or the reverse): compare normalized.
    disk = readFileSync(abs, "utf8").replace(/\r\n?/g, "\n");
  } catch {
    return 0;
  }
  value = value.replace(/\r\n?/g, "\n");
  if (disk === value) return 0;
  // MDX: Astro blanks the frontmatter with spaces, which keeps the line count (and so the numbering).
  const nl = (t: string) => t.split("\n").length;
  if (nl(disk) === nl(value) && disk.slice(-200) === value.slice(-200)) return 0;
  let idx = disk.lastIndexOf(value);
  if (idx < 0) idx = disk.indexOf(value.slice(0, 200));
  if (idx < 0) return undefined;
  let n = 0;
  for (let i = 0; i < idx; i++) if (disk.charCodeAt(i) === 10) n++;
  return n;
}

export function rangeOf(n: any, off = 0): string | undefined {
  const p = n.position;
  if (!p?.start?.line || !p?.end?.line) return undefined;
  return `${p.start.line + off}-${p.end.line + off}`;
}

export default function rehypePrSourceTags(options: { root?: string; warn?: (m: string) => void } = {}) {
  const warn = warnOnce(options.warn);
  return (tree: any, file: any) => {
    try {
      tag(tree, file, options);
    } catch (e) {
      warn(`source tagging failed (${(e as Error)?.message ?? e}); content left untagged`);
    }
  };
}

function tag(tree: any, file: any, options: { root?: string }) {
  {
    const abs: string | undefined = file?.path;
    if (!abs) return;
    const src = repoRelative(path.resolve(file.cwd ?? process.cwd(), abs), options.root);
    const off = bodyLineOffset(path.resolve(file.cwd ?? process.cwd(), abs), String(file.value ?? ""));
    if (off === undefined) return; // can't map lines reliably; leave untagged (FILE fallback)
    const data: PrReviewFileData = { src, codeBlocks: [] };
    file.data.prReview = data;

    const walk = (n: any) => {
      if (n.type === "element") {
        const range = rangeOf(n, off);
        if (n.tagName === "pre") {
          const code = (n.children ?? []).find((c: any) => c.type === "element" && c.tagName === "code");
          const cls = n.properties?.className;
          const isMermaid = Array.isArray(cls) ? cls.includes("mermaid") : cls === "mermaid";
          if (code && !isMermaid) {
            const text = textOf(code).replace(/\r\n?/g, "\n").replace(/\n$/, "");
            data.codeBlocks.push({ lines: range ?? "", codeLines: text.split("\n").length, first: text.split("\n")[0].slice(0, 40) });
          } else if (isMermaid && range) {
            // astro-mermaid emits raw `<pre class="mermaid">`; attributes are additive, so tag directly.
            n.properties ??= {};
            n.properties[ATTR_SRC] = src;
            n.properties[ATTR_LINES] = range;
          }
        } else if (TAGGED.has(n.tagName) && range) {
          n.properties ??= {};
          n.properties[ATTR_SRC] = src;
          n.properties[ATTR_LINES] = range;
          if (/^h[1-6]$/.test(n.tagName)) n.properties[ATTR_HEADING_LINE] = String(n.position.start.line + off);
        }
      }
      for (const c of n.children ?? []) walk(c);
    };
    walk(tree);
  }
}
