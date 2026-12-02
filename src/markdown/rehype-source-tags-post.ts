/** Post-Expressive-Code plugin: copies recorded code-block info onto `div.expressive-code` roots by index. */
import { ATTR_CODE_LINES, ATTR_FIRST, ATTR_LINES, ATTR_SRC } from "../shared/attrs.js";
import { warnOnce } from "./rehype-source-tags.js";
import type { PrReviewFileData } from "./rehype-source-tags.js";

function isEcRoot(n: any): boolean {
  if (n.type !== "element" || n.tagName !== "div") return false;
  const cls = n.properties?.className;
  return Array.isArray(cls) ? cls.includes("expressive-code") : String(cls ?? "").split(/\s+/).includes("expressive-code");
}

export default function rehypePrSourceTagsPost(options: { warn?: (msg: string) => void } = {}) {
  const warn = warnOnce(options.warn);
  return (tree: any, file: any) => {
   try {
    const data: PrReviewFileData | undefined = file?.data?.prReview;
    if (!data) return;
    const roots: any[] = [];
    const walk = (n: any) => {
      if (isEcRoot(n)) {
        roots.push(n);
        return;
      }
      for (const c of n.children ?? []) walk(c);
    };
    walk(tree);
    if (roots.length !== data.codeBlocks.length) {
      if (roots.length || data.codeBlocks.length)
        warn(`code block count mismatch in ${data.src} (recorded ${data.codeBlocks.length}, rendered ${roots.length}); code blocks left untagged`);
      return;
    }
    roots.forEach((r, i) => {
      const b = data.codeBlocks[i];
      if (!b.lines) return;
      r.properties ??= {};
      r.properties[ATTR_SRC] = data.src;
      r.properties[ATTR_LINES] = b.lines;
      r.properties[ATTR_CODE_LINES] = String(b.codeLines);
      r.properties[ATTR_FIRST] = b.first;
    });
   } catch (e) {
    warn(`source tagging failed (${(e as Error)?.message ?? e}); code blocks left untagged`);
   }
  };
}
