import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../src/server/errors.js";
import { createDriftGuard, DriftGuard } from "../src/server/pr/drift.js";

const A = "a".repeat(40);
const B = "b".repeat(40);
const mk = (local: () => Promise<string | null>, pr: () => Promise<string | null>) =>
  new DriftGuard({ getLocalHead: local, getPrHead: pr, now: () => new Date("2026-12-02T10:00:00Z") });

describe("DriftGuard", () => {
  afterEach(() => vi.useRealTimers());

  it("is not ok before the first check", () => {
    expect(mk(async () => A, async () => A).status().ok).toBe(false);
  });
  it("ok when local HEAD equals the PR head (case-insensitive)", async () => {
    const g = mk(async () => A.toUpperCase(), async () => A);
    expect(await g.check()).toMatchObject({ ok: true, localHead: A.toUpperCase(), prHead: A, checkedAt: "2026-12-02T10:00:00.000Z" });
    expect((await g.assertCanCreate(A)).ok).toBe(true);
  });
  it("mismatch: create is rejected with 409 and reports both heads", async () => {
    const g = mk(async () => A, async () => B);
    expect(await g.check()).toMatchObject({ ok: false, localHead: A, prHead: B });
    const err = await g.assertCanCreate(B).catch((e) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(err.status).toBe(409);
    expect(err.details).toMatchObject({ ok: false, localHead: A, prHead: B });
  });
  it("rejects a draft whose commit is not the current PR head even when local matches (S-3)", async () => {
    const g = mk(async () => A, async () => A);
    const err = await g.assertCanCreate(B).catch((e) => e);
    expect(err.status).toBe(409);
    expect(err.message).toMatch(/stale/);
  });
  it("re-checks on every create request (picks up a new push)", async () => {
    let pr = A;
    const g = mk(async () => A, async () => pr);
    await g.assertCanCreate(A);
    pr = B;
    await expect(g.assertCanCreate(A)).rejects.toMatchObject({ status: 409 });
    expect(g.status().ok).toBe(false);
  });
  it("fails closed when a head cannot be read", async () => {
    expect((await mk(async () => null, async () => A).check()).ok).toBe(false);
    expect((await mk(async () => A, async () => { throw new Error("offline"); }).check())).toMatchObject({ ok: false, error: "offline" });
    await expect(mk(async () => A, async () => null).assertCanCreate(A)).rejects.toMatchObject({ status: 409 });
  });
  it("polls every 60 s by default", async () => {
    vi.useFakeTimers();
    const pr = vi.fn(async () => A);
    const g = mk(async () => A, pr);
    g.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(pr).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(pr).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(pr).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(pr).toHaveBeenCalledTimes(3);
    g.stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(pr).toHaveBeenCalledTimes(3);
  });
  it("createDriftGuard reads git HEAD in the project root and the PR head via REST", async () => {
    const run = vi.fn(async () => ({ code: 0, stdout: `${A}\n`, stderr: "" }));
    const rest = vi.fn(async () => ({ status: 200, headers: {}, body: { head: { sha: A } } }));
    const g = createDriftGuard({ root: "/proj", repo: { owner: "o", name: "r" }, pr: 3, transport: { rest } as any, run: run as any });
    expect((await g.check()).ok).toBe(true);
    expect(run).toHaveBeenCalledWith("git", ["rev-parse", "HEAD"], { cwd: "/proj" });
    expect(rest).toHaveBeenCalledWith("GET", "/repos/o/r/pulls/3");
  });
});
