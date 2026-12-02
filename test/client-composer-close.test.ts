// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiState } from "../src/shared/api.js";

const api = { status: vi.fn(), state: vi.fn(), threads: vi.fn(), classify: vi.fn(), createDraft: vi.fn(), updateDraft: vi.fn() };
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


const textarea = (d: { shadow: ShadowRoot }) => d.shadow.querySelector<HTMLTextAreaElement>(".composer textarea:not(.mono)")!;
const type = (d: { shadow: ShadowRoot }, v: string) => { const t = textarea(d); t.value = v; t.dispatchEvent(new Event("input")); };
const btn = (d: { shadow: ShadowRoot }, label: string) => [...d.shadow.querySelectorAll<HTMLButtonElement>(".composer button")].find((b) => b.textContent === label && !b.closest("[hidden]"))!;
const isOpen = (d: { shadow: ShadowRoot }) => !d.shadow.querySelector(".composer")!.hasAttribute("hidden");
const opener = () => {
  const b = document.createElement("button");
  b.className = "gutter-plus";
  b.setAttribute("aria-label", "Add review comment");
  document.body.append(b);
  b.focus();
  return b;
};
const esc = (d: { shadow: ShadowRoot }) => textarea(d).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, composed: true }));

describe("closing asks before discarding", () => {
  const paths: Array<[string, (d: any) => void]> = [
    ["Cancel", (d) => btn(d, "Cancel").click()],
    ["the × button", (d) => (d.shadow.querySelector(".composer button.x") as HTMLButtonElement).click()],
    ["Escape", (d) => esc(d)],
  ];
  for (const [name, close] of paths) {
    it(`${name}: closes at once when nothing was typed, and returns focus to the opener`, async () => {
      const d = await mount();
      const o = opener();
      await openOn(d, "a");
      close(d);
      expect(isOpen(d)).toBe(false);
      expect(d.shadow.activeElement ?? document.activeElement).toBe(o);
    });
    it(`${name}: asks first when there is text; Keep editing returns to the textarea; Discard closes and restores focus`, async () => {
      const d = await mount();
      const o = opener();
      await openOn(d, "a");
      type(d, "half a thought");
      close(d);
      expect(isOpen(d)).toBe(true);
      expect(d.shadow.querySelector(".composer .discard-confirm")!.hasAttribute("hidden")).toBe(false);
      expect(d.shadow.querySelector(".composer .discard-confirm")!.textContent).toContain("Discard your changes?");
      btn(d, "Keep editing").click();
      expect(d.shadow.activeElement).toBe(textarea(d));
      expect(textarea(d).value).toBe("half a thought");
      close(d);
      btn(d, "Discard").click();
      expect(isOpen(d)).toBe(false);
      expect(d.shadow.activeElement ?? document.activeElement).toBe(o);
    });
  }
  it("a second Escape means Keep editing, and focus goes back to the textarea", async () => {
    const d = await mount();
    await openOn(d, "a");
    type(d, "x");
    esc(d);
    esc(d);
    expect(isOpen(d)).toBe(true);
    expect(d.shadow.activeElement).toBe(textarea(d));
  });
  it("editing: unchanged closes at once; changed asks; changing it back closes at once", async () => {
    const d = await mount();
    d.drafts.add({ draftId: "e1", path: P, startLine: 5, endLine: 6, kind: "line", body: "saved", commitSha: "h", createdAt: "t", status: "synced" } as never);
    (d as any).composer.edit(d.drafts.list()[0]);
    await flush();
    esc(d);
    expect(isOpen(d)).toBe(false);
    (d as any).composer.edit(d.drafts.list()[0]);
    type(d, "saved plus");
    esc(d);
    expect(isOpen(d)).toBe(true);
    btn(d, "Keep editing").click();
    type(d, "saved");
    esc(d);
    expect(isOpen(d)).toBe(false);
  });
  it("a close forced by a new head does not ask and keeps focus off the body", async () => {
    const d = await mount();
    const o = opener();
    await openOn(d, "a");
    type(d, "typed");
    (d as any).composer.close();
    expect(isOpen(d)).toBe(false);
    expect(document.activeElement).toBe(o);
  });
  it("Save closes and restores focus", async () => {
    api.createDraft.mockResolvedValue({ draft: { draftId: "n", path: P, startLine: 5, endLine: 6, kind: "line", body: "ok", commitSha: "h", createdAt: "t", status: "synced" }, classification: { kind: "line" } });
    const d = await mount();
    const o = opener();
    await openOn(d, "a");
    type(d, "ok");
    btn(d, "Save comment").click();
    await flush();
    expect(isOpen(d)).toBe(false);
    expect(document.activeElement).toBe(o);
  });
});

describe("where focus lands when the opener is gone", () => {
  it("a re-rendered opener is found again by its key", async () => {
    const d = await mount();
    const o = opener();
    await openOn(d, "a");
    o.remove();
    const again = opener(); // same tag, class and label: a replacement rendered later
    again.blur();
    (d as any).composer.close();
    expect(document.activeElement).toBe(again);
  });
  it("otherwise the drawer's list container, never the body", async () => {
    const d = await mount();
    const o = opener();
    await openOn(d, "a");
    o.remove();
    (d as any).composer.close();
    expect(d.shadow.activeElement).toBe(d.shadow.querySelector(".body"));
  });
});

describe("Save follows the write gate live and re-checks it at the write", () => {
  it("going stale disables Save with the reason and sends nothing; confirming again re-enables it", async () => {
    const d = await mount();
    await openOn(d, "a");
    type(d, "a comment");
    const save = () => btn(d, "Save comment");
    expect(save().disabled).toBe(false);
    const st = d.state!;
    st.drift = { ...st.drift, indexStale: true, indexedHead: "o", prHead: "n" } as never;
    (d as any).stateChanged();
    expect(save().disabled).toBe(true);
    expect(d.shadow.querySelector(".composer .save-hint")!.textContent).toContain("The PR was updated on GitHub");
    await (d as any).composer.submit(); // even if a click got through
    expect(api.createDraft).not.toHaveBeenCalled();
    expect(d.shadow.querySelector(".composer .banner.err:not([hidden])")!.textContent).toContain("The PR was updated");
    st.drift = { ...st.drift, indexStale: false } as never;
    (d as any).stateChanged();
    expect(save().disabled).toBe(false);
    expect(d.shadow.querySelector(".composer .banner.err")!.hasAttribute("hidden")).toBe(true);
  });
  it("the draft store also refuses a write for a path the gate rejects (drift)", async () => {
    const d = await mount();
    d.state!.drift = { ...d.state!.drift, ok: false } as never;
    await expect(d.drafts.create({ path: P, startLine: 5, endLine: 6, body: "x" } as never)).rejects.toMatchObject({ error: expect.stringContaining("not at the PR head") });
    expect(api.createDraft).not.toHaveBeenCalled();
  });
});

describe("every editable field counts as unsaved", () => {
  const quote = (d: { shadow: ShadowRoot }) => d.shadow.querySelector<HTMLTextAreaElement>(".composer textarea.mono")!;
  const closers: Array<[string, (d: any) => void]> = [
    ["Cancel", (d) => btn(d, "Cancel").click()],
    ["the × button", (d) => (d.shadow.querySelector(".composer button.x") as HTMLButtonElement).click()],
    ["Escape", (d) => esc(d)],
  ];
  for (const [name, close] of closers) {
    it(`${name}: editing only the quoted text asks first`, async () => {
      const d = await mount();
      await openOn(d, "b"); // outside the hunk: file-level, so there is a quote
      quote(d).value = "a different quote";
      quote(d).dispatchEvent(new Event("input"));
      close(d);
      expect(isOpen(d)).toBe(true);
      expect(d.shadow.querySelector(".composer .discard-confirm")!.hasAttribute("hidden")).toBe(false);
    });
  }
  it("changing only the range asks first", async () => {
    const d = await mount();
    await openOn(d, "a");
    const num = d.shadow.querySelector<HTMLInputElement>(".composer input.num")!;
    num.value = "4";
    num.dispatchEvent(new Event("change"));
    esc(d);
    expect(isOpen(d)).toBe(true);
  });
});

describe("a new PR head keeps the composer and the typed text", () => {
  const withHead = (h: string) => { const s = state(); s.pr.headRefOid = h; return s; };
  it("gates Save while the new index is checked, then re-enables it with a note when the range still maps", async () => {
    const d = await mount();
    await openOn(d, "a");
    type(d, "my careful words");
    (d as any).noteHead(withHead("h2"));
    expect(textarea(d).value).toBe("my careful words");
    expect(btn(d, "Save comment").disabled).toBe(true);
    expect(d.shadow.querySelector(".composer .save-hint")!.textContent).toBe("The PR was updated. Checking where your comment lands…");
    api.state.mockResolvedValue(withHead("h2"));
    await d.reloadState();
    await flush();
    expect(isOpen(d)).toBe(true);
    expect(textarea(d).value).toBe("my careful words");
    expect(btn(d, "Save comment").disabled).toBe(false);
    expect(d.shadow.querySelector(".composer .save-hint")!.textContent).toBe("PR updated. Check the lines are still right.");
  });
  it("a range that no longer maps keeps Save disabled and offers Copy text; cancel still asks", async () => {
    const d = await mount();
    await openOn(d, "a");
    type(d, "do not lose me");
    (d as any).noteHead(withHead("h2"));
    api.classify.mockResolvedValue({ kind: "file", reason: "outside-hunk" }); // the lines moved out of the hunk
    api.state.mockResolvedValue(withHead("h2"));
    await d.reloadState();
    await flush();
    expect(btn(d, "Save comment").disabled).toBe(true);
    expect(d.shadow.querySelector(".composer .save-hint")!.textContent).toContain("These lines changed in the new commit");
    const copy = d.shadow.querySelector<HTMLButtonElement>(".composer .copy-text")!;
    expect(copy.hidden).toBe(false);
    const write = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: write } });
    copy.click();
    await flush();
    expect(write).toHaveBeenCalledWith("do not lose me");
    esc(d);
    expect(isOpen(d)).toBe(true); // the dirty-check still protects the text
    expect(textarea(d).value).toBe("do not lose me");
  });
  it("a reply draft is not tied to lines, so it simply re-enables", async () => {
    const d = await mount();
    d.drafts.add({ draftId: "r", path: P, startLine: 5, endLine: 5, kind: "reply", body: "re", threadId: "t", commitSha: "h", createdAt: "t", status: "synced" } as never);
    (d as any).composer.edit(d.drafts.list()[0]);
    await flush();
    type(d, "re edited");
    (d as any).noteHead(withHead("h2"));
    api.state.mockResolvedValue(withHead("h2"));
    await d.reloadState();
    await flush();
    expect(btn(d, "Update comment").disabled).toBe(false);
    expect(api.classify).not.toHaveBeenCalledWith(P, 5, 5);
  });
});

describe("editing a removed-line draft that carries a suggestion", () => {
  const LEFT = { draftId: "L", path: P, startLine: 3, endLine: 3, kind: "line", side: "LEFT", body: "why?", suggestion: "new text", commitSha: "h", createdAt: "t", status: "synced" };
  it("never offers Suggest, moves the suggested text into the comment as a code block, and saves without a suggestion", async () => {
    api.updateDraft.mockResolvedValue({ ...LEFT, suggestion: undefined, body: "x" });
    const d = await mount();
    d.drafts.add(LEFT as never);
    (d as any).composer.edit(d.drafts.list()[0]);
    await flush();
    const c = d.shadow.querySelector(".composer")!;
    expect(c.querySelector<HTMLElement>(".suggest-btn")!.hidden).toBe(true);
    expect(c.querySelector(".sug, .suggest-editor")).toBeNull();
    expect(textarea(d).value).toBe("why?\n\n```\nnew text\n```");
    expect(c.querySelector(".save-hint")!.textContent).toContain("Suggestions aren't allowed on removed lines");
    esc(d);
    expect(isOpen(d)).toBe(false); // untouched: nothing to lose
    (d as any).composer.edit(d.drafts.list()[0]);
    await flush();
    btn(d, "Update comment").click();
    await flush();
    expect(api.updateDraft).toHaveBeenCalledTimes(1);
    expect("suggestion" in api.updateDraft.mock.calls[0]![0]).toBe(false);
    expect(api.updateDraft.mock.calls[0]![0].body).toContain("new text");
  });
});
