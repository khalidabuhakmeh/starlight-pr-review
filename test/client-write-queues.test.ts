// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiFile, ApiHunk, ApiReviewThread, ApiState, ViewedResponse } from "../src/shared/api.js";
import type { ApiError } from "../src/client/api.js";

const viewedApi = vi.fn();
const resolveApi = vi.fn();
vi.mock("../src/client/api.js", () => ({ api: { viewed: (...a: unknown[]) => viewedApi(...a), threadResolve: (...a: unknown[]) => resolveApi(...a), threads: vi.fn() }, isMock: () => false }));
const { ViewedStore } = await import("../src/client/viewed.js");
const { ThreadStore } = await import("../src/client/threads.js");
const { computeProgress } = await import("../src/client/viewed-model.js");

const defer = <T>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((a) => (resolve = a));
  return { promise, resolve };
};
const flush = () => new Promise((r) => setTimeout(r, 0));
const hunk = (fp: string): ApiHunk => ({ index: 0, newStart: 1, newEnd: 1, addedLines: [], removed: [], sectionHeadingLine: null, sectionTitle: null, fingerprint: fp.padEnd(20, "0"), viewed: false });
const FP = { a: "a".padEnd(20, "0"), b: "b".padEnd(20, "0") };
const REASONS = ["Syncing with the dev server… writes are off until it answers.", "The PR was updated on GitHub. Refresh the review to work on the new changes."];

beforeEach(() => {
  viewedApi.mockReset();
  resolveApi.mockReset();
});

describe("a queued viewed batch re-checks the gate before it is sent", () => {
  for (const why of REASONS) {
    it(`closed gate (${why.slice(0, 12)}…): nothing is sent, the optimistic state is rolled back, the user is told; a later intent goes through`, async () => {
      const f1 = { path: "p1", isPage: true, url: "/p1/", status: "modified", hunks: [hunk("a"), hunk("b")], viewed: false, githubViewed: null } as unknown as ApiFile;
      f1.hunks.forEach((h, i) => (h.index = i));
      const state = { files: [f1], progress: { viewed: 0, total: 2 }, drafts: [] } as unknown as ApiState;
      let blocked: string | null = null;
      const store = new ViewedStore(() => state, () => blocked);
      const errors: string[] = [];
      store.onError = (m) => errors.push(m);
      const d1 = defer<ViewedResponse>();
      viewedApi.mockReturnValueOnce(d1.promise);
      const p1 = store.set({ fingerprints: [FP.a], viewed: true });
      const p2 = store.set({ fingerprints: [FP.b], viewed: true }); // queued behind the first
      await flush();
      expect(viewedApi).toHaveBeenCalledTimes(1);
      blocked = why; // navigation left the drawer unconfirmed / the index went stale
      d1.resolve({ files: [{ path: "p1", viewed: false, githubViewed: null }], progress: { viewed: 1, total: 2 } });
      await flush();
      expect(viewedApi).toHaveBeenCalledTimes(1); // the queued batch was NOT sent
      expect(await p2).toBe(false);
      await p1;
      expect(f1.hunks[1]!.viewed).toBe(false); // rolled back
      expect(errors.join()).toContain("Viewed changes weren't saved; the drawer is refreshing.");
      expect(state.progress).toEqual(computeProgress(state.files));
      blocked = null;
      viewedApi.mockResolvedValueOnce({ files: [{ path: "p1", viewed: false, githubViewed: null }], progress: { viewed: 1, total: 2 } });
      expect(await store.set({ fingerprints: [FP.b], viewed: true })).toBe(true);
      expect(viewedApi).toHaveBeenCalledTimes(2);
    });
  }
});

describe("a queued resolve re-checks the gate before it is sent", () => {
  const th = (id: string, isResolved = false): ApiReviewThread => ({ id, path: "p.md", line: 3, startLine: null, originalLine: 3, diffSide: "RIGHT", subjectType: "LINE", isResolved, isOutdated: false, viewerCanResolve: true, viewerCanUnresolve: true, viewerCanReply: true, comments: [] });
  for (const why of REASONS) {
    it(`closed gate (${why.slice(0, 12)}…): no request, state restored, waiter rejected with the reason; afterwards it works`, async () => {
      let blocked: string | null = null;
      const store = new ThreadStore({ list: () => [], add() {} } as never, () => blocked);
      store.data = { threads: [th("t1")], reviews: [], comments: [], fetchedAt: "", cached: false };
      const d1 = defer<unknown>();
      resolveApi.mockReturnValueOnce(d1.promise);
      const p1 = store.resolve("t1", true);
      const p2 = store.resolve("t1", false).catch((e: ApiError) => e); // queued behind the first
      await flush();
      expect(resolveApi).toHaveBeenCalledTimes(1);
      blocked = why;
      d1.resolve({ threadId: "t1", isResolved: true, changed: true });
      await flush();
      await p1;
      expect(resolveApi).toHaveBeenCalledTimes(1);
      expect(await p2).toMatchObject({ error: why });
      expect(store.threads()[0]!.isResolved).toBe(true); // the confirmed state, not the unsent intent
      blocked = null;
      resolveApi.mockResolvedValueOnce({ threadId: "t1", isResolved: false, changed: true });
      await store.resolve("t1", false);
      expect(resolveApi).toHaveBeenCalledTimes(2);
      expect(store.threads()[0]!.isResolved).toBe(false);
    });
  }
});
