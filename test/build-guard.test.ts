import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scanDir, scanHtml } from "../scripts/check-no-pr-review.mjs";

const SCRIPT = join(import.meta.dirname, "../scripts/check-no-pr-review.mjs");
const mk = (files: Record<string, string>) => {
  const dir = mkdtempSync(join(tmpdir(), "prr-guard-"));
  for (const [f, c] of Object.entries(files)) {
    mkdirSync(join(dir, f, ".."), { recursive: true });
    writeFileSync(join(dir, f), c);
  }
  return dir;
};
const cli = (dir: string) => {
  try {
    return { code: 0, out: execFileSync("node", [SCRIPT, dir], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
  } catch (e: any) {
    return { code: e.status as number, out: String(e.stderr) };
  }
};

// Spawns processes; Windows spawns are slow. Generous but bounded.
describe("build guard", { timeout: 20_000 }, () => {
  it("fails on tagged HTML and on a JS bundle with __PR_REVIEW__, naming files and matches", () => {
    const dir = mk({
      "index.html": '<html><body><p data-pr-src="astro/x.md" data-pr-lines="3-4">hi</p></body></html>',
      "_astro/page.abc.js": 'window.__PR_REVIEW__={secret:"x"};fetch("/__pr-review/state")',
    });
    const r = cli(dir);
    expect(r.code).toBe(1);
    expect(r.out).toContain("index.html");
    expect(r.out).toContain("data-pr-src");
    expect(r.out).toContain("_astro/page.abc.js");
    expect(r.out).toContain("__PR_REVIEW__");
  });
  it("catches each tag attribute, module paths, inline scripts and CSS", () => {
    for (const a of ["data-pr-src", "data-pr-lines", "data-pr-heading-line", "data-pr-code-lines", "data-pr-first"]) {
      expect(scanHtml(`<div ${a}="1"></div>`), a).toHaveLength(1);
    }
    expect(scanHtml('<script type="module" src="/src/plugins/pr-review/client/main.ts"></script>')).toHaveLength(1);
    expect(scanHtml("<script>window.__PR_REVIEW__=1</script>")).toHaveLength(1);
    expect(scanDir(mk({ "a.css": "/* plugins/pr-review/client/styles.css */" }))).toHaveLength(1);
    expect(scanDir(mk({ "a.mjs": 'import "/@fs/x/plugins/pr-review/index.ts"' }))).toHaveLength(1);
  });
  it("passes a clean build, including page prose that merely mentions the words", () => {
    const dir = mk({
      "index.html": '<html><head><script>var a=1</script></head><body><p>Use data-pr-src and /__pr-review and plugins/pr-review in prose</p><pre data-code="x"></pre></body></html>',
      "_astro/app.js": 'console.log("hello")',
      "style.css": "body{color:red}",
      "img.png": "data-pr-src __PR_REVIEW__",
    });
    expect(scanDir(dir)).toEqual([]);
    const r = cli(dir);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^OK/);
  });
  it("scans .json and .map files too", () => {
    const map = mk({ "_astro/app.js.map": '{"version":3,"sources":["../../src/plugins/pr-review/client/main.ts"]}' });
    expect(scanDir(map)).toEqual([{ file: "_astro/app.js.map", matches: ["plugins/pr-review"] }]);
    expect(cli(map).code).toBe(1);
    expect(scanDir(mk({ "manifest.json": '{"entry":"/__pr-review/x"}' }))).toHaveLength(1);
    expect(scanDir(mk({ "sourcemap.map": '{"mappings":"AAAA"}', "data.json": '{"a":1}' }))).toEqual([]);
  });
  it("usage error for a missing directory", () => {
    expect(cli("/nonexistent/dir").code).toBe(2);
  });
});
