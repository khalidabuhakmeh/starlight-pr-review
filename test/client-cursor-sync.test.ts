// @vitest-environment jsdom
// After the reader scrolls by hand, the highlighted change is the cursor: j/k step from it, and v, c and d act on it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, currentHunks, flush, key, PAGE, P, rows, sleep, spans, state, stubs } from "./_harness.js";

vi.mock("../src/client/api.js", () => ({
  api: new Proxy({}, { get: (_t, k: string) => (api as any)[k] }),
  isMock: () => false,
  bootstrap: async () => ({ secret: "s", prefix: "/__pr-review" }),
}));
const { Drawer } = await import("../src/client/drawer.js");
const { readCursor } = await import("../src/client/nav.js");

let drawer: InstanceType<typeof Drawer> | undefined;
const mount = async () => {
  history.replaceState(null, "", "/x/page/");
  document.body.innerHTML = PAGE;
  api.status.mockResolvedValue({ enabled: true });
  api.state.mockResolvedValue(state());
  drawer = new Drawer();
  document.body.append(drawer.host);
  void drawer.load();
  await flush();
  return drawer;
};
const block = (i: number) => document.getElementById(`b${i}`)!;
/** the reader scrolls by hand to change i: a wheel on the page, then the spy sees that block on the anchor line */
const scrollTo = async (i: number, from?: number) => {
  window.dispatchEvent(new Event("wheel"));
  if (from !== undefined) spans(block(from), false);
  spans(block(i), true);
  await sleep(300); // the dwell
};
const fingerprint = (i: number) => `h${i}`.padEnd(20, "0");
const viewedCall = () => api.viewed.mock.calls.at(-1)?.[0] as { fingerprints?: string[] } | undefined;

beforeEach(() => stubs());
afterEach(() => {
  drawer?.destroy();
  drawer = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("scrolled by hand: the highlighted change is the cursor", () => {
  it("v marks the highlighted change, not the one the last j or click navigated to", async () => {
    const d = await mount();
    key("j"); // navigation: cursor 0, pinned
    await sleep(20);
    expect(currentHunks(d)).toEqual(["0"]);
    await scrollTo(2, 0);
    expect(currentHunks(d)).toEqual(["2"]);
    expect(readCursor()).toMatchObject({ path: P, hunkIndex: 2 }); // the spy's change became the cursor
    key("v");
    await sleep(250); // the coalescing window
    expect(viewedCall()!.fingerprints).toEqual([fingerprint(2)]);
  });

  it("j goes to the change after the highlighted one, and k to the one before it", async () => {
    const d = await mount();
    key("j");
    await sleep(20);
    await scrollTo(1, 0);
    key("j");
    await sleep(20);
    expect(currentHunks(d)).toEqual(["2"]); // not 1 (the cursor was 0): the one after the highlighted change
    spans(block(1), false); // it left the line when the page moved on
    await scrollTo(3, 2);
    key("k");
    await sleep(20);
    expect(currentHunks(d)).toEqual(["2"]);
  });

  it("c comments on the highlighted change", async () => {
    const d = await mount();
    key("j");
    await sleep(20);
    await scrollTo(2, 0);
    key("c");
    await flush();
    expect(d.shadow.querySelector(".composer")!.hasAttribute("hidden")).toBe(false);
    expect(d.shadow.querySelector(".composer")!.textContent).toContain("page.md:25–26"); // hunk 2's lines, not hunk 0's 5–6
  });

  it("d opens the diff of the highlighted change", async () => {
    const d = await mount();
    key("j");
    await sleep(20);
    await scrollTo(2, 0);
    key("d");
    await flush();
    expect(d.shadow.querySelector(".dm .dm-pos")!.textContent).toContain("Change 3 of 4");
  });

  it("Shift+V marks the highlighted change's file", async () => {
    const d = await mount();
    await scrollTo(1);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "V", shiftKey: true, bubbles: true, composed: true }));
    await sleep(250); // the coalescing window
    expect((api.viewed.mock.calls.at(-1)?.[0] as { paths?: string[] }).paths).toEqual([P]);
    void d;
  });
});

describe("after j/k, before any scroll: the pinned target is used", () => {
  it("v acts on the navigation target even while the spy sees another change on the anchor line", async () => {
    const d = await mount();
    key("j");
    await sleep(20);
    expect(currentHunks(d)).toEqual(["0"]);
    spans(block(1), true); // the page is still scrolling past other blocks: no user scroll, so the pin holds
    await sleep(400);
    expect(currentHunks(d)).toEqual(["0"]);
    key("v");
    await sleep(250); // the coalescing window
    expect(viewedCall()!.fingerprints).toEqual([fingerprint(0)]);
  });

  it("clicking a row pins it the same way", async () => {
    const d = await mount();
    rows(d)[2]!.querySelector<HTMLButtonElement>("button.change-link")!.click();
    await sleep(20);
    spans(block(0), true);
    await sleep(400);
    expect(currentHunks(d)).toEqual(["2"]);
    key("v");
    await sleep(250); // the coalescing window
    expect(viewedCall()!.fingerprints).toEqual([fingerprint(2)]);
  });
});

describe("nothing current", () => {
  it("keeps the last cursor: j continues from where the reader last was", async () => {
    const d = await mount();
    rows(d)[1]!.querySelector<HTMLButtonElement>("button.change-link")!.click();
    await sleep(20);
    window.dispatchEvent(new Event("wheel")); // unpinned; the spy has nothing on the anchor line
    spans(block(1), false);
    key("j");
    await sleep(20);
    expect(currentHunks(d)).toEqual(["2"]);
  });
});
