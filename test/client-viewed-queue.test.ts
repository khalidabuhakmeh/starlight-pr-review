// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiFile, ApiHunk, ApiState, ViewedResponse } from "../src/shared/api.js";

type D = { promise: Promise<ViewedResponse>; resolve(v: ViewedResponse): void; reject(e: unknown): void };
const defer = (): D => {
  let resolve!: (v: ViewedResponse) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<ViewedResponse>((a, b) => ((resolve = a), (reject = b)));
  return { promise, resolve, reject };
};
const viewedApi = vi.fn();
vi.mock("../src/client/api.js", () => ({ api: { viewed: (...a: unknown[]) => viewedApi(...a) }, isMock: () => false }));
const { ViewedStore } = await import("../src/client/viewed.js");
const { computeProgress } = await import("../src/client/viewed-model.js");

const hunk = (fp: string, viewed = false): ApiHunk => ({ index: 0, newStart: 1, newEnd: 1, addedLines: [], removed: [], sectionHeadingLine: null, sectionTitle: null, fingerprint: fp.padEnd(20, "0"), viewed });
const FP = { a: "a".padEnd(20, "0"), b: "b".padEnd(20, "0"), c: "c".padEnd(20, "0") };
function setup() {
  const f1 = { path: "p1", isPage: true, url: "/p1/", status: "modified", hunks: [hunk("a"), hunk("b")], viewed: false, githubViewed: null } as unknown as ApiFile;
  const f2 = { path: "p2", isPage: true, url: "/p2/", status: "modified", hunks: [hunk("c")], viewed: false, githubViewed: null } as unknown as ApiFile;
  f1.hunks.forEach((h, i) => (h.index = i));
  const state = { files: [f1, f2], progress: { viewed: 0, total: 3 }, drafts: [] } as unknown as ApiState;
  const store = new ViewedStore(() => state);
  const errors: string[] = [];
  store.onError = (m) => errors.push(m);
  const server = (...paths: string[]): ViewedResponse => ({ files: paths.map((p) => { const f = state.files.find((x) => x.path === p)!; return { path: p, viewed: f.hunks.every((h) => h.viewed), githubViewed: null }; }), progress: computeProgress(state.files) });
  return { state, store, errors, f1, f2, server };
}
const flush = () => new Promise((r) => setTimeout(r, 0));
const consistent = (state: ApiState) => {
  expect(state.progress).toEqual(computeProgress(state.files));
  for (const f of state.files) expect(f.viewed).toBe(f.hunks.every((h) => h.viewed));
};

beforeEach(() => viewedApi.mockReset());

describe("viewed requests are serialized and coalesced", () => {
  it("overlapping toggles: one request in flight at a time; the second waits and is sent after the first resolves", async () => {
    const { state, store, f1 } = setup();
    const d1 = defer();
    const d2 = defer();
    viewedApi.mockReturnValueOnce(d1.promise).mockReturnValueOnce(d2.promise);
    const p1 = store.set({ fingerprints: [FP.a], viewed: true });
    const p2 = store.set({ fingerprints: [FP.b], viewed: true });
    await flush();
    expect(viewedApi).toHaveBeenCalledTimes(1); // b is not sent while a is in flight
    expect(f1.hunks.map((h) => h.viewed)).toEqual([true, true]); // but the UI already shows both
    d1.resolve({ files: [{ path: "p1", viewed: false, githubViewed: null }], progress: { viewed: 1, total: 3 } }); // stale w.r.t. the UI
    await flush();
    expect(state.progress.viewed).toBe(2); // the older response is NOT applied over the newer local intent
    expect(viewedApi).toHaveBeenCalledTimes(2);
    expect(viewedApi).toHaveBeenLastCalledWith({ fingerprints: [FP.b], viewed: true, ords: expect.any(Object) });
    d2.resolve({ files: [{ path: "p1", viewed: true, githubViewed: "VIEWED" }], progress: { viewed: 2, total: 3 } });
    expect(await Promise.all([p1, p2])).toEqual([true, true]);
    expect(f1.viewed).toBe(true);
    expect(f1.githubViewed).toBe("VIEWED");
    expect(state.progress).toEqual({ viewed: 2, total: 3 });
    consistent(state);
  });

  it("an earlier request that fails does not roll back units a newer intent touched; the newer state stands", async () => {
    const { state, store, f1, errors } = setup();
    const d1 = defer();
    const d3 = defer();
    viewedApi.mockReturnValueOnce(d1.promise).mockReturnValueOnce(d3.promise);
    const p1 = store.set({ fingerprints: [FP.a, FP.b], viewed: true }); // request 1 (a, b)
    const p2 = store.set({ fingerprints: [FP.a], viewed: false }); // newer intent on a
    const p3 = store.set({ fingerprints: [FP.a], viewed: true }); // newest intent on a
    d1.reject({ status: 500, error: "boom" });
    await flush();
    // a: newer intent (viewed=true) stands; b: only request 1 touched it, so it rolls back
    expect(f1.hunks.map((h) => h.viewed)).toEqual([true, false]);
    expect(await p1).toBe(false);
    expect(errors).toHaveLength(1);
    expect(viewedApi).toHaveBeenCalledTimes(2);
    expect(viewedApi).toHaveBeenLastCalledWith({ fingerprints: [FP.a], viewed: true, ords: expect.any(Object) });
    d3.resolve({ files: [{ path: "p1", viewed: false, githubViewed: null }], progress: { viewed: 1, total: 3 } });
    expect(await Promise.all([p2, p3])).toEqual([true, true]);
    expect(f1.hunks.map((h) => h.viewed)).toEqual([true, false]);
    consistent(state);
  });

  it("rapid on/off/on of the same change sends one request, and the final state is right", async () => {
    const { state, store, f1 } = setup();
    const d1 = defer();
    viewedApi.mockReturnValueOnce(d1.promise);
    const ps = [store.set({ fingerprints: [FP.a], viewed: true }), store.set({ fingerprints: [FP.a], viewed: false }), store.set({ fingerprints: [FP.a], viewed: true })];
    expect(f1.hunks[0]!.viewed).toBe(true);
    d1.resolve({ files: [{ path: "p1", viewed: false, githubViewed: null }], progress: { viewed: 1, total: 3 } });
    expect(await Promise.all(ps)).toEqual([true, true, true]);
    expect(viewedApi).toHaveBeenCalledTimes(1); // off/on collapsed into "on", which the server already has
    expect(f1.hunks[0]!.viewed).toBe(true);
    expect(state.progress).toEqual({ viewed: 1, total: 3 });
    consistent(state);
  });

  it("on then off: the off is sent after the on resolves, and the last response wins", async () => {
    const { state, store, f1 } = setup();
    const d1 = defer();
    const d2 = defer();
    viewedApi.mockReturnValueOnce(d1.promise).mockReturnValueOnce(d2.promise);
    const p1 = store.set({ fingerprints: [FP.a], viewed: true });
    const p2 = store.set({ fingerprints: [FP.a], viewed: false });
    d1.resolve({ files: [{ path: "p1", viewed: false, githubViewed: null }], progress: { viewed: 1, total: 3 } });
    await flush();
    expect(viewedApi).toHaveBeenLastCalledWith({ fingerprints: [FP.a], viewed: false, ords: expect.any(Object) });
    expect(f1.hunks[0]!.viewed).toBe(false); // stale "viewed: 1" response did not flip it back
    d2.resolve({ files: [{ path: "p1", viewed: false, githubViewed: null }], progress: { viewed: 0, total: 3 } });
    await Promise.all([p1, p2]);
    expect(state.progress).toEqual({ viewed: 0, total: 3 });
    consistent(state);
  });

  it("a failed request rolls back only its own units; a different file is untouched", async () => {
    const { state, store, f1, f2, errors } = setup();
    const d1 = defer();
    const d2 = defer();
    viewedApi.mockReturnValueOnce(d1.promise).mockReturnValueOnce(d2.promise);
    const p1 = store.set({ paths: ["p1"], viewed: true });
    const p2 = store.set({ paths: ["p2"], viewed: true });
    expect(viewedApi).toHaveBeenCalledWith({ paths: ["p1"], viewed: true, ords: expect.any(Object) }); // whole-file toggles still post `paths`
    d1.reject({ status: 500, error: "nope" });
    await flush();
    expect(f1.viewed).toBe(false);
    expect(f1.hunks.every((h) => !h.viewed)).toBe(true);
    expect(f2.viewed).toBe(true); // its own request is next and unaffected
    expect(await p1).toBe(false);
    d2.resolve(((): ViewedResponse => ({ files: [{ path: "p2", viewed: true, githubViewed: null }], progress: { viewed: 1, total: 3 } }))());
    expect(await p2).toBe(true);
    expect(errors).toHaveLength(1);
    expect(state.progress).toEqual({ viewed: 1, total: 3 });
    consistent(state);
  });

  it("a whole-file request that covers only part of a file's changes falls back to fingerprints", async () => {
    const { store } = setup();
    viewedApi.mockResolvedValue({ files: [], progress: { viewed: 1, total: 3 } });
    await store.set({ fingerprints: [FP.a], viewed: true });
    expect(viewedApi).toHaveBeenCalledWith({ fingerprints: [FP.a], viewed: true, ords: expect.any(Object) });
  });
});
