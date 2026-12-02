import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";
import { VFile } from "vfile";
import { describe, expect, it } from "vitest";

let satteri: any;
try {
  satteri = await import("satteri");
} catch {
  satteri = undefined;
}

const MD = ["P1", "", "```js", "// one", "const a = 1;", "```", "", "P2", "", "```js", "// two", "const b = 2;", "```", ""].join("\n");
const ecNode = () => ({ type: "element", tagName: "div", properties: { className: ["expressive-code"] }, children: [] });

type Mode = "unwrapped" | "extra" | "ok";

const uEc = (mode: Mode) => () => (tree: any) => {
  let n = 0;
  const walk = (p: any) => {
    (p.children ?? []).forEach((c: any, i: number) => {
      if (c.type === "element" && c.tagName === "pre") {
        n++;
        if (!(mode === "unwrapped" && n === 1)) p.children[i] = ecNode();
      } else walk(c);
    });
  };
  walk(tree);
  if (mode === "extra") tree.children.push(ecNode());
};

async function unifiedTags(mode: Mode) {
  const dir = mkdtempSync(path.join(tmpdir(), "prr-m-"));
  const file = path.join(dir, "doc.md");
  writeFileSync(file, MD);
  const { default: pre } = await import("../src/markdown/rehype-source-tags.js");
  const { default: post } = await import("../src/markdown/rehype-source-tags-post.js");
  const warns: string[] = [];
  const vfile = new VFile({ path: file, value: MD });
  const u: any = unified().use(remarkParse).use(remarkRehype).use(pre as any, { root: dir }).use(uEc(mode) as any).use(post as any, { warn: (m: string) => warns.push(m) });
  const tree = await u.run(u.parse(vfile), vfile);
  const out: string[] = [];
  const walk = (n: any) => {
    if (n.type === "element" && n.tagName === "div") out.push(`div[${Object.entries(n.properties ?? {}).filter(([k]) => k.startsWith("data-pr-")).sort().map(([k, v]) => `${k}=${v}`).join(",")}]`);
    (n.children ?? []).forEach(walk);
  };
  walk(tree);
  return { dir, file, tags: out, warns };
}

async function satteriTags(mode: Mode, dir: string, file: string) {
  const { satteriPrSourceTags, satteriPrSourceTagsPost } = await import("../src/markdown/satteri-source-tags.js");
  const warns: string[] = [];
  let n = 0;
  const ec = () => ({
    name: "ec",
    element: {
      filter: ["pre"],
      visit(node: any, ctx: any) {
        n++;
        if (!(mode === "unwrapped" && n === 1)) ctx.replaceNode(node, ecNode());
      },
    },
  });
  const extra = () => ({
    name: "extra",
    element: {
      filter: ["p"],
      visit(node: any, ctx: any) {
        if (mode === "extra" && n >= 2 && !(ctx.data.__x)) {
          ctx.data.__x = true;
          ctx.insertAfter?.(node, ecNode());
        }
      },
    },
  });
  const html: string = (
    await satteri.markdownToHtml(MD, {
      fileURL: pathToFileURL(file),
      hastPlugins: [() => satteriPrSourceTags({ root: dir, warn: (m) => warns.push(m) }), ec, extra, () => satteriPrSourceTagsPost({ warn: (m) => warns.push(m) })],
    })
  ).html;
  const tags = [...html.matchAll(/<div([^>]*expressive-code[^>]*)>/g)].map((m) => `div[${[...m[1].matchAll(/(data-pr-[\w-]+)="([^"]*)"/g)].map((a) => `${a[1]}=${a[2]}`).sort().join(",")}]`);
  return { tags, warns };
}

describe.skipIf(!satteri)("code block matching parity (unified vs satteri)", () => {
  it("all wrapped: both tag each block with its own lines", async () => {
    const u = await unifiedTags("ok");
    const s = await satteriTags("ok", u.dir, u.file);
    expect(u.tags).toHaveLength(2);
    expect(s.tags).toEqual(u.tags);
    expect(u.tags[0]).toContain("data-pr-first=// one");
    expect(u.tags[1]).toContain("data-pr-first=// two");
  });
  it("one block not wrapped: neither pipeline tags (no shifted lines)", async () => {
    const u = await unifiedTags("unwrapped");
    const s = await satteriTags("unwrapped", u.dir, u.file);
    expect(u.tags).toEqual(["div[]"]);
    expect(s.tags).toEqual(u.tags);
    expect(s.warns.some((w) => /mismatch/.test(w))).toBe(true);
  });
  it("an extra EC root: neither pipeline tags", async () => {
    const u = await unifiedTags("extra");
    const s = await satteriTags("extra", u.dir, u.file);
    expect(u.tags).toEqual(["div[]", "div[]", "div[]"]);
    expect(s.tags).toEqual(u.tags);
    expect(s.warns.some((w) => /mismatch/.test(w))).toBe(true);
  });
});
