// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiFile, ApiHunk, ApiState, ViewedResponse } from "../src/shared/api.js";

const viewedApi = vi.fn();
vi.mock("../src/client/api.js", () => ({ api: { viewed: (...a: unknown[]) => viewedApi(...a) }, isMock: () => false }));
const { ViewedStore } = await import("../src/client/viewed.js");
const { computeProgress } = await import("../src/client/viewed-model.js");

const hunk = (fp: string): ApiHunk => ({ index: 0, newStart: 1, newEnd: 1, addedLines: [], removed: [], sectionHeadingLine: null, sectionTitle: null, fingerprint: fp.padEnd(20, "0"), viewed: false });
function setup(n = 10, windowMs = 150) {
  const files = Array.from({ length: n }, (_, i) => ({ path: `p${i}`, isPage: true, url: `/p${i}/`, status: "modified", hunks: [hunk(`h${i}`)], viewed: false, githubViewed: null }) as unknown as ApiFile);
  const state = { files, progress: { viewed: 0, total: n }, drafts: [] } as unknown as ApiState;
  const store = new ViewedStore(() => state, () => null, windowMs);
  const errors: string[] = [];
  store.onError = (m) => errors.push(m);
  const server = (...paths: string[]): ViewedResponse => ({ files: paths.map((p) => ({ path: p, viewed: state.files.find((x) => x.path === p)!.hunks.every((h) => h.viewed), githubViewed: null })), progress: computeProgress(state.files) });
  return { state, store, errors, server };
}
beforeEach(() => { viewedApi.mockReset(); vi.useFakeTimers(); });
afterEach(() => vi.useRealTimers());

describe("the viewed queue's coalescing window", () => {
  it("10 rapid toggles become ONE request; nothing is sent inside the window; the local flip is immediate", async () => {
    const { state, store, server } = setup();
    viewedApi.mockImplementation(async (b) => server(...b.paths));
    const ps = state.files.map((f) => store.set({ paths: [f.path], viewed: true }));
    expect(state.files.every((f) => f.viewed)).toBe(true);
    await vi.advanceTimersByTimeAsync(149);
    expect(viewedApi).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);
    expect(viewedApi).toHaveBeenCalledTimes(1);
    expect(viewedApi.mock.calls[0]![0]).toEqual({ paths: state.files.map((f) => f.path), viewed: true }); // order of toggling preserved
    expect(await Promise.all(ps)).toEqual(Array(10).fill(true));
  });
  it("last write wins: toggling a file back inside the window sends nothing for it", async () => {
    const { state, store, server } = setup(2);
    viewedApi.mockImplementation(async (b) => server(...b.paths));
    void store.set({ paths: ["p0"], viewed: true });
    void store.set({ paths: ["p1"], viewed: true });
    void store.set({ paths: ["p0"], viewed: false });
    await vi.advanceTimersByTimeAsync(200);
    expect(viewedApi).toHaveBeenCalledTimes(1);
    expect(viewedApi.mock.calls[0]![0]).toEqual({ paths: ["p1"], viewed: true });
    expect(state.files[0]!.viewed).toBe(false);
  });
  it("mixed values: marks go first, then unmarks, never overlapping", async () => {
    const { state, store, server } = setup(2);
    await vi.advanceTimersByTimeAsync(0);
    viewedApi.mockImplementation(async (b) => server(...b.paths));
    void store.set({ paths: ["p0"], viewed: true });
    await vi.advanceTimersByTimeAsync(200);
    viewedApi.mockClear();
    void store.set({ paths: ["p0"], viewed: false });
    void store.set({ paths: ["p1"], viewed: true });
    await vi.advanceTimersByTimeAsync(200);
    expect(viewedApi.mock.calls.map((c) => c[0])).toEqual([{ paths: ["p1"], viewed: true }, { paths: ["p0"], viewed: false }]);
    expect(state.files.map((f) => f.viewed)).toEqual([false, true]);
  });
  it("a failed batch rolls back every file in it, and says so once", async () => {
    const { state, store, errors } = setup(3);
    viewedApi.mockRejectedValue({ error: "boom", status: 500 });
    const ps = state.files.map((f) => store.set({ paths: [f.path], viewed: true }));
    await vi.advanceTimersByTimeAsync(200);
    expect(await Promise.all(ps)).toEqual([false, false, false]);
    expect(state.files.every((f) => !f.viewed)).toBe(true);
    expect(errors).toHaveLength(1);
    expect(viewedApi).toHaveBeenCalledTimes(1);
  });
  it("a toggle made after a rolled-back batch's start but inside the next window is not rolled back by the old failure", async () => {
    const { state, store } = setup(2);
    let rej!: (e: unknown) => void;
    viewedApi.mockImplementationOnce(() => new Promise((_, r) => (rej = r)));
    void store.set({ paths: ["p0"], viewed: true });
    await vi.advanceTimersByTimeAsync(200); // in flight
    viewedApi.mockImplementation(async (b) => ({ files: b.paths.map((p: string) => ({ path: p, viewed: true, githubViewed: null })), progress: { viewed: 1, total: 2 } }));
    void store.set({ paths: ["p1"], viewed: true });
    rej({ error: "x", status: 500 });
    await vi.advanceTimersByTimeAsync(400);
    expect(state.files.map((f) => f.viewed)).toEqual([false, true]);
  });
  it("dispose cancels a pending window: nothing is sent afterwards", async () => {
    const { state, store } = setup(1);
    const p = store.set({ paths: ["p0"], viewed: true });
    store.dispose();
    await vi.advanceTimersByTimeAsync(500);
    expect(viewedApi).not.toHaveBeenCalled();
    expect(await p).toBe(false);
    void state;
  });
});
