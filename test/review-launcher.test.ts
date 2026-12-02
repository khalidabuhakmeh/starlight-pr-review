import { describe, expect, it } from "vitest";
import { itLink, symlinkDir } from "./helpers/symlink.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as L from "../src/cli/lib.mjs";

/** parseArgs returns a union ({ ...flags } | { error }); the tests read fields from either shape. */
const parse = (args: string[]) => L.parseArgs(args) as Record<string, unknown>;

describe("parseArgs", () => {
  it("parses pr and flags", () => {
    expect(parse(["12", "--dry-run", "--print-only", "--port", "4406", "--ignore-lock"])).toMatchObject({ pr: "12", dryRun: true, printOnly: true, port: 4406, ignoreLock: true });
    expect(parse(["--clean", "7"])).toMatchObject({ pr: "7", clean: true });
    expect(parse(["--refresh", "7"])).toMatchObject({ refresh: true });
    expect(parse(["--help"]).help).toBe(true);
  });
  it.each(["abc", "", "1;rm", "-1", "1 2"])("rejects %j", (bad) => {
    expect(parse([bad]).error).toBeTruthy();
  });
  it("the PR number is optional: none means detect from the checkout", () => {
    expect(parse([])).toMatchObject({ pr: null });
    expect(parse([]).error).toBeUndefined();
    expect(parse(["--dry-run", "--port", "4415", "--repo", "a/b", "--site", "docs"])).toMatchObject({ pr: null, dryRun: true, port: 4415 });
    expect(parse(["--clean"]).error).toMatch(/needs a PR number/);
    expect(parse(["1", "2"]).error).toMatch(/at most one/);
  });
  it("rejects extra, unknown, bad port and removed overlay flag", () => {
    expect(parse(["1", "2"]).error).toBeTruthy();
    expect(parse(["1", "--nope"]).error).toBeTruthy();
    expect(parse(["1", "--overlay-from=head"]).error).toMatch(/Unknown flag/);
    expect(parse(["1", "--port", "99999"]).error).toBeTruthy();
  });
});

describe("parseRepo", () => {
  it.each([
    ["git@github.com:acme/docs-site.git"],
    ["https://github.com/acme/docs-site.git"],
    ["https://github.com/acme/docs-site"],
    ["ssh://git@github.com/acme/docs-site.git"],
    ["acme/docs-site"],
  ])("parses %s", (u) => {
    expect(L.parseRepo(u)).toEqual({ owner: "acme", repo: "docs-site" });
  });
  it("rejects junk", () => {
    expect(L.parseRepo("")).toBeNull();
    expect(L.parseRepo("nonsense")).toBeNull();
    expect(L.parseRepo("a/b;rm")).toBeNull();
    expect(L.parseRepo("../x")).toBeNull();
  });
});

describe("paths", () => {
  it("builds worktree path, ref, refspec", () => {
    expect(L.worktreePath("/c", "o", "r", "5")).toBe(path.join("/c", "o-r-pr-5"));
    expect(L.prRef("o", "r", "5")).toBe("refs/pr-review/o-r/pr-5");
    expect(L.fetchRefspec("o", "r", "5")).toBe("+pull/5/head:refs/pr-review/o-r/pr-5");
    expect(L.fetchUrl("o", "r")).toBe("https://github.com/o/r.git");
  });
  it("confines to cacheDir", () => {
    expect(L.isInside("/c", "/c/o-r-pr-5")).toBe(true);
    expect(L.isInside("/c", "/c")).toBe(false);
    expect(L.isInside("/c", "/c/../etc")).toBe(false);
    expect(L.isInside("/c", "/cx/a")).toBe(false);
    expect(() => L.assertInside("/c", "/tmp/x")).toThrow(/outside/);
  });
  it("siteError treats backslashes as separators on Windows only, still refusing absolute, drive, UNC and ..", () => {
    const orig = Object.getOwnPropertyDescriptor(process, "platform")!;
    const as = (p: string) => Object.defineProperty(process, "platform", { ...orig, value: p });
    try {
      as("win32");
      expect(L.siteError("docs\\site")).toBeNull();
      expect(L.normalizeSite("docs\\site")).toBe("docs/site");
      expect(L.siteError("C:\\x")).toMatch(/relative/);
      expect(L.siteError("\\\\host\\share")).toMatch(/relative/);
      expect(L.siteError("a\\..\\b")).toMatch(/\.\./);
      as("linux");
      expect(L.siteError("docs\\site")).toMatch(/forbidden/);
    } finally {
      Object.defineProperty(process, "platform", orig);
    }
  });
  it("cacheDir honors env", () => {
    expect(L.cacheDir({ PR_REVIEW_CACHE: "/x/y" })).toBe(path.resolve("/x/y"));
    expect(L.cacheDir({})).toMatch(/\.cache[\\/]pr-review$/);
  });
});

describe("review config + install decision", () => {
  it("config appends prReview and keeps integrations", () => {
    const s = L.reviewConfigSource();
    expect(s).toContain('from "./astro.config.mjs"');
    expect(s).toContain("...(config.integrations ?? []), prReview({ yieldToSite: true })");
    expect(s).toContain('import prReview from "file:///integration/index.ts";');
    expect(s).not.toContain("src/plugins");
  });
  it.each(L.SITE_CONFIG_NAMES)("config imports the site's actual file name: %s", (name) => {
    expect(L.reviewConfigSource(name)).toContain(`import base from "./${name}";`);
  });
  it("config refuses a file name that is not an astro config", () => {
    expect(() => L.reviewConfigSource('x";process.exit(1);//')).toThrow(/Unsupported/);
  });
  it("needsInstall", () => {
    expect(L.needsInstall({ nodeModulesExists: false, storedHash: "a", currentHash: "a" })).toBe(true);
    expect(L.needsInstall({ nodeModulesExists: true, storedHash: undefined, currentHash: "a" })).toBe(true);
    expect(L.needsInstall({ nodeModulesExists: true, storedHash: "a", currentHash: "b" })).toBe(true);
    expect(L.needsInstall({ nodeModulesExists: true, storedHash: "a", currentHash: "a" })).toBe(false);
  });
});

describe("--repo / --site parsing", () => {
  it("defaults to no repo and no site (no origin default)", () => {
    expect(parse(["1"])).toMatchObject({ repo: null, site: null });
  });
  it("parses --repo in both forms", () => {
    expect(parse(["1", "--repo", "acme/docs-site"]).repo).toEqual({ owner: "acme", repo: "docs-site" });
    expect(parse(["--repo=acme/docs-site", "1"]).repo).toEqual({ owner: "acme", repo: "docs-site" });
  });
  it.each(["", "nonsense", "a/b;rm", "../x"])("rejects --repo %j", (bad) => {
    expect(parse(["1", `--repo=${bad}`]).error).toBeTruthy();
  });
  it("--repo needs a value", () => {
    expect(parse(["1", "--repo"]).error).toMatch(/needs a value/);
    expect(parse(["1", "--repo", "--dry-run"]).error).toMatch(/needs a value/);
  });
  it("parses and normalizes --site", () => {
    expect(parse(["1", "--site", "docs/site"]).site).toBe("docs/site");
    expect(parse(["1", "--site=./docs//site/"]).site).toBe("docs/site");
    expect(parse(["1", "--site", "."]).site).toBe(".");
  });
  it.each(["/etc", "/abs/dir", "..", "../x", "a/../../x", "a/..", "C:\\x", ...(process.platform === "win32" ? [] : ["a\\b"]) /* a valid separator on Windows */, ""])("rejects --site %j", (bad) => {
    expect(parse(["1", `--site=${bad}`]).error).toBeTruthy();
  });
  it("--site needs a value", () => {
    expect(parse(["1", "--site"]).error).toMatch(/needs a value/);
  });
});

describe("site validation and detection", () => {
  const mk = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "prr-site-")));
  const touch = (root: string, rel: string) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), "export default {};\n"); };

  itLink("validateSite accepts '.', nested, and rejects missing, files and symlinks at any level", () => {
    const root = mk();
    const outside = mk();
    touch(root, "docs/site/astro.config.mjs");
    fs.writeFileSync(path.join(root, "afile"), "");
    expect(L.validateSite(root, ".")).toBe(".");
    expect(L.validateSite(root, "docs/site")).toBe("docs/site");
    expect(() => L.validateSite(root, "nope")).toThrow(/does not exist/);
    expect(() => L.validateSite(root, "afile")).toThrow(/not a directory/);
    expect(() => L.validateSite(root, "../x")).toThrow(/\.\./);
    expect(() => L.validateSite(root, outside)).toThrow(/relative/);
    symlinkDir(outside, path.join(root, "link"));
    expect(() => L.validateSite(root, "link")).toThrow(/symlink/);
    fs.mkdirSync(path.join(outside, "inner"));
    expect(() => L.validateSite(root, "link/inner")).toThrow(/symlink/);
    fs.mkdirSync(path.join(root, "real"));
    symlinkDir(outside, path.join(root, "real/sub"));
    expect(() => L.validateSite(root, "real/sub")).toThrow(/symlink/);
  });

  it.each(L.SITE_CONFIG_NAMES)("detects %s at the repo root", (name) => {
    const root = mk();
    touch(root, name);
    expect(L.detectSite(root, root)).toEqual({ site: ".", configFile: name });
  });
  it("prefers the cwd over the root, and the root over a subdirectory", () => {
    const root = mk();
    touch(root, "astro.config.mjs");
    touch(root, "site/astro.config.ts");
    touch(root, "other/astro.config.mjs");
    expect(L.detectSite(root, path.join(root, "site"))).toEqual({ site: "site", configFile: "astro.config.ts" });
    expect(L.detectSite(root, root)).toEqual({ site: ".", configFile: "astro.config.mjs" });
    expect(L.detectSite(root, path.join(root, "other", "..", "other"))).toEqual({ site: "other", configFile: "astro.config.mjs" });
  });
  it("falls through a cwd without a config to the root", () => {
    const root = mk();
    touch(root, "astro.config.mjs");
    fs.mkdirSync(path.join(root, "empty"));
    expect(L.detectSite(root, path.join(root, "empty")).site).toBe(".");
  });
  it("uses exactly one first-level subdirectory", () => {
    const root = mk();
    touch(root, "docs/astro.config.mjs");
    fs.mkdirSync(path.join(root, "src"));
    touch(root, "node_modules/x/astro.config.mjs");
    touch(root, ".hidden/astro.config.mjs");
    expect(L.detectSite(root, root)).toEqual({ site: "docs", configFile: "astro.config.mjs" });
  });
  it("asks for --site when there are none or several, and does not look deeper than one level", () => {
    const none = mk();
    touch(none, "a/b/astro.config.mjs");
    expect(() => L.detectSite(none, none)).toThrow(/--site/);
    const many = mk();
    touch(many, "a/astro.config.mjs");
    touch(many, "b/astro.config.mjs");
    expect(() => L.detectSite(many, many)).toThrow(/--site/);
  });
  itLink("ignores a symlinked subdirectory and a cwd outside the repo", () => {
    const root = mk();
    const outside = mk();
    touch(outside, "astro.config.mjs");
    symlinkDir(outside, path.join(root, "linked"));
    expect(() => L.detectSite(root, root)).toThrow(/--site/);
    expect(() => L.detectSite(root, outside)).toThrow(/--site/);
  });
});

describe("integrationUrl", () => {
  it("points at this package, as a file URL", () => {
    const u = L.integrationUrl(path.join(process.cwd(), "src", "cli"));
    expect(u).toMatch(/^file:\/\//);
    expect(u).toMatch(/\/(src\/index\.ts|dist\/index\.js)$/);
  });
});

describe("paths derived from the site dir", () => {
  it("nested site", () => {
    const P = L.sitePaths("docs/site");
    expect(P).toMatchObject({
      siteDirRel: "docs/site",
      reviewConfigRel: "docs/site/astro.review.config.mjs",
      nodeModulesRel: "docs/site/node_modules",
      astroCacheRel: "docs/site/.astro",
      stateRel: "docs/site/.astro/pr-review-launcher.json",
      lockRel: "docs/site/package-lock.json",
    });
    expect(P.guarded).toEqual([
      "docs", "docs/site", "docs/site/astro.review.config.mjs", "docs/site/node_modules", "docs/site/.astro", "docs/site/.astro/pr-review-launcher.json",
    ]);
  });
  it("site at the repo root", () => {
    const P = L.sitePaths(".");
    expect(P).toMatchObject({ siteDirRel: ".", reviewConfigRel: "astro.review.config.mjs", lockRel: "package-lock.json" });
    expect(P.guarded).toEqual([
      "astro.review.config.mjs", "node_modules", ".astro", ".astro/pr-review-launcher.json",
    ]);
    expect(L.guardedRels(".")).toEqual(P.guarded);
  });
  it("sensitive-change patterns follow the site dir", () => {
    expect(L.sensitiveChanges(["docs/package.json", "package.json", "docs/astro.config.ts", "docs/patches/a.patch", "docs/src/x.md"], "docs")).toEqual(["docs/package.json", "docs/astro.config.ts", "docs/patches/a.patch"]);
    expect(L.sensitiveChanges(["package.json", "astro.config.mjs", "docs/package.json"], ".")).toEqual(["package.json", "astro.config.mjs"]);
    expect(L.sensitiveChanges(["adocs/package.json"], "a.ocs")).toEqual([]);
  });
});
