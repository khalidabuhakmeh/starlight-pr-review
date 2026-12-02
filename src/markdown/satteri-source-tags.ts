/**
 * Satteri (hast) counterparts of the unified source-tagging pair. They write exactly the same
 * data-pr-* attributes. Structural types only; `satteri` is never imported.
 * Per-document state lives in `ctx.data` (no reliance on the `before` hook).
 */
import { fileURLToPath } from "node:url";
import path from "node:path";
import { ATTR_CODE_LINES, ATTR_FIRST, ATTR_HEADING_LINE, ATTR_LINES, ATTR_SRC } from "../shared/attrs.js";
import { bodyLineOffset, repoRelative, warnOnce, type CodeBlockRecord } from "./rehype-source-tags.js";

const TAGS = ["p", "li", "blockquote", "h1", "h2", "h3", "h4", "h5", "h6", "table", "tr", "img", "figure"];
const KEY = "__prReview";

interface State {
  src: string;
  off: number | undefined;
  blocks: CodeBlockRecord[];
  i: number;
  /** Set by the post plugin's `before` hook: rendered roots matched the recorded blocks one-to-one. */
  match?: boolean;
}
interface Opts {
  root?: string;
  warn?: (m: string) => void;
}

const classes = (n: any): string[] => ([] as string[]).concat(n.properties?.className ?? []).flatMap((c) => String(c).split(/\s+/));
const range = (n: any, off: number) => `${n.position.start.line + off}-${n.position.end.line + off}`;

function stateOf(ctx: any, root?: string): State | undefined {
  let st: State | undefined = ctx.data[KEY];
  if (st) return st;
  if (!ctx.fileURL) return undefined;
  const abs = path.resolve(fileURLToPath(ctx.fileURL));
  st = ctx.data[KEY] = {
    src: repoRelative(abs, root),
    off: bodyLineOffset(abs, String(ctx.source ?? "")),
    blocks: [],
    i: 0,
  };
  return st;
}

export function satteriPrSourceTags(options: Opts = {}) {
  const warn = warnOnce(options.warn);
  const guard = (fn: (node: any, ctx: any) => void) => (node: any, ctx: any) => {
    try {
      fn(node, ctx);
    } catch (e) {
      warn(`source tagging failed (${(e as Error)?.message ?? e}); content left untagged`);
    }
  };
  return {
    name: "pr-review-tags",
    options: { position: true },
    element: [
      {
        filter: ["pre"],
        visit: guard((node, ctx) => {
          const st = stateOf(ctx, options.root);
          if (!st || st.off === undefined || !node.position) return;
          const code = (node.children ?? []).find((c: any) => c.type === "element" && c.tagName === "code");
          if (!code) return;
          const r = range(node, st.off);
          if (classes(node).includes("mermaid")) {
            ctx.setProperty(node, ATTR_SRC, st.src);
            ctx.setProperty(node, ATTR_LINES, r);
            return;
          }
          const lines = String(ctx.textContent(code)).replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n");
          st.blocks.push({ lines: r, codeLines: lines.length, first: lines[0].slice(0, 40) });
        }),
      },
      {
        filter: TAGS,
        visit: guard((node, ctx) => {
          const st = stateOf(ctx, options.root);
          if (!st || st.off === undefined || !node.position) return;
          ctx.setProperty(node, ATTR_SRC, st.src);
          ctx.setProperty(node, ATTR_LINES, range(node, st.off));
          if (/^h[1-6]$/.test(node.tagName)) ctx.setProperty(node, ATTR_HEADING_LINE, String(node.position.start.line + st.off));
        }),
      },
    ],
  };
}

export function satteriPrSourceTagsPost(options: Opts = {}) {
  const warn = warnOnce(options.warn);
  const countRoots = (n: any): number => {
    if (n?.type === "element" && n.tagName === "div" && classes(n).includes("expressive-code")) return 1;
    let c = 0;
    for (const k of n?.children ?? []) c += countRoots(k);
    return c;
  };
  return {
    name: "pr-review-tags-post",
    // Same rule as the unified post plugin: tag only when the rendered roots and recorded blocks line up by count.
    before(root: any, ctx: any) {
      try {
        const st: State | undefined = ctx.data[KEY];
        if (!st) return;
        const roots = countRoots(root);
        st.match = roots === st.blocks.length;
        if (!st.match && (roots || st.blocks.length))
          warn(`code block count mismatch in ${st.src} (recorded ${st.blocks.length}, rendered ${roots}); code blocks left untagged`);
      } catch (e) {
        warn(`source tagging failed (${(e as Error)?.message ?? e}); code blocks left untagged`);
      }
    },
    element: {
      filter: ["div"],
      visit(node: any, ctx: any) {
        try {
          const st: State | undefined = ctx.data[KEY];
          if (!st || !st.match || !st.blocks.length || !classes(node).includes("expressive-code")) return;
          const b = st.blocks[st.i++];
          if (!b?.lines) return;
          ctx.setProperty(node, ATTR_SRC, st.src);
          ctx.setProperty(node, ATTR_LINES, b.lines);
          ctx.setProperty(node, ATTR_CODE_LINES, String(b.codeLines));
          ctx.setProperty(node, ATTR_FIRST, b.first);
        } catch (e) {
          warn(`source tagging failed (${(e as Error)?.message ?? e}); code blocks left untagged`);
        }
      },
    },
  };
}
