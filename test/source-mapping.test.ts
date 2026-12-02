import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createProcessor } from "@mdx-js/mdx";
import rehypeExpressiveCode from "rehype-expressive-code";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";
import { VFile } from "vfile";
import { describe, expect, it } from "vitest";
import { codeSourceLine, defaultClientAdapter } from "../src/adapters/defaults.js";

const editorSourceLine = (fence: number, total: number, rendered: number, i: number) => codeSourceLine(defaultClientAdapter, fence, total, rendered, i);
import rehypePrSourceTags from "../src/markdown/rehype-source-tags.js";
import rehypePrSourceTagsPost from "../src/markdown/rehype-source-tags-post.js";

const dir = path.dirname(fileURLToPath(import.meta.url));
const fx = (n: string) => path.join(dir, "../src/markdown/fixtures", n);
const ROOT = path.resolve(dir, "..");

function all(n: any, out: any[] = []): any[] {
  if (n.type === "element" || n.type === "mdxJsxFlowElement") out.push(n);
  (n.children ?? []).forEach((c: any) => all(c, out));
  return out;
}
const cls = (n: any): string[] => [].concat(n.properties?.className ?? []);
const tagged = (tree: any, tag: string) => all(tree).filter((n) => n.tagName === tag);
const lines = (n: any) => n.properties?.["data-pr-lines"];
const ecRoots = (tree: any) => all(tree).filter((n) => n.tagName === "div" && cls(n).includes("expressive-code"));
const text = (n: any): string => (n.type === "text" ? n.value : (n.children ?? []).map(text).join(""));

async function runMd(file: string, src = readFileSync(fx(file), "utf8"), warn = () => {}) {
  const vfile = new VFile({ path: fx(file), value: src });
  const p: any = unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkRehype)
    .use(rehypePrSourceTags as any, { root: ROOT })
    .use(rehypeExpressiveCode as any, {})
    .use(rehypePrSourceTagsPost as any, { warn });
  return p.run(p.parse(vfile), vfile);
}

async function runMdx(file: string) {
  const vfile = new VFile({ path: path.join(ROOT, "src/content/docs", file), value: readFileSync(fx(file), "utf8") });
  let captured: any;
  const capture = () => (tree: any) => {
    captured = tree;
  };
  const p: any = createProcessor({
    rehypePlugins: [[rehypePrSourceTags, { root: ROOT }], rehypeExpressiveCode, rehypePrSourceTagsPost, capture] as any,
  });
  await p.run(p.parse(vfile), vfile);
  return captured;
}

describe("source tagging (md)", () => {
  it("tags headings, quote, repo-relative src", async () => {
    const t = await runMd("basic.md");
    const h = tagged(t, "h2")[0];
    expect(lines(h)).toBe("5-5");
    expect(h.properties["data-pr-heading-line"]).toBe("5");
    expect(h.properties["data-pr-src"]).toBe("src/markdown/fixtures/basic.md");
    expect(lines(tagged(t, "blockquote")[0])).toBe("31-32");
  });

  it("tags every table row 1:1", async () => {
    const t = await runMd("basic.md");
    expect(lines(tagged(t, "table")[0])).toBe("7-10");
    expect(tagged(t, "tr").map(lines)).toEqual(["7-7", "9-9", "10-10"]);
  });

  it("CRLF source: code blocks keep the same first line and line count (no stray \\r)", async () => {
    const lf = readFileSync(fx("basic.md"), "utf8").replace(/\r\n/g, "\n");
    const t = await runMd("basic.md", lf.replace(/\n/g, "\r\n"));
    const r = ecRoots(t)[0];
    expect(lines(r)).toBe("12-16");
    expect(r.properties["data-pr-code-lines"]).toBe("3");
    expect(r.properties["data-pr-first"]).toBe("// Program.cs");
  });

  it("EC block with filename title comment: t = 1", async () => {
    const t = await runMd("basic.md");
    const r = ecRoots(t)[0];
    expect(lines(r)).toBe("12-16");
    expect(r.properties["data-pr-code-lines"]).toBe("3");
    expect(r.properties["data-pr-first"]).toBe("// Program.cs");
    const rendered = all(r).filter((n) => cls(n).includes("ec-line"));
    expect(rendered).toHaveLength(2);
    // first rendered line `var a = 1;` is source line 14
    expect(editorSourceLine(12, 3, rendered.length, 0)).toBe(14);
    expect(text(rendered[0])).toContain("var a = 1;");
  });

  it("collapse meta keeps 1:1 numbering", async () => {
    const t = await runMd("basic.md");
    const r = ecRoots(t)[1];
    expect(lines(r)).toBe("18-23");
    expect(r.properties["data-pr-code-lines"]).toBe("4");
    expect(all(r).filter((n) => cls(n).includes("ec-line"))).toHaveLength(4);
  });

  it("ins/del meta keeps 1:1 numbering", async () => {
    const t = await runMd("basic.md");
    const r = ecRoots(t)[2];
    expect(lines(r)).toBe("25-29");
    const ls = all(r).filter((n) => cls(n).includes("ec-line"));
    expect(ls).toHaveLength(3);
    expect(cls(ls[1])).toContain("ins");
    expect(cls(ls[2])).toContain("del");
    expect(editorSourceLine(25, 3, 3, 2)).toBe(28);
  });

  it("accounts for frontmatter stripped before parsing", async () => {
    const whole = readFileSync(fx("frontmatter.md"), "utf8");
    const body = whole.slice(whole.indexOf("---", 3) + 4); // what Astro hands to the parser
    const t = await runMd("frontmatter.md", body);
    expect(lines(tagged(t, "p")[0])).toBe("5-5");
    expect(lines(tagged(t, "h2")[0])).toBe("7-7");
  });

  it("never wraps: no data-pr attrs on pre, no wrapper divs", async () => {
    const t = await runMd("basic.md");
    expect(all(t).some((n) => n.properties?.["data-pr-kind"])).toBe(false);
    expect(all(t).filter((n) => n.tagName === "pre").every((n) => !n.properties?.["data-pr-src"])).toBe(true);
  });

  it("count mismatch leaves code untagged and warns once", async () => {
    const warns: string[] = [];
    const vfile = new VFile({ path: path.join(ROOT, "x.md"), value: "```js\na\n```\n" });
    const p: any = unified()
      .use(remarkParse)
      .use(remarkRehype)
      .use(rehypePrSourceTags as any, { root: ROOT })
      .use(() => (tree: any) => {
        // simulate EC producing an extra root
        const ec = () => ({ type: "element", tagName: "div", properties: { className: ["expressive-code"] }, children: [] });
        tree.children.push(ec(), ec());
      })
      .use(rehypePrSourceTagsPost as any, { warn: (m: string) => warns.push(m) });
    const t = await p.run(p.parse(vfile), vfile);
    expect(warns).toHaveLength(1);
    expect(ecRoots(t).every((r) => !r.properties["data-pr-lines"])).toBe(true);
  });
});

describe("source tagging (mdx)", () => {
  it("tags Version and Tabs children individually, no markers", async () => {
    const t = await runMdx("components.mdx");
    const ps = tagged(t, "p");
    const byText = (s: string) => ps.find((p) => text(p).includes(s));
    expect(lines(byText("Intro."))).toBe("1-1");
    expect(lines(byText("Inside version."))).toBe("5-5");
    expect(lines(byText("Tab one text."))).toBe("12-12");
    expect(all(t).filter((n) => n.type === "mdxJsxFlowElement").every((n) => !n.attributes?.some((a: any) => String(a.name).startsWith("data-pr")))).toBe(true);
    expect(lines(ecRoots(t)[0])).toBe("17-19");
  });
});
