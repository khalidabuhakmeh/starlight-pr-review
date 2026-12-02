// @vitest-environment jsdom
// Drawer.runGoto after a cross-page navigation: the head script has already scrolled (approximately, with the DEFAULT offset
// rule); once the site's client adapter is loaded the drawer corrects the position, but only by a bounded amount.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiState } from "../src/shared/api.js";

const api = { status: vi.fn(), state: vi.fn(), threads: vi.fn() };
vi.mock("../src/client/api.js", () => ({
  api: new Proxy({}, { get: (_t, k: string) => (api as any)[k] }),
  isMock: () => false,
  bootstrap: async () => ({ secret: "s", prefix: "/__pr-review" }),
}));
const { Drawer } = await import("../src/client/drawer.js");
const { installClientAdapter } = await import("../src/client/adapter.js");
const { anchorOffset, anchorY } = await import("../src/client/spy.js");

const P = "src/content/docs/x/page.mdx";
const state = (): ApiState =>
  ({
    status: { enabled: true }, repo: "o/r", dryRun: true, reviewId: null, rounds: [], drafts: [], progress: { viewed: 0, total: 0 },
    pr: { number: 7, title: "T", author: "a", url: "https://github.com/o/r/pull/7", headRefOid: "h", baseRefName: "main", labels: [] },
    prAuthor: { login: "a", avatarUrl: "" }, viewer: { login: "a", avatarUrl: "" }, drift: { ok: true, localHead: "h", prHead: "h", checkedAt: null },
    files: [{ path: P, status: "modified", additions: 1, deletions: 0, isPage: true, url: "/x/page/", diffUrl: "https://x", hunks: [], viewed: false, githubViewed: null }],
  }) as unknown as ApiState;
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0)); };
let drawer: InstanceType<typeof Drawer> | undefined;
// where the reading anchor puts a (zero-height) block's top in jsdom: the anchor line less the minimum offset
const ANCHOR_TOP = anchorY(0, innerHeight) - anchorOffset(0);
const instantScrolls = () => (Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>).mock.calls.filter((c) => c[0]?.behavior === "instant").length;

/** A code block of 4 source lines rendered as 3 (".cl"); the closure adapter's offset is total - rendered + extra. */
const mount = async (opts: { extra: number; delta: number; early: boolean }) => {
  history.replaceState(null, "", "/x/page/");
  document.body.innerHTML = `<div id="ec" data-pr-src="${P}" data-pr-lines="20-25" data-pr-code-lines="4" data-pr-first="x"><span class="cl" id="l0">a</span><span class="cl" id="l1">b</span><span class="cl" id="l2">c</span></div>`;
  const extra = opts.extra; // a closure variable: it cannot survive being turned into source text
  installClientAdapter({ codeLineSelector: ".cl", codeLineOffset: (total: number, rendered: number) => total - rendered + extra });
  // where the line is on screen after the head script's early scroll: `delta` px away from the centre
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const top = this.id === "l1" ? ANCHOR_TOP + opts.delta : 0;
    return { top, bottom: top, left: 0, right: 0, width: 0, height: 0, x: 0, y: top, toJSON() {} } as DOMRect;
  });
  (window as any).__PR_EARLY__ = opts.early;
  // lines 20-25: 20 + 1 + i + (4-3) + extra. With extra=2, line 25 is i=1 ("l1"); the default rule (extra=0) would have picked i=3 -> none/other
  sessionStorage.setItem("pr-review:goto", JSON.stringify({ path: P, hunkIndex: -1, lo: 25, hi: 25 }));
  api.status.mockResolvedValue({ enabled: true });
  api.state.mockResolvedValue(state());
  api.threads.mockResolvedValue({ threads: [], reviews: [], comments: [], fetchedAt: "", cached: false });
  drawer = new Drawer();
  document.body.append(drawer.host);
  void drawer.load();
  await flush();
};
beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal("scrollBy", vi.fn());
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} });
  vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => setTimeout(() => f(0), 0));
});
afterEach(() => {
  drawer?.destroy();
  drawer = undefined;
  delete (window as any).__PR_EARLY__;
  delete (window as any).__PR_METRICS__;
  installClientAdapter();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Drawer.runGoto corrects the head script's approximate position", () => {
  it("an error above the 24px threshold is corrected, by exactly the drift (closure-based adapter offset found the right line)", async () => {
    await mount({ extra: 2, delta: 60, early: true });
    expect(scrollBy).toHaveBeenCalledTimes(1);
    expect(scrollBy).toHaveBeenCalledWith({ top: 60, behavior: "instant" });
    expect((window as any).__PR_METRICS__.driftPx).toBe(60);
    expect(drawer!.shadow.querySelector(".hl")).not.toBeNull(); // and the highlight is on the adapter's line
  });
  it("an error below the threshold is left alone", async () => {
    await mount({ extra: 2, delta: 20, early: true });
    expect(scrollBy).not.toHaveBeenCalled();
    expect(instantScrolls()).toBe(0);
  });
  it("an error beyond the bound (over 400px) is never a second full scroll", async () => {
    await mount({ extra: 2, delta: 600, early: true });
    expect(scrollBy).not.toHaveBeenCalled();
  });
  it("without an early scroll the drawer does the one scroll itself, aligned to the anchor", async () => {
    await mount({ extra: 2, delta: 60, early: false });
    expect(scrollBy).not.toHaveBeenCalled();
    expect(instantScrolls()).toBe(1);
    expect((Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>).mock.calls.find((c) => c[0]?.behavior === "instant")![0]).toEqual({ block: "start", behavior: "instant" });
  });
  it("any target uses the same 24px threshold, now that every placement shares the anchor", async () => {
    history.replaceState(null, "", "/x/page/");
    document.body.innerHTML = `<p id="para" data-pr-src="${P}" data-pr-lines="25-25">x</p>`;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const top = this.id === "para" ? ANCHOR_TOP + 30 : 0;
      return { top, bottom: top, left: 0, right: 0, width: 0, height: 0, x: 0, y: top, toJSON() {} } as DOMRect;
    });
    (window as any).__PR_EARLY__ = true;
    sessionStorage.setItem("pr-review:goto", JSON.stringify({ path: P, hunkIndex: -1, lo: 25, hi: 25 }));
    api.status.mockResolvedValue({ enabled: true });
    api.state.mockResolvedValue(state());
    api.threads.mockResolvedValue({ threads: [], reviews: [], comments: [], fetchedAt: "", cached: false });
    drawer = new Drawer();
    document.body.append(drawer.host);
    void drawer.load();
    await flush();
    expect(scrollBy).toHaveBeenCalledWith({ top: 30, behavior: "instant" }); // 30px > 24px
  });
});
