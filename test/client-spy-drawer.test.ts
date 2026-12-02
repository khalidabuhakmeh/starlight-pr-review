// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiState } from "../src/shared/api.js";

const api = { status: vi.fn(), state: vi.fn(), threads: vi.fn(), classify: vi.fn() };
vi.mock("../src/client/api.js", () => ({
  api: new Proxy({}, { get: (_t, k: string) => (api as any)[k] }),
  isMock: () => false,
  bootstrap: async () => ({ secret: "s", prefix: "/__pr-review" }),
}));
const { Drawer } = await import("../src/client/drawer.js");
const { clearSourceOnly } = await import("../src/client/rendered.js");

class MockIO {
  static all: MockIO[] = [];
  els = new Set<Element>();
  constructor(public cb: (es: IntersectionObserverEntry[]) => void, public opts: IntersectionObserverInit = {}) { MockIO.all.push(this); }
  observe(e: Element) { this.els.add(e); }
  unobserve(e: Element) { this.els.delete(e); }
  disconnect() { this.els.clear(); }
}
const live = () => MockIO.all.filter((o) => o.els.size);
const band = () => live().slice(-3)[0]!; // the anchor-line observer of the latest build (three per build: line, band, visibility)
const inBand = (el: Element, top = 100) => band().cb([{ target: el, isIntersecting: true, intersectionRatio: 1, boundingClientRect: { top, height: 120 } } as unknown as IntersectionObserverEntry]);
const outOfBand = (el: Element) => band().cb([{ target: el, isIntersecting: false, intersectionRatio: 0, boundingClientRect: { top: -50 } } as unknown as IntersectionObserverEntry]);

const P = "src/content/docs/x/page.md";
const hunk = (index: number, start: number, extra: Record<string, unknown> = {}) => ({ index, newStart: start, newEnd: start + 1, addedLines: [start], removed: [], sectionHeadingLine: index < 2 ? 1 : 12, sectionTitle: index < 2 ? "Intro" : "Later", fingerprint: `h${index}`.padEnd(20, "0"), viewed: false, ...extra });
const state = (): ApiState =>
  ({
    status: { enabled: true }, repo: "o/r", dryRun: true, reviewId: null, rounds: [], drafts: [], progress: { viewed: 0, total: 3 },
    pr: { number: 7, title: "T", author: "a", url: "https://github.com/o/r/pull/7", headRefOid: "h", baseRefName: "main", labels: [] },
    prAuthor: { login: "a", avatarUrl: "" }, viewer: { login: "a", avatarUrl: "" }, drift: { ok: true, localHead: "h", prHead: "h", checkedAt: null },
    files: [{ path: P, status: "modified", additions: 3, deletions: 0, isPage: true, url: "/x/page/", diffUrl: "https://x", viewed: false, githubViewed: null, title: "Page", hunks: [hunk(0, 5), hunk(1, 15), hunk(2, 25)] }],
  }) as unknown as ApiState;
const HTML = `<main>
  <p id="a" data-pr-src="${P}" data-pr-lines="5-6">first</p>
  <p id="b" data-pr-src="${P}" data-pr-lines="15-16">second</p>
  <starlight-tabs><ul role="tablist"><li><a role="tab" id="t1">One</a></li><li><a role="tab" id="t2">Two</a></li></ul>
    <div role="tabpanel" aria-labelledby="t1"><p>shown</p></div>
    <div role="tabpanel" aria-labelledby="t2" hidden><p id="c" data-pr-src="${P}" data-pr-lines="25-26">in another tab</p></div></starlight-tabs>
</main>`;

const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0)); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let drawer: InstanceType<typeof Drawer> | undefined;
const mount = async () => {
  history.replaceState(null, "", "/x/page/");
  document.body.innerHTML = HTML;
  // the page elements have geometry in a real browser; jsdom has none
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(function (this: HTMLElement) {
    return (this.closest("[hidden]") ? [] : [{}]) as unknown as DOMRectList;
  });
  api.status.mockResolvedValue({ enabled: true });
  api.state.mockResolvedValue(state());
  api.threads.mockResolvedValue({ threads: [], reviews: [], comments: [], fetchedAt: "", cached: false });
  api.classify.mockResolvedValue({ kind: "line" });
  drawer = new Drawer();
  document.body.append(drawer.host);
  void drawer.load();
  await flush();
  return drawer;
};
beforeEach(() => {
  MockIO.all = [];
  sessionStorage.clear();
  localStorage.clear();
  clearSourceOnly();
  Object.values(api).forEach((m) => m.mockReset());
  vi.stubGlobal("IntersectionObserver", MockIO);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} });
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ path: P, hunks: [] }))));
  vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => setTimeout(() => f(0), 0));
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  drawer?.destroy();
  drawer = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const rows = (d: { shadow: ShadowRoot }) => [...d.shadow.querySelectorAll<HTMLElement>("li.change")];
const currentHunks = (d: { shadow: ShadowRoot }) => rows(d).filter((r) => r.getAttribute("aria-current") === "true").map((r) => r.dataset.hunk);
const key = (k: string) => document.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, composed: true }));

describe("the drawer follows the page", () => {
  it("observes the visible changed blocks only: a block in a hidden tab is skipped", async () => {
    await mount();
    expect([...band().els].map((e) => e.id)).toEqual(["a", "b"]);
  });

  it("marks the current change's row with aria-current, plus its section, and moves it as the reader scrolls", async () => {
    const d = await mount();
    expect(currentHunks(d)).toEqual([]);
    inBand(document.getElementById("a")!);
    await sleep(30);
    expect(currentHunks(d)).toEqual(["0"]);
    expect(rows(d)[0]!.closest("li.section")!.hasAttribute("data-current")).toBe(true);
    expect(d.shadow.querySelector("li.file.current")).not.toBeNull(); // the page's own tint stays
    outOfBand(document.getElementById("a")!);
    inBand(document.getElementById("b")!);
    await sleep(400);
    expect(currentHunks(d)).toEqual(["1"]);
  });

  it("never announces: the live region is untouched by scrolling", async () => {
    const d = await mount();
    const live = d.shadow.querySelector(".sr-only[aria-live=polite]")!;
    const before = live.textContent;
    inBand(document.getElementById("a")!);
    await sleep(30);
    expect(live.textContent).toBe(before);
    expect(d.shadow.querySelectorAll("[aria-live]")).toHaveLength(1);
  });

  it("a collapsed file only keeps its own tint: nothing is expanded for the reader", async () => {
    const d = await mount();
    d.shadow.querySelector<HTMLButtonElement>("li.file .twisty")!.click(); // collapse
    expect(rows(d)).toHaveLength(0);
    inBand(document.getElementById("a")!);
    await sleep(30);
    expect(rows(d)).toHaveLength(0);
    expect(d.shadow.querySelector("li.file .twisty")!.getAttribute("aria-expanded")).toBe("false");
    d.shadow.querySelector<HTMLButtonElement>("li.file .twisty")!.click(); // expand: the mark is already there
    expect(currentHunks(d)).toEqual(["0"]);
  });

  it("keeps the row in view (block: nearest), unless the pointer is over the drawer", async () => {
    const d = await mount();
    const spy = Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>;
    spy.mockClear();
    inBand(document.getElementById("a")!);
    await sleep(30);
    expect(spy.mock.calls.some((c) => c[0]?.block === "nearest")).toBe(true);
    spy.mockClear();
    d.shadow.querySelector("aside.drawer")!.dispatchEvent(new Event("pointerenter"));
    outOfBand(document.getElementById("a")!);
    inBand(document.getElementById("b")!);
    await sleep(400);
    expect(currentHunks(d)).toEqual(["1"]); // still marked
    expect(spy.mock.calls.some((c) => c[0]?.block === "nearest")).toBe(false); // but not moved under the pointer
  });
});

describe("navigation makes a change current at once", () => {
  it("j and k", async () => {
    const d = await mount();
    key("j");
    await sleep(20);
    expect(currentHunks(d)).toHaveLength(1);
    const first = currentHunks(d)[0];
    key("j");
    await sleep(20);
    expect(currentHunks(d)).toHaveLength(1);
    expect(currentHunks(d)[0]).not.toBe(first);
    key("k");
    await sleep(20);
    expect(currentHunks(d)[0]).toBe(first);
  });
  it("clicking a change row", async () => {
    const d = await mount();
    rows(d)[1]!.querySelector<HTMLButtonElement>("button.change-link")!.click();
    await sleep(30);
    expect(currentHunks(d)).toEqual(["1"]);
    // and the spy does not fight it while the page is still scrolling to it
    inBand(document.getElementById("a")!);
    await sleep(50);
    expect(currentHunks(d)).toEqual(["1"]);
  });
  it("'Show on page' from the modal", async () => {
    const d = await mount();
    rows(d)[1]!.querySelector<HTMLButtonElement>(".change-diff-btn")!.click();
    await flush();
    d.shadow.querySelector<HTMLButtonElement>(".dm .show-on-page")!.click();
    await sleep(30);
    expect(currentHunks(d)).toEqual(["1"]);
  });
});

describe("paused while the diff modal is open", () => {
  it("ignores scrolling, then catches up when it closes", async () => {
    const d = await mount();
    rows(d)[0]!.querySelector<HTMLButtonElement>(".change-diff-btn")!.click();
    await flush();
    expect(d.shadow.querySelector(".dm")).not.toBeNull();
    inBand(document.getElementById("b")!);
    await sleep(400);
    expect(currentHunks(d)).toEqual([]);
    d.shadow.querySelector<HTMLButtonElement>(".dm-close")!.click();
    await sleep(400);
    expect(currentHunks(d)).toEqual(["1"]);
  });
});
