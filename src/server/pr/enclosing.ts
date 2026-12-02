import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { HttpError } from "../errors.js";
import { frontmatterLines } from "./sections.js";

export interface Enclosing {
  start: number;
  end: number;
  kind: "jsx" | "block";
  name?: string;
}

/** Blank out frontmatter (keeping line count) so mdast positions stay equal to source lines. */
function blankFrontmatter(source: string): string {
  const lines = source.split("\n");
  const n = frontmatterLines(lines.map((l) => l.replace(/\r$/, "")));
  for (let i = 0; i < n; i++) lines[i] = "";
  return lines.join("\n");
}

const require_ = createRequire(import.meta.url);
// Native import: this module is executed by Vite's module runner inside the dev server, whose runner can already be
// closed when a request arrives, so lazy `import()` calls must bypass it.
const nativeImport = new Function("u", "return import(u)") as (u: string) => Promise<any>;
const load = async (spec: string) => {
  try {
    return await nativeImport(pathToFileURL(require_.resolve(spec)).href);
  } catch {
    return import(/* @vite-ignore */ spec); // e.g. inside vitest's vm context
  }
};

async function parse(path: string, source: string): Promise<any> {
  const text = blankFrontmatter(source);
  try {
    if (/\.mdx$/i.test(path)) {
      const { createProcessor } = await load("@mdx-js/mdx");
      return createProcessor({ format: "mdx" }).parse(text);
    }
    const [{ unified }, { default: remarkParse }, { default: remarkGfm }] = await Promise.all([load("unified"), load("remark-parse"), load("remark-gfm")]);
    return unified().use(remarkParse).use(remarkGfm).parse(text);
  } catch (e) {
    throw new HttpError(422, `Cannot parse ${path}: ${(e as Error).message}`);
  }
}

const contains = (n: any, line: number) => n.position && n.position.start.line <= line && line <= n.position.end.line;

/** Innermost MDX JSX flow element containing `line`, else the top-level block containing it. */
export async function findEnclosing(path: string, source: string, line: number): Promise<Enclosing> {
  const tree = await parse(path, source);
  let jsx: any = null;
  const walk = (n: any) => {
    for (const c of n.children ?? []) {
      if (!contains(c, line)) continue;
      if (c.type === "mdxJsxFlowElement") jsx = c;
      walk(c);
    }
  };
  walk(tree);
  if (jsx) return { start: jsx.position.start.line, end: jsx.position.end.line, kind: "jsx", name: jsx.name ?? undefined };
  const block = (tree.children ?? []).find((c: any) => contains(c, line));
  if (!block) throw new HttpError(422, `Line ${line} is not inside a block (blank line or frontmatter)`);
  return { start: block.position.start.line, end: block.position.end.line, kind: "block" };
}
