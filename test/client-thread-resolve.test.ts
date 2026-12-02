// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiReviewThread, ResolveResponse } from "../src/shared/api.js";

const resolveApi = vi.fn();
vi.mock("../src/client/api.js", () => ({ api: { threadResolve: (...a: unknown[]) => resolveApi(...a), threads: vi.fn() }, isMock: () => false }));
const { ThreadStore } = await import("../src/client/threads.js");

type D = { promise: Promise<ResolveResponse>; resolve(v: ResolveResponse): void; reject(e: unknown): void };
const defer = (): D => {
  let resolve!: (v: ResolveResponse) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<ResolveResponse>((a, b) => ((resolve = a), (reject = b)));
  return { promise, resolve, reject };
};
const th = (id: string, isResolved = false): ApiReviewThread => ({ id, path: "p.md", line: 3, startLine: null, originalLine: 3, diffSide: "RIGHT", subjectType: "LINE", isResolved, isOutdated: false, viewerCanResolve: true, viewerCanUnresolve: true, viewerCanReply: true, comments: [] });
function setup(blocked: string | null = null) {
  const store = new ThreadStore({ list: () => [], add() {} } as never, () => blocked);
  store.data = { threads: [th("t1"), th("t2", true)], reviews: [], comments: [], fetchedAt: "", cached: false };
  const emits: boolean[] = [];
  store.subscribe(() => emits.push(store.threads()[0]!.isResolved));
  return { store, emits, t1: () => store.threads()[0]!, t2: () => store.threads()[1]! };
}
const ok = (id: string, isResolved: boolean, changed = true): ResolveResponse => ({ threadId: id, isResolved, changed });
const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  resolveApi.mockReset(); // (not returned: a returned function would be run as teardown)
});

describe("resolve is optimistic", () => {
  it("flips and announces at once, and stays flipped when GitHub confirms", async () => {
    const { store, emits, t1 } = setup();
    const d = defer();
    resolveApi.mockReturnValueOnce(d.promise);
    const p = store.resolve("t1", true);
    expect(t1().isResolved).toBe(true); // before any response
    expect(emits).toEqual([true]); // the UI / bubble were told immediately
    d.resolve(ok("t1", true));
    await p;
    expect(t1().isResolved).toBe(true);
    expect(resolveApi).toHaveBeenCalledTimes(1);
  });

  it("changed:false keeps the requested state", async () => {
    const { store, t1 } = setup();
    resolveApi.mockResolvedValueOnce(ok("t1", true, false));
    await store.resolve("t1", true);
    expect(t1().isResolved).toBe(true);
  });

  it("a rejection restores the previous state, tells the UI again, and rejects with GitHub's error", async () => {
    const { store, emits, t1 } = setup();
    const d = defer();
    resolveApi.mockReturnValueOnce(d.promise);
    const p = store.resolve("t1", true);
    expect(t1().isResolved).toBe(true);
    d.reject({ status: 422, error: "Resource not accessible by integration" });
    await expect(p).rejects.toMatchObject({ error: "Resource not accessible by integration" });
    expect(t1().isResolved).toBe(false);
    expect(emits).toEqual([true, false]);
  });

  it("works the same way for reopening", async () => {
    const { store, t2 } = setup();
    const d = defer();
    resolveApi.mockReturnValueOnce(d.promise);
    const p = store.resolve("t2", false);
    expect(t2().isResolved).toBe(false);
    d.reject({ status: 500, error: "boom" });
    await expect(p).rejects.toBeTruthy();
    expect(t2().isResolved).toBe(true);
  });
});

describe("overlapping intents on one thread", () => {
  it("resolve, unresolve, resolve: one request, the final state is right", async () => {
    const { store, t1 } = setup();
    const d = defer();
    resolveApi.mockReturnValueOnce(d.promise);
    const ps = [store.resolve("t1", true), store.resolve("t1", false), store.resolve("t1", true)];
    expect(t1().isResolved).toBe(true);
    d.resolve(ok("t1", true));
    await Promise.all(ps);
    expect(resolveApi).toHaveBeenCalledTimes(1); // off/on collapsed into "on", which GitHub already has
    expect(t1().isResolved).toBe(true);
  });

  it("resolve then unresolve: requests do not overlap and the last intent wins", async () => {
    const { store, t1 } = setup();
    const d1 = defer();
    const d2 = defer();
    resolveApi.mockReturnValueOnce(d1.promise).mockReturnValueOnce(d2.promise);
    const p1 = store.resolve("t1", true);
    const p2 = store.resolve("t1", false);
    await flush();
    expect(resolveApi).toHaveBeenCalledTimes(1); // the second waits for the first
    d1.resolve(ok("t1", true));
    await flush();
    expect(resolveApi).toHaveBeenCalledTimes(2);
    expect(resolveApi).toHaveBeenLastCalledWith("t1", false);
    expect(t1().isResolved).toBe(false); // the stale confirmation did not flip it back
    d2.resolve(ok("t1", false));
    await Promise.all([p1, p2]);
    expect(t1().isResolved).toBe(false);
  });

  it("an earlier failure does not undo a newer intent", async () => {
    const { store, t1 } = setup();
    const d1 = defer();
    const d2 = defer();
    resolveApi.mockReturnValueOnce(d1.promise).mockReturnValueOnce(d2.promise);
    const p1 = store.resolve("t1", true);
    const p2 = store.resolve("t1", false).catch(() => {});
    void p1.catch(() => {});
    d1.reject({ status: 500, error: "x" });
    await flush();
    // newest intent (false) equals the confirmed state (false): nothing more to send, and the state stands
    expect(t1().isResolved).toBe(false);
    await p2;
    expect(resolveApi).toHaveBeenCalledTimes(1);
  });

  it("different threads do not wait for each other", async () => {
    const { store } = setup();
    resolveApi.mockReturnValue(new Promise(() => {}));
    void store.resolve("t1", true);
    void store.resolve("t2", false);
    await flush();
    expect(resolveApi).toHaveBeenCalledTimes(2);
  });

  it("is refused while writes are blocked", async () => {
    const { store, t1 } = setup("Syncing…");
    await expect(store.resolve("t1", true)).rejects.toMatchObject({ error: "Syncing…" });
    expect(t1().isResolved).toBe(false);
    expect(resolveApi).not.toHaveBeenCalled();
  });
});
