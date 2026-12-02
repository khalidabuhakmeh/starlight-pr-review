import { describe, expect, it } from "vitest";
import { buildSummary } from "../src/shared/summary.js";

const D = "src/content/docs/";
const files = [{ path: `${D}a/one.md` }, { path: `${D}b/two.mdx` }, { path: "astro/package.json" }];

describe("buildSummary", () => {
  it("counts comments per page in PR file order, with a total", () => {
    const s = buildSummary(
      [
        { path: `${D}b/two.mdx`, kind: "line" },
        { path: `${D}a/one.md`, kind: "line" },
        { path: `${D}b/two.mdx`, kind: "file" },
        { path: `${D}b/two.mdx`, kind: "line" },
      ],
      files,
      { contentPrefix: D },
    );
    expect(s).toBe("4 comments on 2 pages.\n\n- `a/one.md`: 1 comment\n- `b/two.mdx`: 3 comments (2 inline, 1 file-level)");
  });
  it("singular and empty", () => {
    expect(buildSummary([{ path: "astro/package.json", kind: "line" }], files)).toBe("1 comment on 1 page.\n\n- `astro/package.json`: 1 comment");
    expect(buildSummary([], files)).toBe("No inline comments.");
  });
  it("renders the optional P2/P3 slots only when filled", () => {
    const s = buildSummary([], files, { contentPrefix: D, viewed: [`${D}a/one.md`], notesUrl: "https://example.test/n" });
    expect(s).toContain("Viewed: `a/one.md`");
    expect(s).toContain("Notes: https://example.test/n");
    expect(buildSummary([], files)).not.toMatch(/Viewed|Notes/);
  });
});

describe("backticks in automatic strings", () => {
  it("a path containing backticks renders as valid inline code", async () => {
    const { buildSummary } = await import("../src/shared/summary.js");
    const p = "src/content/docs/we`ird.md";
    const t = buildSummary([{ path: p, kind: "line" }], [{ path: p }], { contentPrefix: D, viewed: [p] });
    expect(t).toContain("- ``we`ird.md``: 1 comment");
    expect(t).toContain("Viewed: ``we`ird.md``");
  });
});
