// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiState } from "../src/shared/api.js";

type Deferred<T> = { promise: Promise<T>; resolve(v: T): void };
const deferred = <T,>(): Deferred<T> => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

const api = {
  status: vi.fn(),
  state: vi.fn(),
  createDraft: vi.fn(),
  updateDraft: vi.fn(),
  deleteDraft: vi.fn(),
  viewed: vi.fn(),
  submit: vi.fn(),
  classify: vi.fn(),
};
vi.mock("../src/client/api.js", () => ({ api: new Proxy({}, { get: (_t, k: string) => (api as any)[k] }), isMock: () => false, bootstrap: async () => ({ secret: "s", prefix: "/__pr-review" }) }));
const { Drawer } = await import("../src/client/drawer.js");
const { saveCache, loadCacheEntry, CACHE_KEY } = await import("../src/client/state-cache.js");

const mk = (pr: number, head = "h1", repo = "o/r", extra: Partial<ApiState["drift"]> = {}): ApiState => {
  const hunk = { index: 0, newStart: 1, newEnd: 2, addedLines: [1], removed: [], sectionHeadingLine: 1, sectionTitle: "S", fingerprint: `fp-${pr}`.padEnd(20, "0"), viewed: false };
  const file = { path: `docs/p${pr}.md`, status: "modified", additions: 1, deletions: 0, isPage: true, url: `/p${pr}/`, diffUrl: "https://x", hunks: [hunk], viewed: false, githubViewed: null, title: `Page ${pr}` };
  return {
    status: { enabled: true }, repo, pr: { number: pr, title: `Title of PR ${pr}`, author: "a", url: `https://github.com/${repo}/pull/${pr}`, headRefOid: head, baseRefName: "main", labels: [] },
    prAuthor: { login: "a", avatarUrl: "" }, viewer: { login: "me", avatarUrl: "" }, dryRun: true,
    drift: { ok: true, localHead: head, prHead: head, checkedAt: null, ...extra }, files: [file], drafts: [], reviewId: null, rounds: [], progress: { viewed: 0, total: 1 },
  } as unknown as ApiState;
};
const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
};
let drawer: InstanceType<typeof Drawer> | undefined;
const mount = () => {
  drawer = new Drawer();
  document.body.append(drawer.host);
  void drawer.load();
  return drawer;
};
const text = (d: { shadow: ShadowRoot }) => d.shadow.textContent ?? "";

beforeEach(() => {
  document.body.replaceChildren();
  sessionStorage.clear();
  Object.values(api).forEach((m) => m.mockReset());
  api.status.mockResolvedValue({ enabled: true, dryRun: true });
  vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => setTimeout(() => f(0), 0));
  Element.prototype.scrollIntoView = () => {};
});
afterEach(() => {
  drawer?.destroy();
  drawer = undefined;
  vi.unstubAllGlobals();
});

describe("cached render is read-only until revalidated", () => {
  it("port reuse: cache is PR A, the server answers PR B: no writes before /state, B afterwards, A's cache is gone", async () => {
    saveCache(mk(1));
    sessionStorage.setItem("pr-review:cursor", JSON.stringify({ path: "docs/p1.md", hunkIndex: 0 }));
    const st = deferred<ApiState>();
    api.state.mockReturnValue(st.promise);
    const d = mount();
    await flush();

    expect(text(d)).toContain("Title of PR 1"); // A is shown instantly...
    expect(d.shadow.querySelector<HTMLElement>(".badge.sync")!.hidden).toBe(false);
    expect(d.gate("docs/p1.md").ok).toBe(false); // ...but read-only
    await expect(d.drafts.create({ path: "docs/p1.md", startLine: 1, endLine: 1, body: "x" })).rejects.toMatchObject({ error: expect.stringContaining("Syncing") });
    expect(await d.viewed.set({ fingerprints: ["fp-1".padEnd(20, "0")], viewed: true })).toBe(false);
    expect(api.createDraft).not.toHaveBeenCalled();
    expect(api.viewed).not.toHaveBeenCalled();
    const submit = d.shadow.querySelector<HTMLButtonElement>("footer button.primary")!;
    expect(submit.disabled).toBe(true);
    submit.click();
    expect(d.shadow.querySelector(".modal")).toBeNull();
    expect([...d.shadow.querySelectorAll<HTMLInputElement>("input.vcheck")].every((c) => c.disabled)).toBe(true);

    st.resolve(mk(2));
    await flush();
    expect(text(d)).toContain("Title of PR 2");
    expect(text(d)).not.toContain("Title of PR 1");
    expect(d.shadow.querySelector<HTMLElement>(".badge.sync")!.hidden).toBe(true);
    expect(loadCacheEntry()!.identity).toEqual({ repo: "o/r", pr: 2, head: "h1" });
    expect(sessionStorage.getItem("pr-review:cursor")).toBeNull(); // A's per-PR UI state is gone
    expect(d.gate("docs/p2.md").ok).toBe(true);
    api.viewed.mockResolvedValue({ files: [{ path: "docs/p2.md", viewed: true, githubViewed: null }], progress: { viewed: 1, total: 1 } });
    expect(await d.viewed.set({ fingerprints: ["fp-2".padEnd(20, "0")], viewed: true })).toBe(true);
    expect(api.viewed).toHaveBeenCalledTimes(1);
  });

  it("a different repo with the same PR number is also a different PR", async () => {
    saveCache(mk(5, "h1", "o/one"));
    api.state.mockResolvedValue(mk(5, "h1", "o/two"));
    const d = mount();
    await flush();
    expect(d.shadow.querySelector(".who")!.getAttribute("title")).toBe("o/two");
    expect(loadCacheEntry()!.identity.repo).toBe("o/two");
  });

  it("same PR, fresh data: writes become enabled after revalidation and the displayed objects are kept", async () => {
    saveCache(mk(3));
    const st = deferred<ApiState>();
    api.state.mockReturnValue(st.promise);
    const d = mount();
    await flush();
    const shown = d.state;
    expect(d.gate("docs/p3.md").ok).toBe(false);
    st.resolve(mk(3));
    await flush();
    expect(d.gate("docs/p3.md").ok).toBe(true);
    expect(d.state).toBe(shown); // nothing visible changed: no re-render, same objects
    expect(d.shadow.querySelector<HTMLButtonElement>("footer button.primary")!.disabled).toBe(false);
    expect([...d.shadow.querySelectorAll<HTMLInputElement>("input.vcheck")].some((c) => !c.disabled)).toBe(true);
  });

  it("same PR, new head: re-renders and drops stale per-change UI state", async () => {
    saveCache(mk(4, "old"));
    sessionStorage.setItem("pr-review:cursor", JSON.stringify({ path: "docs/p4.md", hunkIndex: 0 }));
    sessionStorage.setItem("pr-review:goto", JSON.stringify({ path: "docs/p4.md", hunkIndex: 0 }));
    api.state.mockResolvedValue(mk(4, "new"));
    const d = mount();
    await flush();
    expect(d.state!.pr.headRefOid).toBe("new");
    expect(sessionStorage.getItem("pr-review:cursor")).toBeNull();
    expect(sessionStorage.getItem("pr-review:goto")).toBeNull();
    expect(loadCacheEntry()!.identity.head).toBe("new");
  });

  it("a cache entry whose identity does not match its state is ignored", () => {
    const s = mk(1);
    sessionStorage.setItem(CACHE_KEY, JSON.stringify({ v: 2, identity: { repo: "o/r", pr: 99, head: "h1" }, state: s }));
    expect(loadCacheEntry()).toBeNull();
    sessionStorage.setItem(CACHE_KEY, JSON.stringify({ v: 1, state: s })); // old format
    expect(loadCacheEntry()).toBeNull();
  });
});

describe("PR updated on GitHub (indexStale)", () => {
  it("shows the refresh banner with the command and disables viewed toggles and new drafts", async () => {
    api.state.mockResolvedValue(mk(6, "h1", "o/r", { indexStale: true, indexedHead: "old1234", prHead: "new5678" }));
    const d = mount();
    await flush();
    expect(text(d)).toContain("PR updated on GitHub, refresh to review the new changes");
    expect(d.shadow.querySelector(".banner.stale code")!.textContent).toBe("npm run review -- --refresh 6");
    const gate = d.gate("docs/p6.md");
    expect(gate.ok).toBe(false);
    expect(gate).toMatchObject({ commands: "npm run review -- --refresh 6" });
    expect(await d.viewed.set({ fingerprints: ["fp-6".padEnd(20, "0")], viewed: true })).toBe(false);
    await expect(d.drafts.create({ path: "docs/p6.md", startLine: 1, endLine: 1, body: "x" })).rejects.toBeTruthy();
    expect(api.viewed).not.toHaveBeenCalled();
    expect(api.createDraft).not.toHaveBeenCalled();
    expect([...d.shadow.querySelectorAll<HTMLInputElement>("input.vcheck")].every((c) => c.disabled)).toBe(true);
    expect(d.shadow.querySelector<HTMLButtonElement>("footer button.primary")!.disabled).toBe(true);
  });

  it("POST /viewed 409 pr-updated: rolls back, shows the banner, and never retries", async () => {
    api.state.mockResolvedValue(mk(7));
    const d = mount();
    await flush();
    expect(text(d)).not.toContain("PR updated on GitHub");
    api.viewed.mockRejectedValue({ status: 409, error: "The PR was updated", details: { reason: "pr-updated", indexedHead: "old", prHead: "new" } });
    const fp = "fp-7".padEnd(20, "0");
    expect(await d.viewed.set({ fingerprints: [fp], viewed: true })).toBe(false);
    await flush();
    expect(d.state!.files[0]!.hunks[0]!.viewed).toBe(false); // rolled back
    expect(d.state!.progress).toEqual({ viewed: 0, total: 1 });
    expect(text(d)).toContain("PR updated on GitHub, refresh to review the new changes");
    expect(d.shadow.querySelector(".banner.stale code")!.textContent).toBe("npm run review -- --refresh 7");
    expect(d.state!.drift).toMatchObject({ indexStale: true, indexedHead: "old", prHead: "new" });
    expect(api.viewed).toHaveBeenCalledTimes(1);
    expect(await d.viewed.set({ fingerprints: [fp], viewed: true })).toBe(false); // writes are off now
    expect(api.viewed).toHaveBeenCalledTimes(1); // no retry
    expect([...d.shadow.querySelectorAll<HTMLInputElement>("input.vcheck")].every((c) => c.disabled)).toBe(true);
  });

  it("other 409s on /viewed are ordinary errors (rolled back, no stale banner)", async () => {
    api.state.mockResolvedValue(mk(8));
    const d = mount();
    await flush();
    api.viewed.mockRejectedValue({ status: 409, error: "busy" });
    expect(await d.viewed.set({ fingerprints: ["fp-8".padEnd(20, "0")], viewed: true })).toBe(false);
    await flush();
    expect(d.state!.files[0]!.hunks[0]!.viewed).toBe(false);
    expect(text(d)).not.toContain("PR updated on GitHub");
    expect(d.gate("docs/p8.md").ok).toBe(true);
  });
});
