// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiState } from "../src/shared/api.js";
import { snapToHunks } from "../src/client/snap.js";

describe("snapToHunks", () => {
  const H = (a: number, b: number) => ({ newStart: a, newEnd: b });
  it("a block that sticks out of its hunk defaults to the part inside the hunk", () => {
    expect(snapToHunks({ start: 120, end: 131 }, [H(122, 125)])).toEqual({ start: 122, end: 125, snapped: true });
  });
  it("a block fully inside a hunk is not snapped; one that touches no hunk is null (stays file-level)", () => {
    expect(snapToHunks({ start: 123, end: 124 }, [H(122, 125)])).toEqual({ start: 123, end: 124, snapped: false });
    expect(snapToHunks({ start: 10, end: 20 }, [H(122, 125)])).toBeNull();
    expect(snapToHunks({ start: 10, end: 20 }, [])).toBeNull();
  });
  it("picks the largest contiguous part inside a single hunk, never a union across hunks", () => {
    expect(snapToHunks({ start: 100, end: 140 }, [H(105, 107), H(110, 130), H(135, 136)])).toEqual({ start: 110, end: 130, snapped: true });
    expect(snapToHunks({ start: 100, end: 110 }, [H(95, 101), H(104, 109)])).toEqual({ start: 104, end: 109, snapped: true });
  });
  it("ignores pure deletions (no new-side lines)", () => {
    expect(snapToHunks({ start: 5, end: 9 }, [{ newStart: 7, newEnd: 6 }])).toBeNull();
  });
});

const api = { status: vi.fn(), state: vi.fn(), threads: vi.fn(), classify: vi.fn(), createDraft: vi.fn() };
vi.mock("../src/client/api.js", () => ({
  api: new Proxy({}, { get: (_t, k: string) => (api as any)[k] }),
  isMock: () => false,
  bootstrap: async () => ({ secret: "s", prefix: "/__pr-review" }),
}));
const { Drawer } = await import("../src/client/drawer.js");
const { targetFromElement } = await import("../src/client/gutter.js");

const P = "src/content/docs/x/page.md";
const state = (): ApiState =>
  ({
    status: { enabled: true }, repo: "o/r", dryRun: true, reviewId: null, rounds: [], drafts: [], progress: { viewed: 0, total: 1 },
    pr: { number: 1, title: "T", author: "a", url: "https://github.com/o/r/pull/1", headRefOid: "h", baseRefName: "main", labels: [] },
    prAuthor: { login: "a", avatarUrl: "" }, viewer: { login: "me", avatarUrl: "" }, drift: { ok: true, localHead: "h", prHead: "h", checkedAt: null },
    files: [{ path: P, status: "modified", additions: 4, deletions: 0, isPage: true, url: "/x/page/", diffUrl: "https://x", viewed: false, githubViewed: null, title: "Page", hunks: [{ index: 0, newStart: 122, newEnd: 125, addedLines: [], removed: [], sectionHeadingLine: 1, sectionTitle: "S", fingerprint: "f".padEnd(20, "0"), viewed: false }] }],
  }) as unknown as ApiState;
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0)); };
let drawer: InstanceType<typeof Drawer> | undefined;
beforeEach(() => {
  history.replaceState(null, "", "/x/page/");
  document.body.innerHTML = `<div id="code" class="expressive-code" data-pr-src="${P}" data-pr-lines="120-131"><span class="x">code</span></div><p id="far" data-pr-src="${P}" data-pr-lines="10-12">far away</p><p id="in" data-pr-src="${P}" data-pr-lines="123-124">inside</p>`;
  sessionStorage.clear();
  localStorage.clear();
  Object.values(api).forEach((m) => m.mockReset());
  api.status.mockResolvedValue({ enabled: true });
  api.state.mockResolvedValue(state());
  api.threads.mockResolvedValue({ threads: [], reviews: [], comments: [], fetchedAt: "", cached: false });
  api.classify.mockImplementation(async (_p: string, s: number, e: number) => (s >= 122 && e <= 125 ? { kind: "line" } : { kind: "file", reason: "outside-hunk" }));
  api.createDraft.mockImplementation(async (r: { startLine: number; endLine: number }) => ({ draft: { draftId: "d", path: P, startLine: r.startLine, endLine: r.endLine, kind: "line", body: "b", commitSha: "h", createdAt: "t", status: "synced" }, classification: { kind: "line" } }));
  Element.prototype.scrollIntoView = () => {};
});
afterEach(() => {
  drawer?.destroy();
  vi.unstubAllGlobals();
});
const mount = async () => {
  drawer = new Drawer();
  document.body.append(drawer.host);
  void drawer.load();
  await flush();
  return drawer;
};
const rng = (d: { shadow: ShadowRoot }) => [...d.shadow.querySelectorAll<HTMLInputElement>(".composer input.num")].map((i) => i.value);
const open = async (d: InstanceType<typeof Drawer>, id: string) => {
  (d as unknown as { openComposerOn(t: unknown): void }).openComposerOn(targetFromElement(document.getElementById(id)));
  await flush();
};

describe("range defaults in the composer", () => {
  it("a code block at 120–131 with a hunk at 122–125 defaults to 122–125 and posts LINE", async () => {
    const d = await mount();
    await open(d, "code");
    expect(rng(d)).toEqual(["122", "125"]);
    expect(api.classify).toHaveBeenLastCalledWith(P, 122, 125);
    expect(d.shadow.querySelector(".composer .classify")!.textContent).toContain("Inline on lines 122–125");
    const ta = d.shadow.querySelector<HTMLTextAreaElement>(".composer textarea:not(.mono)")!;
    ta.value = "inline please";
    ta.dispatchEvent(new Event("input"));
    d.shadow.querySelector<HTMLButtonElement>(".composer button.primary")!.click();
    await flush();
    expect(api.createDraft).toHaveBeenCalledWith(expect.objectContaining({ path: P, startLine: 122, endLine: 125 }));
  });

  it("offers explicit choices, and 'Use the whole block' really goes back to the block (and file-level)", async () => {
    const d = await mount();
    await open(d, "code");
    const [snap, whole] = [...d.shadow.querySelectorAll<HTMLButtonElement>(".snap-row button")];
    expect(snap!.textContent).toBe("Snap to changed lines (122–125)");
    expect(whole!.textContent).toBe("Use the whole block (120–131)");
    expect(snap!.getAttribute("aria-pressed")).toBe("true");
    whole!.click();
    await flush();
    expect(rng(d)).toEqual(["120", "131"]);
    expect(api.classify).toHaveBeenLastCalledWith(P, 120, 131);
    expect(d.shadow.querySelector(".composer .classify")!.textContent).toContain("File-level comment (not on a changed line)");
    expect(whole!.getAttribute("aria-pressed")).toBe("true");
    snap!.click();
    await flush();
    expect(rng(d)).toEqual(["122", "125"]);
    expect(snap!.getAttribute("aria-pressed")).toBe("true");
  });

  it("a block entirely outside any hunk stays file-level, with no snap choices", async () => {
    const d = await mount();
    await open(d, "far");
    expect(rng(d)).toEqual(["10", "12"]);
    expect(d.shadow.querySelector<HTMLElement>(".snap-row")!.hidden).toBe(true);
    expect(d.shadow.querySelector(".composer .classify")!.textContent).toContain("File-level comment (not on a changed line)");
  });

  it("a block already inside the hunk is used as is", async () => {
    const d = await mount();
    await open(d, "in");
    expect(rng(d)).toEqual(["123", "124"]);
    expect(d.shadow.querySelector<HTMLElement>(".snap-row")!.hidden).toBe(true);
  });
});
