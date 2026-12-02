import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { appendLineOnce, removeSafe, writeFresh } from "../scripts/lib/safe-fs.mjs";
import { itLink, symlinkDir } from "./helpers/symlink.js";

const mk = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "prr-safefs-")));

/** A clone with a victim file outside it; a link may point at the victim's directory. */
function setup() {
  const base = mk();
  const clone = path.join(base, "clone");
  const outside = path.join(base, "outside");
  fs.mkdirSync(clone);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "victim"), "ORIGINAL");
  return { clone, outside, victim: path.join(outside, "victim") };
}
const untouched = (victim: string) => expect(fs.readFileSync(victim, "utf8")).toBe("ORIGINAL");

describe("sample.mjs never writes through symlinks planted by a PR", () => {
  it("writes a regular file, replacing an existing one", () => {
    const { clone } = setup();
    writeFresh(clone, "astro.review.config.mjs", "a");
    writeFresh(clone, "astro.review.config.mjs", "b");
    expect(fs.readFileSync(path.join(clone, "astro.review.config.mjs"), "utf8")).toBe("b");
  });
  itLink("refuses a symlink at the wrapper-config path", () => {
    const { clone, outside, victim } = setup();
    symlinkDir(outside, path.join(clone, "astro.review.config.mjs"));
    expect(() => writeFresh(clone, "astro.review.config.mjs", "EVIL")).toThrow(/symlink/);
    untouched(victim);
    expect(fs.readdirSync(outside)).toEqual(["victim"]);
  });
  itLink("refuses a symlinked .astro (parent of a state file) and removes the link without following it", () => {
    const { clone, outside, victim } = setup();
    symlinkDir(outside, path.join(clone, ".astro"));
    expect(() => writeFresh(clone, ".astro/sample-launcher.json", "EVIL")).toThrow(/symlink/);
    removeSafe(clone, ".astro");
    expect(fs.existsSync(path.join(clone, ".astro"))).toBe(false);
    untouched(victim);
    expect(fs.readdirSync(outside)).toEqual(["victim"]);
  });
  itLink("refuses a symlinked state-file path", () => {
    const { clone, outside, victim } = setup();
    fs.mkdirSync(path.join(clone, ".astro"));
    symlinkDir(outside, path.join(clone, ".astro/sample-launcher.json"));
    expect(() => writeFresh(clone, ".astro/sample-launcher.json", "EVIL")).toThrow(/symlink/);
    untouched(victim);
  });
  itLink("refuses a symlinked .git/info/exclude and its parent", () => {
    const { clone, outside, victim } = setup();
    fs.mkdirSync(path.join(clone, ".git"));
    symlinkDir(outside, path.join(clone, ".git/info"));
    expect(() => appendLineOnce(clone, ".git/info/exclude", "x")).toThrow(/symlink/);
    untouched(victim);
    expect(fs.readdirSync(outside)).toEqual(["victim"]);
  });
  it("sample.mjs keeps its state file outside the clone", () => {
    const src = fs.readFileSync(path.join(__dirname, "../scripts/sample.mjs"), "utf8");
    expect(src).toMatch(/const stateFile = path\.join\(root, "\.sandbox", "\.state"/);
    expect(src).not.toMatch(/path\.join\(clone, "\.astro", "sample-launcher/);
  });
});
