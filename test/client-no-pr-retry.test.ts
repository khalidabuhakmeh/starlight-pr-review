// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiState } from "../src/shared/api.js";

const api = { status: vi.fn(), state: vi.fn(), threads: vi.fn(), classify: vi.fn(), redetect: vi.fn(), onReloadRequired: vi.fn() };
vi.mock("../src/client/api.js", () => ({
  api: new Proxy({}, { get: (_t, k: string) => (api as any)[k] }),
  isMock: () => false,
  bootstrap: async () => ({ secret: "s", prefix: "/__pr-review" }),
}));
const { Drawer } = await import("../src/client/drawer.js");

const noPr = { status: 422, error: "No open PR", details: { code: "no-pr", repo: "o/r", branch: "scratch", head: "a".repeat(40), tried: ["PR_REVIEW_PR is not set"], candidates: [] } };
const hunk = { index: 0, newStart: 5, newEnd: 6, addedLines: [5], removed: [], sectionHeadingLine: null, sectionTitle: null, fingerprint: "h0".padEnd(20, "0"), viewed: false };
const state = (): ApiState =>
  ({
    binding: "o/r#5", status: { enabled: true }, repo: "o/r", dryRun: true, reviewId: null, rounds: [], drafts: [], progress: { viewed: 0, total: 1 },
    pr: { number: 5, title: "T", author: "alice", url: "u", headRefOid: "h", baseRefName: "main", labels: [] },
    prAuthor: { login: "alice", avatarUrl: "" }, viewer: { login: "alice", avatarUrl: "" }, drift: { ok: true, localHead: "h", prHead: "h", checkedAt: null },
    files: [{ path: "src/content/docs/guides/a.md", status: "modified", additions: 1, deletions: 0, isPage: true, url: "/guides/a/", diffUrl: "x", viewed: false, githubViewed: null, title: "Alpha", hunks: [hunk] }],
  }) as unknown as ApiState;
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0)); };
let drawer: InstanceType<typeof Drawer> | undefined;
beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  Object.values(api).forEach((m) => m.mockReset());
  Element.prototype.scrollIntoView = () => {};
  vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => setTimeout(() => f(0), 0));
  history.replaceState(null, "", "/guides/a/");
  document.body.innerHTML = `<main><p data-pr-src="src/content/docs/guides/a.md" data-pr-lines="5-6">a</p></main>`;
  api.status.mockResolvedValue({ enabled: true });
  api.threads.mockResolvedValue({ threads: [], reviews: [], comments: [], fetchedAt: "", cached: false });
});
afterEach(() => {
  drawer?.destroy();
  drawer = undefined;
  vi.unstubAllGlobals();
});
const visible = (el: HTMLElement | null) => !!el && !el.hidden && !el.closest("[hidden]");

describe("no-PR Retry", () => {
  it("a successful Retry restores the file list: the panel's own list container is intact and visible", async () => {
    api.state.mockRejectedValueOnce(noPr);
    drawer = new Drawer();
    document.body.append(drawer.host);
    void drawer.load();
    await flush();
    const sh = drawer.shadow;
    expect(sh.querySelector(".empty.no-pr")).not.toBeNull();
    expect(sh.querySelector("li.file")).toBeNull();
    // the panel's structure survives the empty state
    expect(sh.querySelector(".panel .panel-head")).not.toBeNull();

    api.redetect.mockResolvedValue(state());
    api.state.mockResolvedValue(state());
    sh.querySelector<HTMLButtonElement>(".empty.no-pr button.primary")!.click();
    await flush();

    expect(sh.querySelector(".empty.no-pr")).toBeNull();
    const row = sh.querySelector<HTMLElement>('li.file[data-path="src/content/docs/guides/a.md"]');
    expect(row).not.toBeNull();
    expect(visible(row)).toBe(true);
    expect(sh.querySelector(".panel")!.contains(row)).toBe(true); // rendered into the live list, not a detached element
    expect(visible(sh.querySelector<HTMLElement>(".panel"))).toBe(true);
  });

  it("Retry that still finds no PR keeps the empty state and the panel structure, and can retry again", async () => {
    api.state.mockRejectedValue(noPr);
    drawer = new Drawer();
    document.body.append(drawer.host);
    void drawer.load();
    await flush();
    api.redetect.mockRejectedValue(noPr);
    drawer.shadow.querySelector<HTMLButtonElement>(".empty.no-pr button.primary")!.click();
    await flush();
    expect(drawer.shadow.querySelectorAll(".empty.no-pr")).toHaveLength(1);
    expect(drawer.shadow.querySelector(".panel .panel-head")).not.toBeNull();
    api.redetect.mockResolvedValue(state());
    api.state.mockResolvedValue(state());
    drawer.shadow.querySelector<HTMLButtonElement>(".empty.no-pr button.primary")!.click();
    await flush();
    expect(drawer.shadow.querySelector("li.file")).not.toBeNull();
  });

  it("a 409 reload-required turns writes off and shows 'This review is now for PR #Y'", async () => {
    api.state.mockResolvedValue(state());
    drawer = new Drawer();
    document.body.append(drawer.host);
    void drawer.load();
    await flush();
    const handler = api.onReloadRequired.mock.calls.at(-1)![0] as (pr: number | null) => void;
    handler(9);
    expect(drawer.shadow.querySelector(".banner")!.parentElement!.textContent).toContain("This review is now for PR #9");
    expect(drawer.shadow.querySelector<HTMLButtonElement>("header button.reload")).not.toBeNull();
    expect((drawer.shadow.querySelector(".submit, button.submit") as HTMLButtonElement | null)?.disabled ?? true).toBe(true);
  });
});
