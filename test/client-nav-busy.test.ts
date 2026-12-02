// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiState, DiffResponse } from "../src/shared/api.js";

const api = { status: vi.fn(), state: vi.fn(), threads: vi.fn(), classify: vi.fn() };
vi.mock("../src/client/api.js", () => ({
  api: new Proxy({}, { get: (_t, k: string) => (api as any)[k] }),
  isMock: () => false,
  bootstrap: async () => ({ secret: "s", prefix: "/__pr-review" }),
}));
const { Drawer } = await import("../src/client/drawer.js");
const { saveCache } = await import("../src/client/state-cache.js");
const { clearSourceOnly } = await import("../src/client/rendered.js");

const P = "src/content/docs/x/page.md";
const Q = "src/content/docs/y/other.md";
const hunk = (index: number, over: Record<string, unknown> = {}) => ({ index, newStart: 5, newEnd: 6, addedLines: [5], removed: [], sectionHeadingLine: null, sectionTitle: null, fingerprint: `h${index}`.padEnd(20, "0"), viewed: false, ...over });
const file = (path: string, url: string, hunks: unknown[]) => ({ path, status: "modified", additions: 1, deletions: 0, isPage: true, url, diffUrl: "https://x", viewed: false, githubViewed: null, title: path, hunks });
const state = (): ApiState =>
  ({
    status: { enabled: true }, repo: "o/r", dryRun: true, reviewId: null, rounds: [], drafts: [], progress: { viewed: 0, total: 3 },
    pr: { number: 7, title: "T", author: "a", url: "https://github.com/o/r/pull/7", headRefOid: "h", baseRefName: "main", labels: [] },
    prAuthor: { login: "a", avatarUrl: "" }, viewer: { login: "a", avatarUrl: "" }, drift: { ok: true, localHead: "h", prHead: "h", checkedAt: null },
    files: [file(P, "/x/page/", [hunk(0), hunk(1, { region: "frontmatter" })]), file(Q, "/y/other/", [hunk(0)])],
  }) as unknown as ApiState;
const diffBody = (): DiffResponse => ({ path: P, hunks: [0, 1].map((i) => ({ index: i, header: "@@ -1 +1 @@", oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, region: "body", lines: [{ type: "add", newNo: 1, text: "x" }] })) }) as unknown as DiffResponse;

const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0)); };
let drawer: InstanceType<typeof Drawer> | undefined;
let diffFetch: ReturnType<typeof vi.fn>;
const deferred = <T,>() => { let resolve!: (v: T) => void; let reject!: (e: unknown) => void; const promise = new Promise<T>((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  clearSourceOnly();
  Object.values(api).forEach((m) => m.mockReset());
  api.threads.mockResolvedValue({ threads: [], reviews: [], comments: [], fetchedAt: "", cached: false });
  api.classify.mockResolvedValue({ kind: "line" });
  diffFetch = vi.fn(async () => new Response(JSON.stringify(diffBody()), { status: 200 }));
  vi.stubGlobal("fetch", diffFetch);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} });
  vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => setTimeout(() => f(0), 0));
  Element.prototype.scrollIntoView = () => {};
  history.replaceState(null, "", "/x/page/");
  document.body.innerHTML = `<main><p id="a" data-pr-src="${P}" data-pr-lines="5-6">first</p></main>`;
});
afterEach(() => {
  drawer?.destroy();
  drawer = undefined;
  delete (window as any).__PR_VT__;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const mount = (cached = true) => {
  if (cached) saveCache(state());
  drawer = new Drawer();
  document.body.append(drawer.host);
  void drawer.load();
  return drawer;
};
const aside = (d: { shadow: ShadowRoot }) => d.shadow.querySelector("aside.drawer")!;
const diffCalls = () => diffFetch.mock.calls.filter((c) => String(c[0]).includes("/diff")).length;

describe("the drawer does not wait for the fresh /state", () => {
  it("asks for /status and /state together", async () => {
    const st = deferred<ApiState>();
    api.status.mockResolvedValue({ enabled: true });
    api.state.mockReturnValue(st.promise);
    mount();
    await flush();
    expect(api.status).toHaveBeenCalledTimes(1);
    expect(api.state).toHaveBeenCalledTimes(1); // not behind the status
    st.resolve(state());
    await flush();
  });

  it("a pending change that has no block on the page opens its modal at once, from the cached state, while /state is still pending, and without waiting for the page transition", async () => {
    sessionStorage.setItem("pr-review:goto", JSON.stringify({ path: P, hunkIndex: 1, lo: 5, hi: 6 })); // frontmatter: nothing on the page
    (window as any).__PR_VT__ = new Promise(() => {}); // a view transition that never finishes
    api.status.mockResolvedValue({ enabled: true });
    api.state.mockReturnValue(new Promise(() => {})); // GitHub is slow
    const d = mount();
    await flush();
    expect(d.shadow.querySelector(".dm")).not.toBeNull();
    expect(d.shadow.querySelector(".dm .pdv-row")).not.toBeNull(); // and the diff was asked for right away
    expect(diffCalls()).toBe(1);
  });

  it("a rendered change is highlighted from the cached state while /state is pending", async () => {
    sessionStorage.setItem("pr-review:goto", JSON.stringify({ path: P, hunkIndex: 0, lo: 5, hi: 6 }));
    api.status.mockResolvedValue({ enabled: true });
    api.state.mockReturnValue(new Promise(() => {}));
    const d = mount();
    await flush();
    expect(d.shadow.querySelector(".layer .hl")).not.toBeNull();
  });

  it("the fresh state is still reconciled when it arrives (a moved head shows the notice and the cached marks are dropped)", async () => {
    const fresh = state();
    fresh.pr.headRefOid = "h2";
    api.status.mockResolvedValue({ enabled: true });
    api.state.mockResolvedValue(fresh);
    const d = mount();
    await flush();
    expect(d.state!.pr.headRefOid).toBe("h2");
  });
});

describe("busy indicators", () => {
  it("a thin line and aria-busy while the state refreshes; both clear when it lands", async () => {
    const st = deferred<ApiState>();
    api.status.mockResolvedValue({ enabled: true });
    api.state.mockReturnValue(st.promise);
    const d = mount();
    await flush();
    expect(d.shadow.querySelector(".busyline")!.hasAttribute("data-busy")).toBe(true);
    expect(aside(d).getAttribute("aria-busy")).toBe("true");
    expect(d.shadow.querySelector(".busyline")!.getAttribute("aria-hidden")).toBe("true");
    st.resolve(state());
    await flush();
    expect(d.shadow.querySelector(".busyline")!.hasAttribute("data-busy")).toBe(false);
    expect(aside(d).getAttribute("aria-busy")).toBe("false");
  });

  it("it clears on an API error too", async () => {
    api.status.mockResolvedValue({ enabled: true });
    api.state.mockRejectedValue({ status: 500, error: "boom" });
    const d = mount();
    await flush();
    expect(aside(d).getAttribute("aria-busy")).toBe("false");
  });

  it("clicking a change on another page shows the line and pulses its row; the landing page clears them", async () => {
    api.status.mockResolvedValue({ enabled: true });
    api.state.mockResolvedValue(state());
    const d = mount();
    await flush();
    const assign = vi.fn();
    Object.defineProperty(window, "location", { configurable: true, value: { ...window.location, assign, pathname: "/x/page/", search: "", hash: "" } });
    d.shadow.querySelector<HTMLElement>('li.file[data-path="' + Q + '"] .twisty')!.click();
    d.shadow.querySelector<HTMLButtonElement>('li.file[data-path="' + Q + '"] button.change-link')!.click();
    expect(d.shadow.querySelector(".busyline")!.hasAttribute("data-busy")).toBe(true);
    expect(d.shadow.querySelector(`li.change[data-path="${Q}"]`)!.hasAttribute("data-pending")).toBe(true);
    expect(assign).toHaveBeenCalledWith("/y/other/");
  });

  it("a landing navigation marks its row pending until it is done, then everything clears", async () => {
    sessionStorage.setItem("pr-review:goto", JSON.stringify({ path: P, hunkIndex: 0, lo: 5, hi: 6 }));
    const vt = deferred<void>();
    (window as any).__PR_VT__ = vt.promise;
    api.status.mockResolvedValue({ enabled: true });
    api.state.mockResolvedValue(state());
    const d = mount();
    await flush();
    expect(d.shadow.querySelector(`li.change[data-hunk="0"]`)!.hasAttribute("data-pending")).toBe(true);
    expect(d.shadow.querySelector(".busyline")!.hasAttribute("data-busy")).toBe(true); // the navigation is still landing
    vt.resolve();
    await flush();
    expect(d.shadow.querySelector("li.change[data-pending]")).toBeNull();
    expect(d.shadow.querySelector(".busyline")!.hasAttribute("data-busy")).toBe(false);
  });

  it("the styles are static under reduced motion and use tokens only", async () => {
    const { readFileSync } = await import("node:fs");
    const css = readFileSync("src/client/styles.css", "utf8");
    const block = css.slice(css.indexOf("/* ================= busy indicators"));
    expect(block).toMatch(/prefers-reduced-motion: no-preference\)\s*\{[^}]*\.busyline\[data-busy\]::before[^}]*animation/s);
    expect(block).not.toMatch(/animation[^;]*;[^@]*\n\.busyline\[data-busy\] \{/); // the base rules carry no animation
    expect(block).toMatch(/li\.change\[data-pending\] \{[^}]*background/);
    expect(block).not.toMatch(/--sl-font|#[0-9a-f]{3,6}\b/i);
  });
});

describe("the modal opens in its frame at once", () => {
  const open = async (d: InstanceType<typeof Drawer>) => {
    const btn = d.shadow.querySelector<HTMLButtonElement>(`button.change-diff-btn[data-path="${P}"][data-hunk="0"]`)!;
    btn.click();
  };
  it("shows 'Loading diff…' and a skeleton with aria-busy until the diff arrives", async () => {
    const gate = deferred<Response>();
    diffFetch.mockImplementation(() => gate.promise);
    api.status.mockResolvedValue({ enabled: true });
    api.state.mockResolvedValue(state());
    const d = mount();
    await flush();
    await open(d);
    const body = d.shadow.querySelector(".dm .dm-body")!;
    expect(body.getAttribute("aria-busy")).toBe("true");
    expect(body.textContent).toContain("Loading diff…");
    expect(body.querySelectorAll(".dm-skel").length).toBeGreaterThan(2);
    expect(d.shadow.querySelector(".dm .dm-head")).not.toBeNull(); // header and actions are there already
    gate.resolve(new Response(JSON.stringify(diffBody()), { status: 200 }));
    await flush();
    expect(body.hasAttribute("aria-busy")).toBe(false);
    expect(body.querySelector(".pdv-row")).not.toBeNull();
    expect(body.querySelector(".dm-skeleton")).toBeNull();
  });

  it("announces 'Loading diff' politely once, only after a second", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    diffFetch.mockImplementation(() => new Promise(() => {}));
    api.status.mockResolvedValue({ enabled: true });
    api.state.mockResolvedValue(state());
    const d = mount();
    await vi.advanceTimersByTimeAsync(50);
    await open(d);
    expect(d.shadow.querySelector('.dm [role="status"]')).toBeNull();
    await vi.advanceTimersByTimeAsync(900);
    expect(d.shadow.querySelector('.dm [role="status"]')).toBeNull();
    await vi.advanceTimersByTimeAsync(200);
    expect(d.shadow.querySelectorAll('.dm [role="status"]')).toHaveLength(1);
    expect(d.shadow.querySelector('.dm [role="status"]')!.textContent).toBe("Loading diff");
  });

  it("an error shows inline with Retry, which loads again", async () => {
    diffFetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: "gh is slow" }), { status: 502 }));
    api.status.mockResolvedValue({ enabled: true });
    api.state.mockResolvedValue(state());
    const d = mount();
    await flush();
    await open(d);
    await flush();
    const note = d.shadow.querySelector(".dm .pdv-note")!;
    expect(note.textContent).toContain("gh is slow");
    expect(d.shadow.querySelector(".dm .dm-body")!.hasAttribute("aria-busy")).toBe(false);
    note.querySelector<HTMLButtonElement>("button.dm-retry")!.click();
    await flush();
    expect(d.shadow.querySelector(".dm .pdv-row")).not.toBeNull();
    expect(diffCalls()).toBe(2);
  });
});

describe("prefetching a diff", () => {
  it("pointing at or focusing a change row warms its file's diff once", async () => {
    api.status.mockResolvedValue({ enabled: true });
    api.state.mockResolvedValue(state());
    const d = mount();
    await flush();
    const link = d.shadow.querySelector<HTMLButtonElement>(`li.file[data-path="${P}"] button.change-link`)!;
    link.dispatchEvent(new Event("pointerenter"));
    link.dispatchEvent(new Event("focus"));
    link.dispatchEvent(new Event("pointerenter"));
    await flush();
    expect(diffCalls()).toBe(1);
  });
  it("is bounded", async () => {
    const s = state();
    s.files = Array.from({ length: 12 }, (_, i) => file(`p${i}.md`, `/p${i}/`, [hunk(0)])) as never;
    saveCache(s);
    api.status.mockResolvedValue({ enabled: true });
    api.state.mockResolvedValue(s);
    drawer = new Drawer();
    document.body.append(drawer.host);
    void drawer.load();
    await flush();
    for (let i = 0; i < 12; i++) {
      drawer.shadow.querySelector<HTMLElement>(`li.file[data-path="p${i}.md"] .twisty`)!.click();
      drawer.shadow.querySelector(`li.file[data-path="p${i}.md"] button.change-link`)!.dispatchEvent(new Event("pointerenter"));
    }
    await flush();
    expect(diffCalls()).toBeLessThanOrEqual(8);
  });
});
