// @vitest-environment jsdom
// A tab or variant switch that hides the current change's block clears the drawer's marks (and moves them if another block is visible).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, currentHunks, flush, hunk, P, rows, sleep, spans, state, stubs } from "./_harness.js";

vi.mock("../src/client/api.js", () => ({
  api: new Proxy({}, { get: (_t, k: string) => (api as any)[k] }),
  isMock: () => false,
  bootstrap: async () => ({ secret: "s", prefix: "/__pr-review" }),
}));
const { Drawer } = await import("../src/client/drawer.js");
const { clearSourceOnly } = await import("../src/client/rendered.js");

let drawer: InstanceType<typeof Drawer> | undefined;
const p = (i: number, text = "block") => `<p id="b${i}" data-pr-src="${P}" data-pr-lines="${5 + i * 10}-${6 + i * 10}">${text} ${i}</p>`;
/** changes 0 and 1 sit in the first tab; change 2 is outside the tabs; the second tab has no changed block */
const HTML = `<main><starlight-tabs><ul role="tablist"><li><a role="tab" id="t1">One</a></li><li><a role="tab" id="t2">Two</a></li></ul>
  <div role="tabpanel" id="panel1" aria-labelledby="t1">${p(0)}${p(1)}</div>
  <div role="tabpanel" id="panel2" aria-labelledby="t2" hidden><p>other tab</p></div></starlight-tabs>${p(2)}</main>`;

const mount = async (hunks: number[]) => {
  history.replaceState(null, "", "/x/page/");
  document.body.innerHTML = HTML;
  const s = state();
  s.files[0]!.hunks = hunks.map((i) => hunk(i)) as never;
  api.status.mockResolvedValue({ enabled: true });
  api.state.mockResolvedValue(s);
  drawer = new Drawer();
  document.body.append(drawer.host);
  void drawer.load();
  await flush();
  return drawer;
};
const block = (i: number) => document.getElementById(`b${i}`)!;
const hidePanel1 = async () => {
  document.getElementById("panel1")!.hidden = true;
  document.getElementById("panel2")!.hidden = false;
  await sleep(50); // the MutationObserver, then the rebuild
};
const sectionMarks = (d: { shadow: ShadowRoot }) => d.shadow.querySelectorAll("li.section[data-current]").length;

beforeEach(() => {
  stubs();
  clearSourceOnly();
});
afterEach(() => {
  drawer?.destroy();
  drawer = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("the current block is hidden by a variant switch", () => {
  it("with no other visible changed block: aria-current and the section mark are cleared", async () => {
    const d = await mount([0, 1]);
    window.dispatchEvent(new Event("wheel"));
    spans(block(1), true);
    await sleep(300);
    expect(currentHunks(d)).toEqual(["1"]);
    expect(sectionMarks(d)).toBe(1);
    await hidePanel1();
    expect(currentHunks(d)).toEqual([]);
    expect(d.shadow.querySelectorAll("li.change[data-current]")).toHaveLength(0);
    expect(sectionMarks(d)).toBe(0);
    expect(rows(d)).toHaveLength(2); // the rows themselves stay
  });

  it("with another visible block: the mark moves there", async () => {
    const d = await mount([0, 1, 2]);
    window.dispatchEvent(new Event("wheel"));
    spans(block(0), true);
    await sleep(300);
    expect(currentHunks(d)).toEqual(["0"]);
    await hidePanel1();
    expect(currentHunks(d)).toEqual([]); // cleared first ...
    spans(block(2), true); // ... then the new build sees change 2 on the anchor line
    await sleep(100);
    expect(currentHunks(d)).toEqual(["2"]);
    expect(sectionMarks(d)).toBe(1);
  });

  it("showing the tab again lets the spy pick it up again", async () => {
    const d = await mount([0, 1]);
    window.dispatchEvent(new Event("wheel"));
    spans(block(0), true);
    await sleep(300);
    await hidePanel1();
    expect(currentHunks(d)).toEqual([]);
    document.getElementById("panel1")!.hidden = false;
    document.getElementById("panel2")!.hidden = true;
    await sleep(50);
    spans(block(0), true);
    await sleep(100);
    expect(currentHunks(d)).toEqual(["0"]);
  });

  it("an explicit navigation's pin goes with the hidden block too", async () => {
    const d = await mount([0, 1]);
    rows(d)[0]!.querySelector<HTMLButtonElement>("button.change-link")!.click();
    await sleep(30);
    expect(currentHunks(d)).toEqual(["0"]);
    await hidePanel1();
    expect(currentHunks(d)).toEqual([]);
  });
});
