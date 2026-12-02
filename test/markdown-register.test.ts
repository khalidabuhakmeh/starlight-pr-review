import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createProcessor } from "@mdx-js/mdx";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";
import { VFile } from "vfile";
import { describe, expect, it } from "vitest";
import { detectProcessor, registerSourceTagging, registerSourceTaggingPost } from "../src/markdown/register.js";

const logger = () => {
  const warns: string[] = [];
  return { warns, warn: (m: string) => void warns.push(m), debug: () => {} };
};
const ecLike = () => {};
const run = (list: any[]) => list.map((p) => (Array.isArray(p) ? p[0] : p).name);

describe("processor detection", () => {
  it("duck-types satteri, unified and unknown", () => {
    expect(detectProcessor({ name: "x", options: { hastPlugins: [] } })).toBe("satteri");
    expect(detectProcessor({ options: { rehypePlugins: [] } })).toBe("unified");
    expect(detectProcessor({ options: {} })).toBe("unknown");
    expect(detectProcessor(undefined)).toBe("unknown");
  });

  it("unknown processors warn once and are left alone", () => {
    const l = logger();
    expect(registerSourceTagging({ name: "weird", options: {} }, l)).toBe(false);
    expect(registerSourceTaggingPost({ name: "weird", options: {} }, l)).toBe(false);
    expect(l.warns).toHaveLength(1);
  });
});

describe("registration timing", () => {
  it("unified: pre first at setup, post after an EC-like plugin added later", () => {
    const p: any = { options: { rehypePlugins: [] } };
    const l = logger();
    registerSourceTagging(p, l); // our integration listed before starlight()
    p.options.rehypePlugins.push(ecLike); // starlight's EC arrives afterwards
    registerSourceTaggingPost(p, l);
    const n = run(p.options.rehypePlugins);
    expect(n[0]).toBe("rehypePrSourceTags");
    expect(n.indexOf("rehypePrSourceTagsPost")).toBeGreaterThan(n.indexOf("ecLike"));
  });

  it("satteri: pre first at setup, post after an EC-like plugin added later", () => {
    const p: any = { options: { hastPlugins: [] } };
    const l = logger();
    registerSourceTagging(p, l);
    const ec = () => ({ name: "ec" });
    p.options.hastPlugins.push(ec);
    registerSourceTaggingPost(p, l);
    const list = p.options.hastPlugins;
    expect(list).toHaveLength(3);
    expect(list[0]().name).toBe("pr-review-tags");
    expect(list[1]).toBe(ec);
    expect(list[2]().name).toBe("pr-review-tags-post");
  });
});

// Parity against the real satteri when it resolves.
let satteri: any;
try {
  satteri = await import("satteri");
} catch {
  satteri = undefined;
}

const MD = [
  "---",
  "title: T",
  "---",
  "",
  "# Title",
  "",
  "Intro paragraph.",
  "",
  "- one",
  "- two",
  "",
  "> quote",
  "",
  "```js",
  "// app.js",
  "const a = 1;",
  "```",
  "",
].join("\n");

function collect(tree: any, out: string[] = []): string[] {
  if (tree.type === "element") {
    const pr = Object.entries(tree.properties ?? {})
      .filter(([k]) => k.startsWith("data-pr-"))
      .sort()
      .map(([k, v]) => `${k}=${v}`);
    if (pr.length) out.push(`${tree.tagName}[${pr.join(",")}]`);
  }
  (tree.children ?? []).forEach((c: any) => collect(c, out));
  return out;
}

const ecPlugin = () => (tree: any) => {
  // EC-like: replace each pre with div.expressive-code
  const walk = (n: any) => {
    (n.children ?? []).forEach((c: any, i: number) => {
      if (c.type === "element" && c.tagName === "pre")
        n.children[i] = { type: "element", tagName: "div", properties: { className: ["expressive-code"] }, children: [] };
      else walk(c);
    });
  };
  walk(tree);
};

describe.skipIf(!satteri)("parity unified vs satteri (skipped only if `satteri` does not resolve)", () => {
  it("emits identical data-pr-* tags", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "prr-md-"));
    const file = path.join(dir, "doc.md");
    writeFileSync(file, MD);
    const { default: pre } = await import("../src/markdown/rehype-source-tags.js");
    const { default: post } = await import("../src/markdown/rehype-source-tags-post.js");
    const { satteriPrSourceTags, satteriPrSourceTagsPost } = await import("../src/markdown/satteri-source-tags.js");

    // unified: body without frontmatter, like Astro
    const body = MD.split("---\n")[2];
    const vfile = new VFile({ path: file, value: body });
    const u: any = unified()
      .use(remarkParse)
      .use(remarkGfm)
      .use(remarkRehype)
      .use(pre as any, { root: dir })
      .use(ecPlugin as any)
      .use(post as any, {});
    const utags = collect(await u.run(u.parse(vfile), vfile));

    const satEc = () => ({
      name: "ec",
      element: {
        filter: ["pre"],
        visit(node: any, ctx: any) {
          ctx.replaceNode(node, { type: "element", tagName: "div", properties: { className: ["expressive-code"] }, children: [] });
        },
      },
    });
    const html: string = (
      await satteri.markdownToHtml(body, {
        fileURL: pathToFileURL(file),
        hastPlugins: [() => satteriPrSourceTags({ root: dir }), satEc, () => satteriPrSourceTagsPost()],
      })
    ).html;
    const stags = [...html.matchAll(/<(\w+)([^>]*data-pr-[^>]*)>/g)].map((m) => {
      const attrs = [...m[2].matchAll(/(data-pr-[\w-]+)="([^"]*)"/g)].map((a) => `${a[1]}=${a[2]}`).sort();
      return `${m[1]}[${attrs.join(",")}]`;
    });
    expect(utags.length).toBeGreaterThan(4);
    expect(stags).toEqual(utags);
    expect(stags.some((t) => t.startsWith("div[") && t.includes("data-pr-first=// app.js"))).toBe(true);
  });
});

describe("mdx inherits the processor plugins", () => {
  it("tags via rehypePlugins in .mdx", async () => {
    const { default: pre } = await import("../src/markdown/rehype-source-tags.js");
    const dir = mkdtempSync(path.join(tmpdir(), "prr-mdx-"));
    const file = path.join(dir, "a.mdx");
    const src = "# Hi\n\nPara.\n";
    writeFileSync(file, src);
    let tree: any;
    const p: any = createProcessor({
      rehypePlugins: [[pre, { root: dir }], () => (t: any) => void (tree = t)] as any,
    });
    const vfile = new VFile({ path: file, value: src });
    await p.run(p.parse(vfile), vfile);
    expect(collect(tree).some((t) => t.startsWith("p[") && t.includes("data-pr-lines=3-3") && t.includes("data-pr-src=a.mdx"))).toBe(true);
  });
});

describe("non-git directory", () => {
  it("never throws; tags relative to cwd fallback", async () => {
    const { repoRoot } = await import("../src/markdown/rehype-source-tags.js");
    expect(() => repoRoot()).not.toThrow();
    const { default: pre } = await import("../src/markdown/rehype-source-tags.js");
    const dir = mkdtempSync(path.join(tmpdir(), "prr-nogit-"));
    const file = path.join(dir, "a.md");
    writeFileSync(file, "Para.\n");
    const warns: string[] = [];
    const vfile = new VFile({ path: file, value: "Para.\n" });
    const u: any = unified().use(remarkParse).use(remarkRehype).use(pre as any, { warn: (m: string) => warns.push(m) });
    await expect(u.run(u.parse(vfile), vfile)).resolves.toBeDefined();
    expect(warns.length).toBeLessThanOrEqual(1);
  });

  it("a throwing plugin body warns once and leaves content untagged", async () => {
    const { default: pre } = await import("../src/markdown/rehype-source-tags.js");
    const warns: string[] = [];
    const t = (pre as any)({ warn: (m: string) => warns.push(m) });
    const bad = { type: "root", get children(): any[] { throw new Error("boom"); } };
    expect(() => t(bad, { path: "/x/a.md", value: "" })).not.toThrow();
    expect(() => t(bad, { path: "/x/a.md", value: "" })).not.toThrow();
    expect(warns).toHaveLength(1);
  });
});
