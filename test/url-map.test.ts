import { describe, expect, it } from "vitest";
import { frontmatterSlug, isPagePath, slugForPath, urlForPath } from "../src/shared/url-map.js";

const P = "src/content/docs/";
describe("url-map", () => {
  it("strips .md/.mdx and maps index to the directory", () => {
    expect(urlForPath(`${P}guides/ui/logout/index.md`, { prefix: P })).toBe("/guides/ui/logout/");
    expect(urlForPath(`${P}guides/identity/passwords.mdx`, { prefix: P })).toBe("/guides/identity/passwords/");
    expect(urlForPath(`${P}index.mdx`, { prefix: P })).toBe("/");
    expect(urlForPath(`${P}404.md`, { prefix: P })).toBe("/404/");
  });
  it("applies github-slugger per segment (dots dropped, lowercase, spaces to dashes)", () => {
    expect(slugForPath(`${P}Guide Book/v7.4 Notes/Foo_Bar.md`, { prefix: P })).toBe("guide-book/v74-notes/foo_bar");
    expect(urlForPath(`${P}api/v4.0/index.mdx`, { prefix: P })).toBe("/api/v40/");
  });
  it("honours a frontmatter slug", () => {
    expect(urlForPath(`${P}a/b.md`, { prefix: P, frontmatterSlug: "/custom/path/" })).toBe("/custom/path/");
    expect(frontmatterSlug("---\ntitle: x\nslug: \"foo/bar\"\n---\nbody")).toBe("foo/bar");
    expect(frontmatterSlug("no frontmatter\nslug: x")).toBeUndefined();
  });
  it("non-pages, underscore files and other dirs are not pages", () => {
    expect(isPagePath(`${P}a/_partial.mdx`, P)).toBe(false);
    expect(isPagePath(`${P}a/img.png`, P)).toBe(false);
    expect(isPagePath("src/components/X.astro", P)).toBe(false);
    expect(urlForPath(`${P}a/img.png`, { prefix: P })).toBeUndefined();
  });
  it("custom prefix", () => {
    expect(urlForPath("docs/x/index.md", { prefix: "docs/" })).toBe("/x/");
  });
});
