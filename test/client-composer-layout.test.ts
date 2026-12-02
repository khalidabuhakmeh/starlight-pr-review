// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiState } from "../src/shared/api.js";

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
    files: [{ path: P, status: "modified", additions: 1, deletions: 0, isPage: true, url: "/x/page/", diffUrl: "https://x", viewed: false, githubViewed: null, title: "Page", hunks: [{ index: 0, newStart: 5, newEnd: 6, addedLines: [], removed: [], sectionHeadingLine: 1, sectionTitle: "S", fingerprint: "f".padEnd(20, "0"), viewed: false }] }],
  }) as unknown as ApiState;
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0)); };
let drawer: InstanceType<typeof Drawer> | undefined;
beforeEach(() => {
  history.replaceState(null, "", "/x/page/");
  document.body.innerHTML = `<p id="a" data-pr-src="${P}" data-pr-lines="5-6">in</p><p id="b" data-pr-src="${P}" data-pr-lines="40-41">out</p>`;
  sessionStorage.clear();
  localStorage.clear();
  Object.values(api).forEach((m) => m.mockReset());
  api.status.mockResolvedValue({ enabled: true });
  api.state.mockResolvedValue(state());
  api.threads.mockResolvedValue({ threads: [], reviews: [], comments: [], fetchedAt: "", cached: false });
  api.classify.mockImplementation(async (_p: string, s: number, e: number) => (s >= 5 && e <= 6 ? { kind: "line" } : { kind: "file", reason: "outside-hunk" }));
  vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => setTimeout(() => f(0), 0));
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
const openOn = async (d: InstanceType<typeof Drawer>, id: string) => {
  (d as unknown as { openComposerOn(t: unknown): void }).openComposerOn(targetFromElement(document.getElementById(id)));
  await flush();
};

describe("composer takes over the drawer body", () => {
  it("hides the file list while open, keeps Save/Cancel in a sticky footer, and brings the list back with its scroll position", async () => {
    const d = await mount();
    const full = d.shadow.querySelector(".full")!;
    const body = d.shadow.querySelector<HTMLElement>(".body")!;
    body.scrollTop = 123;
    await openOn(d, "a");
    expect(full.classList.contains("composing")).toBe(true);
    const foot = d.shadow.querySelector(".composer .composer-foot")!;
    expect(foot.querySelector("button.primary")).not.toBeNull();
    expect([...foot.querySelectorAll("button")].map((b) => b.textContent)).toContain("Cancel");
    expect(d.shadow.querySelector(".composer-scroll")!.contains(foot)).toBe(false); // outside the scrolling part: always visible
    d.shadow.querySelector<HTMLButtonElement>(".composer-foot button:not(.primary):not(.suggest-btn):not(.copy-text)")!.click();
    await flush();
    expect(full.classList.contains("composing")).toBe(false);
    expect(body.scrollTop).toBe(123);
  });

  it("puts the quote, the range and the preview behind disclosures", async () => {
    const d = await mount();
    await openOn(d, "b"); // outside the hunk: file-level
    const c = d.shadow.querySelector(".composer")!;
    for (const sel of ["details.quote", "details.range", "details.preview-box"]) {
      const el = c.querySelector<HTMLDetailsElement>(sel)!;
      expect(el).not.toBeNull();
      expect(el.open).toBe(false);
    }
    expect(c.querySelector("details.range summary")!.textContent).toBe("Change range");
    expect(c.querySelector<HTMLElement>("details.quote")!.hidden).toBe(false); // a file-level comment quotes text
  });

  it("an inline comment has no quote box (nothing is quoted)", async () => {
    const d = await mount();
    await openOn(d, "a");
    expect(d.shadow.querySelector<HTMLElement>(".composer details.quote")!.hidden).toBe(true);
  });

  it("states the outcome first", async () => {
    const d = await mount();
    await openOn(d, "a");
    expect(d.shadow.querySelector(".composer .classify")!.textContent).toBe("Inline on lines 5–6");
    d.shadow.querySelector<HTMLButtonElement>(".composer-foot button:not(.primary):not(.suggest-btn):not(.copy-text)")!.click();
    await openOn(d, "b");
    expect(d.shadow.querySelector(".composer .classify")!.textContent).toBe("File-level comment (not on a changed line)");
    expect(d.shadow.querySelector(".composer")!.textContent).not.toMatch(/Source lines|used for file-level comments/);
  });
});
