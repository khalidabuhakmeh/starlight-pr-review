import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearSecrets, registerSecret } from "../src/server/log.js";
import { StateStore } from "../src/server/state.js";
import type { Draft } from "../src/shared/types.js";

const draft = (id: string, extra: Partial<Draft> = {}): Draft => ({
  draftId: id, path: "a.md", startLine: 1, endLine: 1, kind: "line", body: "b", commitSha: "abc", createdAt: "2026-12-02T10:00:00+00:00", status: "local", ...extra,
});

describe("StateStore", () => {
  let root: string;
  const mk = (logger?: any) => new StateStore({ root, repo: "o/r", pr: 5, logger });
  beforeEach(() => {
    clearSecrets();
    root = realpathSync(mkdtempSync(join(tmpdir(), "prr-state-")));
  });

  it("starts empty with a schema version", () => {
    const s = mk().read();
    expect(s).toMatchObject({ version: 1, repo: "o/r", pr: 5, reviewId: null, drafts: [], viewed: {}, rounds: [] });
  });

  it("survives a reload (new instance)", async () => {
    const a = mk();
    await a.update((s) => {
      s.drafts.push(draft("d1", { ghThreadId: "T1" }));
      s.reviewId = "PRR_1";
      s.viewed["a.md"] = true;
    });
    const b = mk().read();
    expect(b.drafts).toHaveLength(1);
    expect(b.drafts[0]).toMatchObject({ draftId: "d1", ghThreadId: "T1" });
    expect(b.reviewId).toBe("PRR_1");
    expect(b.viewed).toEqual({ "a.md": true });
  });

  it("serialises concurrent updates", async () => {
    const a = mk();
    await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        a.update(async (s) => {
          const n = s.drafts.length;
          await new Promise((r) => setTimeout(r, Math.random() * 3));
          s.drafts.push(draft(`d${i}`, { startLine: n }));
        }),
      ),
    );
    const d = mk().read().drafts;
    expect(d).toHaveLength(25);
    expect(d.map((x) => x.startLine)).toEqual([...Array(25).keys()]);
  });

  it("backs up a corrupt file, resets and warns", async () => {
    const a = mk();
    await a.update((s) => void s.drafts.push(draft("d1")));
    writeFileSync(a.path, "{ not json");
    const warn = vi.fn();
    const b = mk({ warn, info() {}, error() {}, debug() {} });
    expect(b.read().drafts).toEqual([]);
    expect(warn).toHaveBeenCalledOnce();
    const dir = join(root, ".astro/pr-review/5");
    const backups = readdirSync(dir).filter((f) => f.includes(".corrupt-"));
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(dir, backups[0]!), "utf8")).toBe("{ not json");
    await b.update((s) => void s.drafts.push(draft("d2")));
    expect(mk().read().drafts.map((x) => x.draftId)).toEqual(["d2"]);
  });

  it("treats a wrong schema/PR as corrupt", () => {
    const a = mk();
    mkdirSyncFor(a.path);
    writeFileSync(a.path, JSON.stringify({ version: 99, drafts: [] }));
    expect(mk({ warn() {}, info() {}, error() {}, debug() {} }).read().drafts).toEqual([]);
  });

  it("rolls back in-memory changes when the mutator throws, and leaves no temp files", async () => {
    const a = mk();
    await expect(a.update((s) => { s.drafts.push(draft("x")); throw new Error("nope"); })).rejects.toThrow("nope");
    expect(a.read().drafts).toEqual([]);
    await a.update((s) => void s.drafts.push(draft("y")));
    expect(readdirSync(join(root, ".astro/pr-review/5")).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("never persists the token", async () => {
    const token = "ghp_" + "Aa1Bb2Cc3Dd4Ee5Ff6Gg7Hh8Ii9Jj0Kk1Ll";
    registerSecret(token);
    const a = mk();
    await a.update((s) => void s.drafts.push(draft("d1", { body: `oops ${token}`, error: `Authorization: Bearer ${token}` })));
    const text = readFileSync(a.path, "utf8");
    expect(text).not.toContain(token);
    expect(existsSync(a.path)).toBe(true);
  });
});

import { dirname } from "node:path";
import { mkdirSync } from "node:fs";
function mkdirSyncFor(p: string) {
  mkdirSync(dirname(p), { recursive: true });
}
