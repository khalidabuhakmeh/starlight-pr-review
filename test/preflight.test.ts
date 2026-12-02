import { describe, expect, it, vi } from "vitest";
import { checkGh } from "../src/server/github/preflight.js";

describe("checkGh", () => {
  it("passes when gh runs and is logged in to the host", async () => {
    const run = vi.fn(async (_cmd: string, _args: string[]) => ({ code: 0, stdout: "", stderr: "" }));
    expect(await checkGh("ghe.example.com", run as any)).toEqual({ ok: true });
    expect(run.mock.calls[1]![1]).toEqual(["auth", "status", "--hostname", "ghe.example.com"]);
  });
  it("reports a missing gh and a logged-out gh with the setup hint, never throwing", async () => {
    const missing = await checkGh("github.com", (async () => ({ code: -1, stdout: "", stderr: "ENOENT" })) as any);
    expect(missing.message).toMatch(/Install the GitHub CLI.*gh auth login/);
    const out = await checkGh("github.com", (async (_c: string, a: string[]) => ({ code: a[0] === "--version" ? 0 : 1, stdout: "", stderr: "" })) as any);
    expect(out.message).toMatch(/not logged in to github.com.*gh auth login/);
    expect((await checkGh("github.com", (async () => { throw new Error("x"); }) as any)).ok).toBe(false);
  });
});
