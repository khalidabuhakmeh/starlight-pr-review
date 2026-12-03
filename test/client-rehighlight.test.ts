// @vitest-environment jsdom
// `h` replays the page highlight of the current change.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiState } from "../src/shared/api.js";
import { shortcutFor } from "../src/client/keys.js";

const api = { status: vi.fn(), state: vi.fn(), threads: vi.fn(), classify: vi.fn(), viewed: vi.fn() };
vi.mock("../src/client/api.js", () => ({
  api: new Proxy({}, { get: (_t, k: string) => (api as any)[k] }),
  isMock: () => false,
  bootstrap: async () => ({ secret: "s", prefix: "/__pr-review" }),
}));
const { Drawer } = await import("../src/client/drawer.js");
const { readCursor } = await import("../src/client/nav.js");
const { clearSourceOnly } = await import("../src/client/rendered.js");

describe("shortcutFor: h", () => {
  const ev = (key: string, extra: Record<string, unknown> = {}) => ({ key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, defaultPrevented: false, isComposing: false, ...extra }) as any;
  it("h means highlight", () => expect(shortcutFor(ev("h"))).toBe("highlight"));
  it("Shift+H does nothing", () => {
    expect(shortcutFor(ev("H", { shiftKey: true }))).toBeNull();
    expect(shortcutFor(ev("h", { shiftKey: true }))).toBeNull();
  });
  it("Ctrl, Cmd or Alt keep h for the OS and the browser", () => {
    for (const m of ["ctrlKey", "metaKey", "altKey"]) expect(shortcutFor(ev("h", { [m]: true }))).toBeNull();
  });
  it("never while typing", () => {
    for (const tag of ["input", "textarea", "select"]) expect(shortcutFor(ev("h", { target: document.createElement(tag) }))).toBeNull();
    const ce = document.createElement("div");
    ce.setAttribute("contenteditable", "true");
    expect(shortcutFor(ev("h", { target: ce }))).toBeNull();
    expect(shortcutFor(ev("h", { composedPath: () => [document.createElement("textarea")] }))).toBeNull(); // through a shadow root
  });
  it("never with a dialog open, or while composing, or once handled", () => {
    expect(shortcutFor(ev("h"), true)).toBeNull();
    expect(shortcutFor(ev("h", { isComposing: true }))).toBeNull();
    expect(shortcutFor(ev("h", { defaultPrevented: true }))).toBeNull();
  });
});

const P = "src/content/docs/x/page.md";
const Q = "src/content/docs/y/other.md";
const hunk = (index: number, over: Record<string, unknown> = {}) => ({ index, newStart: 5 + index * 10, newEnd: 6 + index * 10, addedLines: [5], removed: [], sectionHeadingLine: null, sectionTitle: null, fingerprint: `h${index}`.padEnd(20, "0"), viewed: false, ...over });
const file = (path: string, url: string, hunks: unknown[]) => ({ path, status: "modified", additions: 1, deletions: 0, isPage: true, url, diffUrl: "https://x", viewed: false, githubViewed: null, title: path, hunks });
const state = (): ApiState =>
  ({
    status: { enabled: true }, repo: "o/r", dryRun: true, reviewId: null, rounds: [], drafts: [], progress: { viewed: 0, total: 5 },
    pr: { number: 7, title: "T", author: "a", url: "https://github.com/o/r/pull/7", headRefOid: "h", baseRefName: "main", labels: [] },
    prAuthor: { login: "a", avatarUrl: "" }, viewer: { login: "a", avatarUrl: "" }, drift: { ok: true, localHead: "h", prHead: "h", checkedAt: null },
    files: [file(P, "/x/page/", [hunk(0), hunk(1), hunk(2, { region: "frontmatter" })]), file(Q, "/y/other/", [hunk(0)])],
  }) as unknown as ApiState;
const HTML = `<main><p id="b0" data-pr-src="${P}" data-pr-lines="5-6">zero</p><p id="b1" data-pr-src="${P}" data-pr-lines="15-16">one</p>
  <details id="dt"><summary>more</summary></details>
  <starlight-tabs><ul role="tablist"><li><a role="tab" id="t1">One</a></li><li><a role="tab" id="t2">Two</a></li></ul>
   <div role="tabpanel" aria-labelledby="t1"><p>shown</p></div><div role="tabpanel" aria-labelledby="t2" hidden><p id="b3" data-pr-src="${P}" data-pr-lines="35-36">in tab two</p></div></starlight-tabs></main>`;

const flush = async () => void (await vi.advanceTimersByTimeAsync(20)); // fake timers throughout: no real sleeps
let drawer: InstanceType<typeof Drawer> | undefined;
const mount = async (s = state(), html = HTML) => {
  history.replaceState(null, "", "/x/page/");
  document.body.innerHTML = html;
  api.status.mockResolvedValue({ enabled: true });
  api.state.mockResolvedValue(s);
  drawer = new Drawer();
  document.body.append(drawer.host);
  void drawer.load();
  await flush();
  return drawer;
};
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  MockIO.all = [];
  vi.stubGlobal("IntersectionObserver", MockIO);
  sessionStorage.clear();
  localStorage.clear();
  clearSourceOnly();
  Object.values(api).forEach((m) => m.mockReset());
  api.threads.mockResolvedValue({ threads: [], reviews: [], comments: [], fetchedAt: "", cached: false });
  api.viewed.mockResolvedValue({ files: [], progress: { viewed: 0, total: 5 } });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} });
  vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => setTimeout(() => f(0), 0));
  Element.prototype.scrollIntoView = vi.fn();
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(function (this: HTMLElement) {
    return (this.closest("[hidden]") ? [] : [{}]) as unknown as DOMRectList; // jsdom has no layout: visible blocks have a box
  });
});
afterEach(() => {
  drawer?.destroy();
  drawer = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
class MockIO {
  static all: MockIO[] = [];
  els = new Set<Element>();
  constructor(public cb: (es: IntersectionObserverEntry[]) => void, public opts: IntersectionObserverInit = {}) { MockIO.all.push(this); }
  observe(e: Element) { this.els.add(e); }
  unobserve(e: Element) { this.els.delete(e); }
  disconnect() { this.els.clear(); }
}
/** the scroll-spy's anchor-line observer (three per build: line, band, visibility): report a block crossing the anchor line */
const crosses = (el: Element, on: boolean) => {
  const line = MockIO.all.filter((o) => o.els.size).slice(-3)[0]!;
  line.cb([{ target: el, isIntersecting: on, intersectionRatio: on ? 1 : 0, boundingClientRect: { top: 100, height: 100 } } as unknown as IntersectionObserverEntry]);
};
const key = (k: string, init: KeyboardEventInit = {}) => document.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, composed: true, ...init }));
const boxes = (d: { shadow: ShadowRoot }) => d.shadow.querySelectorAll(".layer .hl");
const rowsOf = (d: { shadow: ShadowRoot }) => [...d.shadow.querySelectorAll<HTMLElement>("li.change")];
const pick = async (d: { shadow: ShadowRoot }, i: number) => {
  rowsOf(d)[i]!.querySelector<HTMLButtonElement>("button.change-link")!.click(); // arrive by a row click: cursor, pin and highlight
  await flush();
};
const banner = (d: { shadow: ShadowRoot }) => d.shadow.querySelector("header .banner.ok")?.textContent;

describe("h on the current change", () => {
  it("replays the highlight after it faded, without touching the current change, the cursor, history, viewed state or focus", async () => {
    const d = await mount();
    await vi.advanceTimersByTimeAsync(10);
    await pick(d, 1);
    await vi.advanceTimersByTimeAsync(10);
    expect(boxes(d)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(6000); // fully faded
    expect(boxes(d)).toHaveLength(0);
    const cursor = JSON.stringify(readCursor());
    const hist = history.length;
    const href = location.href;
    const active = document.activeElement;
    const nextToBe = rowsOf(d)[1]!.getAttribute("aria-current");
    key("h");
    await vi.advanceTimersByTimeAsync(10);
    expect(boxes(d)).toHaveLength(1);
    expect(JSON.stringify(readCursor())).toBe(cursor);
    expect(history.length).toBe(hist);
    expect(location.href).toBe(href);
    expect(document.activeElement).toBe(active);
    expect(rowsOf(d)[1]!.getAttribute("aria-current")).toBe(nextToBe);
    expect(rowsOf(d).filter((r) => r.getAttribute("aria-current") === "true")).toHaveLength(1);
    expect(api.viewed).not.toHaveBeenCalled();
  });

  it("aligns the page with the shared anchor geometry and brings the drawer's row into view", async () => {
    const d = await mount();
    await pick(d, 0);
    (Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>).mockClear();
    const rowScroll = vi.spyOn(rowsOf(d)[0]!, "scrollIntoView");
    key("h");
    await flush();
    const calls = (Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]);
    expect(calls).toContainEqual({ block: "start", behavior: "smooth" }); // alignToAnchor: the same path j/k use
    expect(rowScroll).toHaveBeenCalledWith(expect.objectContaining({ block: "nearest" }));
    expect(rowsOf(d)[0]!.hasAttribute("data-flash")).toBe(true); // a brief, calm emphasis on the row
  });

  it("pressing it twice quickly (mid-fade included) leaves exactly one highlight and one running timer set", async () => {
    const d = await mount();
    await vi.advanceTimersByTimeAsync(10);
    await pick(d, 1);
    key("h");
    key("h");
    await vi.advanceTimersByTimeAsync(10);
    expect(boxes(d)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(4600); // the box is fading now
    expect(d.shadow.querySelector(".hl")!.classList.contains("fade")).toBe(true);
    key("h");
    await vi.advanceTimersByTimeAsync(10);
    expect(boxes(d)).toHaveLength(1);
    expect(d.shadow.querySelector(".hl")!.classList.contains("fade")).toBe(false); // restarted: full strength again
    await vi.advanceTimersByTimeAsync(4600 + 1000);
    expect(boxes(d)).toHaveLength(0); // it still fades out on schedule, once
  });

  it("reveals a block in an inactive tab through the same hook navigation uses", async () => {
    const s = state();
    s.files[0]!.hunks = [hunk(0), hunk(1), hunk(3)] as never;
    sessionStorage.setItem("pr-review:cursor", JSON.stringify({ path: P, hunkIndex: 3 })); // the current change lives in the hidden second tab
    const d = await mount(s);
    const [pa, pb] = [...document.querySelectorAll<HTMLElement>("[role=tabpanel]")];
    document.getElementById("t2")!.addEventListener("click", () => { pa!.hidden = true; pb!.hidden = false; });
    expect(pb!.hidden).toBe(true);
    key("h");
    await flush();
    expect(pb!.hidden).toBe(false); // the tab was switched to show the block
    expect(boxes(d)).toHaveLength(1);
  });

  it("no current change at all: the info message every other shortcut uses", async () => {
    const s = state();
    s.files = [s.files[1]!] as never; // nothing of this page is in the review
    const d = await mount(s);
    key("h");
    await flush();
    expect(banner(d)).toBe("Click a change or press j to pick one first.");
    expect(boxes(d)).toHaveLength(0);
  });

  it("a cursor left on another page's file does not navigate anywhere: like v, c and d it acts on this page's nearest change", async () => {
    const d = await mount();
    sessionStorage.setItem("pr-review:cursor", JSON.stringify({ path: Q, hunkIndex: 0 }));
    const assign = vi.fn();
    Object.defineProperty(window, "location", { configurable: true, value: { ...window.location, assign, pathname: "/x/page/", href: location.href, search: "", hash: "" } });
    key("h");
    await flush();
    expect(assign).not.toHaveBeenCalled();
    expect(boxes(d)).toHaveLength(1);
  });

  it("a change with no block on the page (frontmatter): the same message", async () => {
    const d = await mount();
    sessionStorage.setItem("pr-review:cursor", JSON.stringify({ path: P, hunkIndex: 2 }));
    key("h");
    await flush();
    expect(banner(d)).toBe("This change isn't on this page. Press d to see its diff.");
  });

  it("reduced motion: the same highlight, drawn the same way, with only static styles", async () => {
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: q.includes("reduce"), addEventListener() {}, removeEventListener() {} }));
    const d = await mount();
    await pick(d, 0);
    d.shadow.querySelector(".hl")!.remove();
    key("h");
    await flush();
    expect(boxes(d)).toHaveLength(1);
    expect(Element.prototype.scrollIntoView).toHaveBeenCalledWith({ block: "start", behavior: "smooth" }); // the browser applies reduced motion to scroll-behaviour
    const { readFileSync } = await import("node:fs");
    const css = readFileSync("src/client/styles.css", "utf8");
    expect(css).toMatch(/\.hl \{ transition: none; \}/);
    expect(css).toMatch(/prefers-reduced-motion: no-preference\) \{ li\.change\[data-flash\][^}]*animation/);
    expect(css).toMatch(/li\.change\[data-flash\][^{]*\{ box-shadow/); // the static emphasis stays
  });

  it("works after destroy and a fresh mount, with nothing left behind", async () => {
    const d1 = await mount();
    await vi.advanceTimersByTimeAsync(10);
    await pick(d1, 0);
    key("h");
    d1.destroy();
    drawer = undefined;
    expect(document.querySelectorAll("pr-review-host")).toHaveLength(0);
    key("h"); // a dead drawer ignores it
    const d2 = await mount();
    await vi.advanceTimersByTimeAsync(10);
    await pick(d2, 1);
    key("h");
    await vi.advanceTimersByTimeAsync(10);
    expect(boxes(d2)).toHaveLength(1);
    expect(document.querySelectorAll("pr-review-host")).toHaveLength(1);
    d2.destroy();
    drawer = undefined;
    await vi.advanceTimersByTimeAsync(10000); // no timer fires into the destroyed drawer
    expect(vi.getTimerCount()).toBeLessThanOrEqual(1);
  });
});

describe("the replay scroll never changes the selection", () => {
  const current = (d: { shadow: ShadowRoot }) => rowsOf(d).filter((r) => r.getAttribute("aria-current") === "true").map((r) => r.dataset.hunk);
  it("while it scrolls past other changes, the current change and the cursor stay the same, during and after", async () => {
    const d = await mount();
    await pick(d, 0);
    window.dispatchEvent(new Event("wheel")); // the reader scrolled by hand: the navigation pin is released, the spy is free
    await flush();
    const cursor = JSON.stringify(readCursor());
    expect(current(d)).toEqual(["0"]);
    key("h");
    await flush();
    // the replay scroll sweeps other changes across the anchor line; each one would win the spy's choice if it were unpinned
    // (the fixture's only other visible changed block is b1: b3 sits in a hidden tab and is not observed)
    expect(MockIO.all.some((o) => o.els.has(document.getElementById("b1")!))).toBe(true);
    for (const round of [1, 2]) {
      crosses(document.getElementById("b0")!, false);
      crosses(document.getElementById("b1")!, true);
      await vi.advanceTimersByTimeAsync(400); // longer than the 250 ms dwell
      expect(current(d), `round ${round}`).toEqual(["0"]);
      expect(JSON.stringify(readCursor())).toBe(cursor);
      crosses(document.getElementById("b1")!, false); // it passes on again, and a second sweep follows
      await vi.advanceTimersByTimeAsync(10);
    }
    await vi.advanceTimersByTimeAsync(5000); // and long after the scroll settled
    expect(current(d)).toEqual(["0"]);
    expect(JSON.stringify(readCursor())).toBe(cursor);
  });

  it("the pin releases the way it does after j/k: on the reader's own scroll", async () => {
    const d = await mount();
    await pick(d, 0);
    key("h");
    await flush();
    crosses(document.getElementById("b1")!, true);
    await vi.advanceTimersByTimeAsync(400);
    expect(current(d)).toEqual(["0"]);
    window.dispatchEvent(new Event("wheel"));
    await vi.advanceTimersByTimeAsync(400);
    expect(current(d)).toEqual(["1"]); // the spy is back in charge
  });
});

describe("the row emphasis", () => {
  const tinted = (d: { shadow: ShadowRoot }) => rowsOf(d).filter((r) => r.hasAttribute("data-flash")).map((r) => r.dataset.hunk);
  it("replaying on row A and then on row B tints only B, and after the timeout neither", async () => {
    const d = await mount();
    await pick(d, 0);
    key("h");
    await flush();
    expect(tinted(d)).toEqual(["0"]);
    await pick(d, 1); // another change becomes current (the first row's timer is still running)
    key("h");
    await flush();
    expect(tinted(d)).toEqual(["1"]); // A was cleared, not left tinted
    await vi.advanceTimersByTimeAsync(1300);
    expect(tinted(d)).toEqual([]);
  });
  it("two quick presses on the same row leave it tinted once, then clear", async () => {
    const d = await mount();
    await pick(d, 0);
    key("h");
    key("h");
    await flush();
    expect(tinted(d)).toEqual(["0"]);
    await vi.advanceTimersByTimeAsync(1300);
    expect(tinted(d)).toEqual([]);
  });
  it("destroy() clears the emphasis and its timer", async () => {
    const d = await mount();
    await pick(d, 0);
    key("h");
    await flush();
    const row = rowsOf(d)[0]!;
    d.destroy();
    drawer = undefined;
    expect(row.hasAttribute("data-flash")).toBe(false);
    expect(vi.getTimerCount()).toBeLessThanOrEqual(1);
  });
});

describe("the help and the diff modal", () => {
  it("the help popover lists h", async () => {
    const d = await mount();
    d.shadow.querySelector<HTMLButtonElement>("button.help-btn")!.click();
    expect(d.shadow.querySelector(".help")!.innerHTML).toContain("<kbd>h</kbd> highlight the current change again");
  });
  it("in the diff modal, h re-emphasizes the hunk (scrolls it to the top, a brief emphasis); it does not reach the page", async () => {
    const d = await mount();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ path: P, hunks: [0, 1, 2].map((i) => ({ index: i, header: "@@ -1 +1 @@", oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, region: "body", lines: [{ type: "add", newNo: 1, text: "x" }] })) }))));
    rowsOf(d)[0]!.querySelector<HTMLButtonElement>(".change-diff-btn")!.click();
    await flush();
    const body = d.shadow.querySelector<HTMLElement>(".dm .dm-body")!;
    const scrollTo = vi.fn();
    body.scrollTo = scrollTo as never;
    const before = boxes(d).length;
    key("h");
    expect(scrollTo).toHaveBeenCalled();
    expect(body.querySelector(".pdv-frame")!.hasAttribute("data-flash")).toBe(true);
    expect(boxes(d)).toHaveLength(before); // the page highlight is not replayed behind the modal
  });
});
