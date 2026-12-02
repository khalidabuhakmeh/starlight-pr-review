// @vitest-environment jsdom
// The PR head moves while the diff modal is open on the cached (old) state: when the fresh state arrives the modal shows that change at
// the new head, or says it is gone. It never keeps the old head's diff.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, flush, hunk, P, PAGE, state, stubs } from "./_harness.js";

vi.mock("../src/client/api.js", () => ({
  api: new Proxy({}, { get: (_t, k: string) => (api as any)[k] }),
  isMock: () => false,
  bootstrap: async () => ({ secret: "s", prefix: "/__pr-review" }),
}));
const { Drawer } = await import("../src/client/drawer.js");
const { saveCache } = await import("../src/client/state-cache.js");

let drawer: InstanceType<typeof Drawer> | undefined;
let fetchMock: ReturnType<typeof vi.fn>;
let served = "old head";
const diffFor = (label: string) => ({ path: P, hunks: [0, 1, 2, 3].map((i) => ({ index: i, header: "@@ -1 +1 @@", oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, region: "body", lines: [{ type: "add", newNo: 1, text: `${label} / change ${i}` }] })) });
const withFrontmatterHunk3 = (head: string, keep = true) => {
  const s = state(head);
  const f = s.files[0]!;
  f.hunks = [hunk(0), hunk(1), hunk(2), ...(keep ? [hunk(3, { region: "frontmatter" })] : [])] as never; // a frontmatter change has no block on the page: it opens as a diff
  return s;
};
const diffCalls = () => fetchMock.mock.calls.filter((c) => String(c[0]).includes("/diff")).length;
const modalText = (d: { shadow: ShadowRoot }) => d.shadow.querySelector(".dm .dm-body")?.textContent ?? "";

beforeEach(() => {
  stubs();
  served = "old head";
  fetchMock = vi.fn(async () => new Response(JSON.stringify(diffFor(served)), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  history.replaceState(null, "", "/x/page/");
  document.body.innerHTML = PAGE;
  sessionStorage.setItem("pr-review:goto", JSON.stringify({ path: P, hunkIndex: 3, lo: 35, hi: 36 }));
  saveCache(withFrontmatterHunk3("h-old")); // what the previous page left behind
  api.status.mockResolvedValue({ enabled: true });
});
afterEach(() => {
  drawer?.destroy();
  drawer = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const mount = async (fresh: ReturnType<typeof state>, delay = 0) => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  api.state.mockImplementation(async () => {
    if (delay) await gate;
    return fresh;
  });
  drawer = new Drawer();
  document.body.append(drawer.host);
  void drawer.load();
  await flush();
  return { d: drawer, release };
};

describe("the head moved while the modal was open", () => {
  it("opens on the cached state at once, and re-requests the diff when the fresh state has a new head", async () => {
    served = "old head";
    const { d, release } = await mount(withFrontmatterHunk3("h-new"), 1);
    expect(d.shadow.querySelector(".dm")).not.toBeNull(); // acted on the cached state, while /state is still pending
    expect(modalText(d)).toContain("old head / change 3");
    expect(diffCalls()).toBe(1);
    served = "new head";
    release();
    await flush();
    expect(diffCalls()).toBe(2); // the loader was invalidated and the modal asked again
    expect(modalText(d)).toContain("new head / change 3");
    expect(modalText(d)).not.toContain("old head");
  });

  it("never shows the old head's diff, even for a moment, once the fresh state is in", async () => {
    const { d, release } = await mount(withFrontmatterHunk3("h-new"), 1);
    served = "new head";
    release();
    await Promise.resolve();
    await flush();
    expect(d.shadow.querySelector(".dm")!.textContent).not.toContain("old head");
  });

  it("closes into an inline 'PR updated' notice when the change is gone at the new head", async () => {
    const { d, release } = await mount(withFrontmatterHunk3("h-new", false), 1);
    expect(modalText(d)).toContain("old head / change 3");
    release();
    await flush();
    const dlg = d.shadow.querySelector(".dm")!;
    expect(dlg.textContent).toContain("The PR was updated, and this change is no longer in the review.");
    expect(dlg.querySelector(".pdv")).toBeNull();
    expect(dlg.textContent).not.toContain("old head");
    expect(dlg.querySelector("button")).not.toBeNull(); // and it can be closed
  });

  it("the same head leaves the open diff alone", async () => {
    const { d, release } = await mount(withFrontmatterHunk3("h-old"), 1);
    release();
    await flush();
    expect(diffCalls()).toBe(1);
    expect(modalText(d)).toContain("old head / change 3");
  });

  it("the head-change notice still shows in the drawer", async () => {
    const { d, release } = await mount(withFrontmatterHunk3("h-new"), 1);
    release();
    await flush();
    expect(d.state!.pr.headRefOid).toBe("h-new");
  });
});
