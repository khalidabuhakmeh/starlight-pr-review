import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { createMatcher, hashEntry } from "../scripts/lib/neutral.mjs";
import { scanTree } from "../scripts/check-neutral.mjs";

// Synthetic terms, hashed at test time.
const m = createMatcher([hashEntry("zorbquil"), hashEntry("flim-flam")]);

describe("neutral matcher", () => {
  it("is case-insensitive", () => {
    expect(m.test("ZorbQuil")).toBe(true);
    expect(m.test("ZORBQUIL")).toBe(true);
  });
  it("matches inside camelCase and concatenated tokens", () => {
    expect(m.test("myZorbQuilClient")).toBe(true);
    expect(m.test("xxzorbquilyy")).toBe(true);
    expect(m.test("flimflamCache")).toBe(true);
  });
  it("matches dotted, hyphenated, underscored and URL forms", () => {
    expect(m.test("com.zorbquil.docs")).toBe(true);
    expect(m.test("zorb-quil")).toBe(true);
    expect(m.test("zorb_quil")).toBe(true);
    expect(m.test("flim_flam")).toBe(true);
    expect(m.test("flim.flam")).toBe(true);
    expect(m.test("https://docs.zorbquil.example/page")).toBe(true);
    expect(m.test("--flim-flam-x")).toBe(true);
  });
  it("matches paths", () => {
    expect(m.test("src/zorbquil/index.ts")).toBe(true);
    expect(m.matchTokens("a/b/flim-flam.md").length).toBe(1);
  });
  it("does not match near-misses", () => {
    expect(m.test("zorbqui")).toBe(false);
    expect(m.test("zorb quil")).toBe(false);
    expect(m.test("zorb/quil")).toBe(false);
    expect(m.test("flim flam")).toBe(false);
    expect(m.test("zorbquxl")).toBe(false);
    expect(m.test("")).toBe(false);
  });
  it("reports line numbers", () => {
    expect(m.scanText("clean line here\nsome zorbquil here\nclean")).toEqual([
      { line: 2, tokens: ["zorbquil"] },
    ]);
  });
  it("does not throw on binary input", () => {
    const bin = Buffer.from(Array.from({ length: 5000 }, (_, i) => (i * 37) % 256)).toString("latin1");
    expect(() => m.scanText(bin)).not.toThrow();
    expect(() => m.scanText("\0\0zorbquil\0\xff\xfe")).not.toThrow();
  });
});

function inGitWorkTree(): boolean {
  try {
    return execFileSync("git", ["rev-parse", "--is-inside-work-tree"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() === "true";
  } catch {
    return false;
  }
}

describe("repository neutrality", () => {
  const run = inGitWorkTree() ? it : it.skip;
  run("has no site-specific terms in tracked paths or contents (skipped when not inside a git work tree)", () => {
    const hits = scanTree() as Array<{ kind: string; path: string; line?: number; tokens: string[] }>;
    const list = hits.map((h) => `${h.kind} ${h.path}${h.line ? `:${h.line}` : ""} [${h.tokens.join(",")}]`);
    expect(list, `${list.length} neutrality hit(s):\n${list.join("\n")}`).toEqual([]);
  }, 30_000); // scans every tracked file via git; slow on Windows, but bounded
});
