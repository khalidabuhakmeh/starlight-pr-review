// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiState } from "../src/shared/api.js";

const api = { status: vi.fn(), state: vi.fn(), threads: vi.fn(), viewed: vi.fn() };
vi.mock("../src/client/api.js", () => ({
  api: new Proxy({}, { get: (_t, k: string) => (api as any)[k] }),
  isMock: () => false,
  bootstrap: async () => ({ secret: "s", prefix: "/__pr-review" }),
}));
const { Drawer } = await import("../src/client/drawer.js");
const { progressLabel, computeProgress } = await import("../src/client/viewed-model.js");

const hunk = (i: number, viewed: boolean) => ({ index: i, newStart: 1 + i, newEnd: 1 + i, addedLines: [], removed: [], sectionHeadingLine: null, sectionTitle: null, fingerprint: `h${i}`.padEnd(20, "0"), viewed });
const file = (path: string, over: Record<string, unknown>) => ({ path, status: "modified", additions: 1, deletions: 0, diffUrl: "https://x", githubViewed: null, ...over });
const mk = (): ApiState => {
  const files = [
    file("a.md", { isPage: true, url: "/a/", hunks: [hunk(0, true), hunk(1, false)], viewed: false }),
    file("b.png", { isPage: false, hunks: [], viewed: true }), // a file without changes counts as one change
    file("c.json", { isPage: false, hunks: [], viewed: false }),
    file("d.md", { isPage: true, url: "/d/", hunks: [hunk(2, false)], viewed: false }),
  ];
  return {
    status: { enabled: true }, repo: "o/r", dryRun: true, reviewId: null, rounds: [], drafts: [], progress: computeProgress(files as never),
    pr: { number: 1, title: "T", author: "a", url: "https://github.com/o/r/pull/1", headRefOid: "h", baseRefName: "main", labels: [] },
    prAuthor: { login: "a", avatarUrl: "" }, viewer: { login: "me", avatarUrl: "" }, drift: { ok: true, localHead: "h", prHead: "h", checkedAt: null }, files,
  } as unknown as ApiState;
};
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0)); };
let drawer: InstanceType<typeof Drawer> | undefined;
beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  Object.values(api).forEach((m) => m.mockReset());
  api.threads.mockResolvedValue({ threads: [], reviews: [], comments: [], fetchedAt: "", cached: false });
  Element.prototype.scrollIntoView = () => {};
});
afterEach(() => {
  drawer?.destroy();
  vi.unstubAllGlobals();
});
const labels = (d: { shadow: ShadowRoot }) => [d.shadow.querySelector(".controls .meta, header .bar .meta:last-of-type")?.textContent, d.shadow.querySelector(".progress-text")!.textContent];
const headerCounter = (d: { shadow: ShadowRoot }) => d.shadow.querySelector("header .meta-line > span.meta")!.getAttribute("title"); // the compact "2/5 viewed" carries the full label as its tooltip and accessible name

describe("one progress label", () => {
  it("is 'N of M changes viewed', counting a file without changes as one change", () => {
    expect(progressLabel(mk().files)).toBe("2 of 5 changes viewed");
  });

  it("the header and the panel bar always show the same text, as units change", async () => {
    api.status.mockResolvedValue({ enabled: true });
    const s = mk();
    api.state.mockResolvedValue(s);
    drawer = new Drawer();
    document.body.append(drawer.host);
    void drawer.load();
    await flush();
    const agree = () => {
      const h = headerCounter(drawer!);
      const p = drawer!.shadow.querySelector(".progress-text")!.textContent;
      expect(h).toBe(p);
      expect(p).toBe(progressLabel(drawer!.state!.files));
      return p;
    };
    expect(agree()).toBe("2 of 5 changes viewed");
    api.viewed.mockResolvedValue({ files: [], progress: { viewed: 3, total: 5 } });
    await drawer.viewed.set({ fingerprints: ["h1".padEnd(20, "0")], viewed: true });
    await flush();
    expect(agree()).toBe("3 of 5 changes viewed");
    await drawer.viewed.set({ paths: ["c.json"], viewed: true }); // a hunk-less file
    await flush();
    expect(agree()).toBe("4 of 5 changes viewed");
    await drawer.viewed.set({ paths: ["a.md", "c.json"], viewed: false });
    await flush();
    expect(agree()).toBe("1 of 5 changes viewed");
    void labels;
  });
});
