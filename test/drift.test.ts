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

describe("DriftGuard.cached (reads never wait on GitHub; writes still check synchronously)", () => {
  const T0 = new Date("2026-12-02T10:00:00Z").getTime();
  const mkc = (opts: { local?: () => Promise<string | null>; pr?: () => Promise<string | null>; maxAgeMs?: number } = {}) => {
    let now = T0;
    const pr = vi.fn(opts.pr ?? (async () => A));
    const local = vi.fn(opts.local ?? (async () => A));
    const g = new DriftGuard({ getLocalHead: local, getPrHead: pr, maxAgeMs: opts.maxAgeMs, now: () => new Date(now) });
    return { g, pr, local, advance: (ms: number) => (now += ms) };
  };

  it("serves a fresh status without calling getPrHead", async () => {
    const { g, pr, advance } = mkc();
    await g.check();
    pr.mockClear();
    advance(29_000);
    expect((await g.cached()).ok).toBe(true);
    expect(pr).not.toHaveBeenCalled();
  });

  it("a stale status triggers exactly one background check and is answered immediately with the last status", async () => {
    let release!: (v: string) => void;
    const slow = new Promise<string>((r) => (release = r));
    const { g, pr, advance } = mkc();
    await g.check();
    pr.mockClear();
    pr.mockImplementation(() => slow);
    advance(31_000);
    const first = await g.cached(); // does not wait for the slow GitHub call
    expect(first).toMatchObject({ ok: true, prHead: A });
    expect(pr).toHaveBeenCalledTimes(1);
    release(B);
    await g.refresh();
    expect((await g.cached()).prHead).toBe(B); // the next read has the new answer
    expect(pr).toHaveBeenCalledTimes(1);
  });

  it("concurrent callers share one in-flight check", async () => {
    let n = 0;
    let release!: (v: string) => void;
    const { g, pr, advance } = mkc();
    await g.check();
    pr.mockClear();
    pr.mockImplementation(() => new Promise<string>((r) => { n++; release = r; }));
    advance(60_000);
    const shared = g.refresh();
    await Promise.all([g.cached(), g.cached(), g.cached()]); // all answered at once with the last status
    expect(g.refresh()).toBe(shared); // the same promise: one GitHub call
    expect(n).toBe(1);
    release(A);
    await shared;
    expect(n).toBe(1);
  });

  it("with no status yet the first call waits for the check (the startup check is shared)", async () => {
    const { g, pr } = mkc();
    const s = await g.cached();
    expect(s.ok).toBe(true);
    expect(pr).toHaveBeenCalledTimes(1);
    g.start();
    g.stop();
  });

  it("the age threshold is configurable", async () => {
    const { g, pr, advance } = mkc({ maxAgeMs: 5_000 });
    await g.check();
    pr.mockClear();
    advance(4_000);
    await g.cached();
    expect(pr).not.toHaveBeenCalled();
    advance(2_000);
    await g.cached();
    await g.refresh();
    expect(pr).toHaveBeenCalledTimes(1);
  });

  it("writes keep their synchronous fresh check: a fresh-looking cache never lets a drifted write through (409)", async () => {
    let pr = A;
    const { g, advance } = mkc({ pr: async () => pr });
    await g.check();
    advance(1_000);
    expect((await g.cached()).ok).toBe(true);
    pr = B; // the PR moved on GitHub; the cached status is still "fresh"
    const err = await g.assertCanCreate(A).catch((e) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(err.status).toBe(409);
    expect(err.details).toMatchObject({ ok: false, prHead: B });
    expect(g.status().prHead).toBe(B); // and the check updated what reads will see
  });

  it("a failed background check is recorded (fail closed) and never throws into the read", async () => {
    const { g, pr, advance } = mkc();
    await g.check();
    pr.mockRejectedValue(new Error("offline"));
    advance(31_000);
    await expect(g.cached()).resolves.toMatchObject({ ok: true }); // the last status, this time
    await g.refresh();
    expect(g.status()).toMatchObject({ ok: false, error: "offline" });
  });
});
