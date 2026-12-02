import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { itLink, symlinkDir } from "./helpers/symlink.js";
import { unsafeRuntimeDir } from "../src/server/safe-root.js";

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "prr-root-")));
describe("unsafeRuntimeDir", () => {
  it("accepts a missing or real .astro/pr-review", () => {
    const r = tmp();
    expect(unsafeRuntimeDir(r)).toBeNull();
    fs.mkdirSync(path.join(r, ".astro/pr-review"), { recursive: true });
    expect(unsafeRuntimeDir(r)).toBeNull();
  });
  itLink("refuses a symlinked .astro", () => {
    const r = tmp();
    symlinkDir(tmp(), path.join(r, ".astro"));
    expect(unsafeRuntimeDir(r)).toMatch(/\.astro is a symlink/);
  });
  itLink("refuses a symlinked .astro/pr-review", () => {
    const r = tmp();
    fs.mkdirSync(path.join(r, ".astro"));
    symlinkDir(tmp(), path.join(r, ".astro/pr-review"));
    expect(unsafeRuntimeDir(r)).toMatch(/pr-review is a symlink/);
  });
});
