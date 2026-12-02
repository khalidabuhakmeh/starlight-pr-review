import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { itFileLink, itLink } from "./helpers/symlink.js";
import { REPO_CONFIG_NAMES, decideTrust, parseArgs, repoConfigLine, repoConfigOrigin, resolveRepoConfig, reviewConfigSource, sensitiveChanges } from "../src/cli/lib.mjs";

let tmp: string, cache: string, wt: string, local: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "repocfg-"));
  cache = path.join(tmp, "cache"); wt = path.join(cache, "o-r-pr-1"); local = path.join(tmp, "checkout");
  fs.mkdirSync(wt, { recursive: true }); fs.mkdirSync(local, { recursive: true });
});
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const put = (root: string, rel: string, body = "export default {};\n") => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), body); };
const fork = { isCrossRepository: true, authorAssociation: "NONE", author: { login: "x" }, headRepositoryOwner: { login: "x" } };
const same = { isCrossRepository: false, authorAssociation: "NONE", author: { login: "x" } };

describe("flags", () => {
  it("defaults to the PR copy", () => expect(parseArgs([])).toMatchObject({ repoConfigFrom: "pr", noRepoConfig: false }));
  it("parses --repo-config-from (both spellings) and --no-repo-config", () => {
    expect(parseArgs(["--repo-config-from=local"])).toMatchObject({ repoConfigFrom: "local" });
    expect(parseArgs(["--repo-config-from", "local"])).toMatchObject({ repoConfigFrom: "local" });
    expect(parseArgs(["--no-repo-config"])).toMatchObject({ noRepoConfig: true });
  });
  it("rejects bad values and the contradictory combination", () => {
    expect((parseArgs(["--repo-config-from=remote"]) as any).error).toMatch(/pr, local/);
    expect((parseArgs(["--repo-config-from"]) as any).error).toMatch(/needs a value/);
    expect((parseArgs(["--no-repo-config", "--repo-config-from=local"]) as any).error).toMatch(/cannot be combined/);
  });
});

describe("origin decision and the trust gate", () => {
  it("trusted PR, default: PR copy", () => {
    const t = decideTrust({ info: same, pr: "1", allowFlag: false });
    expect(repoConfigOrigin({ trustAllowed: t.allowed })).toBe("pr");
  });
  it("untrusted PR without the flag: never the PR copy (and the launcher refuses before this anyway)", () => {
    const t = decideTrust({ info: fork, pr: "1", allowFlag: false });
    expect(t.allowed).toBe(false);
    expect(repoConfigOrigin({ trustAllowed: t.allowed })).toBe("off");
  });
  it("untrusted PR explicitly allowed (--allow-untrusted-code + confirmation): PR copy by default, local on request", () => {
    const t = decideTrust({ info: fork, pr: "1", allowFlag: true, env: { PR_REVIEW_ALLOW_UNTRUSTED: "1" } });
    expect(t.allowed).toBe(true);
    expect(repoConfigOrigin({ trustAllowed: t.allowed })).toBe("pr");
    expect(repoConfigOrigin({ from: "local", trustAllowed: t.allowed })).toBe("local");
  });
  it("local works whatever the trust result; --no-repo-config beats everything", () => {
    expect(repoConfigOrigin({ from: "local", trustAllowed: false })).toBe("local");
    expect(repoConfigOrigin({ noRepoConfig: true, trustAllowed: true })).toBe("off");
    expect(repoConfigOrigin({ noRepoConfig: true, from: "local", trustAllowed: true })).toBe("off");
  });
});

describe("resolveRepoConfig", () => {
  it("returns null when there is no file", () => expect(resolveRepoConfig({ origin: "pr", topLevel: local, wt, cache, site: "." })).toBeNull());
  it("PR origin: relative specifier, relative path, sha256 of the bytes", () => {
    put(wt, "docs/starlight-pr-review.config.mjs", "export default { x: 1 };\n");
    const c = resolveRepoConfig({ origin: "pr", topLevel: local, wt, cache, site: "docs" })!;
    expect(c).toMatchObject({ name: "starlight-pr-review.config.mjs", origin: "pr", rel: "docs/starlight-pr-review.config.mjs", specifier: "./starlight-pr-review.config.mjs", sha256: sha("export default { x: 1 };\n") });
  });
  it("local origin reads the reviewer's checkout, ignores the PR's copy, imports by absolute file URL", () => {
    put(wt, "starlight-pr-review.config.mjs", "PR");
    put(local, "starlight-pr-review.config.ts", "LOCAL");
    const c = resolveRepoConfig({ origin: "local", topLevel: local, wt, cache, site: "." })!;
    expect(c.sha256).toBe(sha("LOCAL"));
    expect(c.specifier).toBe(pathToFileURL(path.join(local, "starlight-pr-review.config.ts")).href);
    expect(c.origin).toBe("local");
  });
  it("accepts exactly the four listed names", () => {
    for (const n of REPO_CONFIG_NAMES) { const d = fs.mkdtempSync(path.join(tmp, "n-")); put(d, n); expect(resolveRepoConfig({ origin: "local", topLevel: d, wt, cache, site: "." })?.name).toBe(n); }
    expect(REPO_CONFIG_NAMES).toEqual(["starlight-pr-review.config.mjs", "starlight-pr-review.config.js", "starlight-pr-review.config.mts", "starlight-pr-review.config.ts"]);
  });
  it("ignores other names (cjs, cts, json, prefixed)", () => {
    for (const n of ["starlight-pr-review.config.cjs", "starlight-pr-review.config.cts", "starlight-pr-review.config.json", "x-starlight-pr-review.config.mjs", "pr-review.config.mjs"]) put(wt, n);
    expect(resolveRepoConfig({ origin: "pr", topLevel: local, wt, cache, site: "." })).toBeNull();
  });
  it("refuses two candidate files", () => {
    put(wt, "starlight-pr-review.config.mjs"); put(wt, "starlight-pr-review.config.ts");
    expect(() => resolveRepoConfig({ origin: "pr", topLevel: local, wt, cache, site: "." })).toThrow(/Several/);
  });
  it("refuses a directory with a listed name", () => {
    fs.mkdirSync(path.join(wt, "starlight-pr-review.config.mjs"));
    expect(() => resolveRepoConfig({ origin: "pr", topLevel: local, wt, cache, site: "." })).toThrow(/not a regular file/);
  });
  itFileLink("refuses a symlink at the config path (PR origin)", () => {
    const secret = path.join(tmp, "secret.mjs"); fs.writeFileSync(secret, "export default {}");
    fs.symlinkSync(secret, path.join(wt, "starlight-pr-review.config.mjs"));
    expect(() => resolveRepoConfig({ origin: "pr", topLevel: local, wt, cache, site: "." })).toThrow(/symlink/);
  });
  itFileLink("refuses a symlink at the config path (local origin)", () => {
    const other = path.join(tmp, "other.mjs"); fs.writeFileSync(other, "export default {}");
    fs.symlinkSync(other, path.join(local, "starlight-pr-review.config.mjs"));
    expect(() => resolveRepoConfig({ origin: "local", topLevel: local, wt, cache, site: "." })).toThrow(/symlink/);
  });
  itLink("refuses a symlinked parent directory (PR and local origin)", () => {
    const real = path.join(tmp, "real"); put(real, "starlight-pr-review.config.mjs");
    for (const root of [wt, local]) fs.symlinkSync(real, path.join(root, "docs"), process.platform === "win32" ? "junction" : "dir");
    expect(() => resolveRepoConfig({ origin: "pr", topLevel: local, wt, cache, site: "docs" })).toThrow(/symlink/);
    expect(() => resolveRepoConfig({ origin: "local", topLevel: local, wt, cache, site: "docs" })).toThrow(/symlink/);
  });
});

describe("printed hash line", () => {
  it("shows relative path, origin and the full sha256", () => {
    put(wt, "site/starlight-pr-review.config.mjs", "abc");
    const line = repoConfigLine(resolveRepoConfig({ origin: "pr", topLevel: local, wt, cache, site: "site" })!);
    expect(line).toBe(`repo config: site/starlight-pr-review.config.mjs (PR copy) sha256 ${sha("abc")}`);
    put(local, "starlight-pr-review.config.js", "abc");
    expect(repoConfigLine(resolveRepoConfig({ origin: "local", topLevel: local, wt, cache, site: "." })!)).toBe(`repo config: starlight-pr-review.config.js (local checkout copy) sha256 ${sha("abc")}`);
  });
});

describe("generated wrapper", () => {
  it("without a repo config it is the plain wrapper", () => {
    const src = reviewConfigSource("astro.config.mjs", "file:///i/index.js");
    expect(src).not.toContain("repoConfig");
    expect(src).toContain("prReview({ yieldToSite: true })");
  });
  it("imports the repo config and passes only adapter and sidebar, with the guard forced last", () => {
    const src = reviewConfigSource("astro.config.mjs", "file:///i/index.js", "./starlight-pr-review.config.mjs");
    expect(src).toContain('import repoConfig from "./starlight-pr-review.config.mjs";');
    expect(src).toContain("{ adapter: repoOptions.adapter, sidebar: repoOptions.sidebar, yieldToSite: true }");
    expect(src).toContain("prReview(reviewOptions)");
    expect(src).toContain('import base from "./astro.config.mjs";');
  });
  it("embeds a local file URL verbatim (JSON-escaped)", () => {
    const url = pathToFileURL("/a b/starlight-pr-review.config.ts").href;
    expect(reviewConfigSource("astro.config.mjs", "file:///i/index.js", url)).toContain(`import repoConfig from ${JSON.stringify(url)};`);
  });
  it("yieldToSite guard keeps working: the site registration wins, and a repo config cannot disable the guard", async () => {
    // evaluate the generated wrapper with stub modules and inspect the options handed to prReview
    const dir = fs.mkdtempSync(path.join(tmp, "w-"));
    fs.writeFileSync(path.join(dir, "astro.config.mjs"), "export default { integrations: [{ name: 'site' }] };");
    fs.writeFileSync(path.join(dir, "starlight-pr-review.config.mjs"), "export default { adapter: { a: 1 }, sidebar: [1], yieldToSite: false, other: 1 };");
    fs.writeFileSync(path.join(dir, "integration.mjs"), "export default (o) => ({ name: 'pr-review', o });");
    fs.writeFileSync(path.join(dir, "astro.review.config.mjs"), reviewConfigSource("astro.config.mjs", pathToFileURL(path.join(dir, "integration.mjs")).href, "./starlight-pr-review.config.mjs"));
    const mod = await import(pathToFileURL(path.join(dir, "astro.review.config.mjs")).href);
    expect(mod.default.integrations.map((i: any) => i.name)).toEqual(["site", "pr-review"]);
    expect(mod.default.integrations[1].o).toEqual({ adapter: { a: 1 }, sidebar: [1], yieldToSite: true });
  });
});

describe("sensitive-change notice", () => {
  it("flags a changed repo config", () => expect(sensitiveChanges(["docs/starlight-pr-review.config.ts", "docs/readme.md"], "docs")).toEqual(["docs/starlight-pr-review.config.ts"]));
});
