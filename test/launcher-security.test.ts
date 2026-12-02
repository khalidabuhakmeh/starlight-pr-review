import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { itFileLink, itLink, symlinkDir } from "./helpers/symlink.js";
import { writeFileNoFollow, assertSafeInTree, assertWorktreeSafe, decideTrust, guardedRels, isTrusted, parseArgs, passthroughEnv, sensitiveChanges } from "../src/cli/lib.mjs";

const same = { isCrossRepository: false, authorAssociation: "NONE", author: { login: "a" } };
const fork = (assoc: string) => ({ isCrossRepository: true, authorAssociation: assoc, author: { login: "b" }, headRepositoryOwner: { login: "b" } });

describe("trust gate", () => {
  it("same-repo PR is trusted", () => {
    expect(isTrusted(same)).toBe(true);
    expect(decideTrust({ info: same, pr: "1", allowFlag: false })).toMatchObject({ trusted: true, allowed: true });
  });
  it("fork PR from OWNER/MEMBER/COLLABORATOR is trusted", () => {
    for (const a of ["OWNER", "MEMBER", "COLLABORATOR"]) expect(isTrusted(fork(a)), a).toBe(true);
  });
  it("fork PR from CONTRIBUTOR / NONE / FIRST_TIME_CONTRIBUTOR is refused without the flag", () => {
    for (const a of ["CONTRIBUTOR", "NONE", "FIRST_TIME_CONTRIBUTOR", "FIRST_TIMER", "MANNEQUIN"]) {
      expect(decideTrust({ info: fork(a), pr: "7", allowFlag: false, env: { PR_REVIEW_ALLOW_UNTRUSTED: "7" } }), a).toMatchObject({ trusted: false, allowed: false });
    }
  });
  it("fails closed on missing or odd info", () => {
    expect(isTrusted(undefined)).toBe(false);
    expect(isTrusted({})).toBe(false);
    expect(isTrusted({ isCrossRepository: null, authorAssociation: null })).toBe(false);
  });
  it("the flag alone is not enough; no-TTY needs the env to equal the PR number", () => {
    const base = { info: fork("NONE"), pr: "7", allowFlag: true, isTTY: false };
    expect(decideTrust({ ...base, env: {} }).allowed).toBe(false);
    expect(decideTrust({ ...base, env: { PR_REVIEW_ALLOW_UNTRUSTED: "8" } }).allowed).toBe(false);
    expect(decideTrust({ ...base, env: { PR_REVIEW_ALLOW_UNTRUSTED: "7" } })).toMatchObject({ allowed: true, trusted: false });
    // env without the flag does nothing
    expect(decideTrust({ ...base, allowFlag: false, env: { PR_REVIEW_ALLOW_UNTRUSTED: "7" } }).allowed).toBe(false);
  });
  it("on a TTY the typed confirmation must match", () => {
    const base = { info: fork("NONE"), pr: "7", allowFlag: true, isTTY: true, env: { PR_REVIEW_ALLOW_UNTRUSTED: "7" } };
    expect(decideTrust(base)).toMatchObject({ allowed: false, needsConfirm: true });
    expect(decideTrust({ ...base, confirmed: false }).allowed).toBe(false);
    expect(decideTrust({ ...base, confirmed: true }).allowed).toBe(true);
  });
  it("parses --allow-untrusted-code", () => {
    expect(parseArgs(["5", "--allow-untrusted-code"])).toMatchObject({ pr: "5", allowUntrusted: true });
    expect((parseArgs(["5"]) as any).allowUntrusted).toBe(false);
  });
  it("strips GH_TOKEN/GITHUB_TOKEN from the child env only when asked", () => {
    const env = { GH_TOKEN: "x", GITHUB_TOKEN: "y", PATH: "/bin" };
    expect(passthroughEnv(env, "1", "o/r")).toMatchObject({ GH_TOKEN: "x", GITHUB_TOKEN: "y" });
    const out = passthroughEnv(env, "1", "o/r", { stripToken: true });
    expect(out.GH_TOKEN).toBeUndefined();
    expect(out.GITHUB_TOKEN).toBeUndefined();
    expect(out.PATH).toBe("/bin");
  });
  it("flags PRs that change build/runtime code", () => {
    expect(sensitiveChanges(["astro/package.json", "astro/src/content/docs/a.md", "astro/patches/x.patch", "astro/astro.config.mjs", "astro/package-lock.json", "package.json"], "astro")).toEqual([
      "astro/package.json", "astro/patches/x.patch", "astro/astro.config.mjs", "astro/package-lock.json",
    ]);
    expect(sensitiveChanges(["astro/src/content/docs/a.md"], "astro")).toEqual([]);
  });
});

describe.each([["nested site", "astro"], ["nested two deep", "docs/site"], ["site at the repo root", "."]])("worktree symlink safety (%s)", (_label, site) => {
  let cache: string;
  let wt: string;
  let outside: string;
  const rel = (p: string) => (site === "." ? p : `${site}/${p}`);
  const guarded = () => guardedRels(site);
  beforeEach(() => {
    cache = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "prr-cache-")));
    wt = path.join(cache, "o-r-pr-1");
    outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "prr-outside-")));
    fs.mkdirSync(path.join(wt, rel("src")), { recursive: true });
  });
  const dest = () => path.join(wt, rel("astro.review.config.mjs"));

  it("accepts a normal tree (including not-yet-existing destinations)", () => {
    expect(() => assertSafeInTree(cache, wt, dest())).not.toThrow();
    expect(() => assertWorktreeSafe(cache, wt, guarded())).not.toThrow();
    fs.writeFileSync(dest(), "x");
    fs.mkdirSync(path.join(wt, rel("node_modules")));
    expect(() => assertWorktreeSafe(cache, wt, guarded())).not.toThrow();
  });
  itLink("every guarded path is refused when it is a symlink", () => {
    for (const g of guarded()) {
      if (g === ".") continue;
      const p = path.join(wt, g);
      fs.rmSync(wt, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(p), { recursive: true });
      symlinkDir(outside, p);
      expect(() => assertWorktreeSafe(cache, wt, guarded()), g).toThrow(/symlink/);
    }
  });
  itLink.each([
    ["node_modules", "node_modules"],
    [".astro", ".astro"],
    ["the generated config file", "astro.review.config.mjs"],
    ["the launcher state file", ".astro/pr-review-launcher.json"],
  ])("refuses a symlink at %s", (_n, r) => {
    const p = path.join(wt, rel(r));
    fs.rmSync(p, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(p), { recursive: true });
    symlinkDir(outside, p);
    expect(() => assertWorktreeSafe(cache, wt, guarded())).toThrow(/symlink/);
  });
  itLink("refuses a symlink at each parent of a nested site", () => {
    const parts = site.split("/");
    if (site === "." || parts.length < 2) return;
    const p = path.join(wt, parts[0]);
    fs.rmSync(p, { recursive: true, force: true });
    symlinkDir(outside, p);
    expect(() => assertWorktreeSafe(cache, wt, guarded())).toThrow(/symlink/);
  });
  itLink("refuses when the worktree itself is a symlink out of the cache", () => {
    const evil = path.join(cache, "evil-pr-2");
    symlinkDir(outside, evil);
    expect(() => assertSafeInTree(cache, evil, path.join(evil, rel("src")))).toThrow(/outside the cache/);
  });
  it("refuses targets outside the worktree", () => {
    expect(() => assertSafeInTree(cache, wt, outside)).toThrow(/outside worktree/);
  });
  it("requires the caller to name the guarded paths (no origin-layout default)", () => {
    expect(() => assertWorktreeSafe(cache, wt)).toThrow(/guarded paths/);
  });
});

describe("writeFileNoFollow", () => {
  const mk = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "prr-nf-")));
  itFileLink("refuses a symlink at the review-config path and leaves the target untouched", () => {
    const d = mk(); const outside = path.join(mk(), "victim"); fs.writeFileSync(outside, "keep");
    const cfg = path.join(d, "astro.review.config.mjs");
    fs.symlinkSync(outside, cfg, "file");
    expect(() => writeFileNoFollow(cfg, "x")).toThrow(/symlink/);
    expect(fs.readFileSync(outside, "utf8")).toBe("keep");
  });
  itFileLink("refuses a symlink at the state-file path (even dangling)", () => {
    const d = mk(); const f = path.join(d, "pr-review-launcher.json");
    fs.symlinkSync(path.join(d, "nowhere"), f, "file");
    expect(() => writeFileNoFollow(f, "x")).toThrow(/symlink/);
    expect(fs.existsSync(path.join(d, "nowhere"))).toBe(false);
  });
  it("creates new files and replaces stale regular files", () => {
    const f = path.join(mk(), "a.json");
    writeFileNoFollow(f, "1"); writeFileNoFollow(f, "2");
    expect(fs.readFileSync(f, "utf8")).toBe("2");
  });
});
