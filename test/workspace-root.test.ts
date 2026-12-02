import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { findWorkspaceRoot } from "../src/internal.js";

describe("findWorkspaceRoot", () => {
  const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), "prr-ws-")));
  it("finds a package.json with workspaces, pnpm-workspace.yaml or lerna.json above the start", () => {
    for (const marker of ["pkg", "pnpm", "lerna"]) {
      const top = tmp();
      const site = join(top, "docs", "site");
      mkdirSync(site, { recursive: true });
      if (marker === "pkg") writeFileSync(join(top, "package.json"), '{"workspaces":["docs/*"]}');
      if (marker === "pnpm") writeFileSync(join(top, "pnpm-workspace.yaml"), "packages: []\n");
      if (marker === "lerna") writeFileSync(join(top, "lerna.json"), "{}");
      writeFileSync(join(site, "package.json"), '{"name":"site"}');
      expect(findWorkspaceRoot(site)).toBe(top);
    }
  });
  it("falls back to the start directory", () => {
    const d = tmp();
    expect(findWorkspaceRoot(d)).toBe(d);
  });
});
