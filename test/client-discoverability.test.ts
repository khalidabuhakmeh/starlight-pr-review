// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiState } from "../src/shared/api.js";

const api = { status: vi.fn(), state: vi.fn(), classify: vi.fn(), createDraft: vi.fn() };
vi.mock("../src/client/api.js", () => ({
  api: new Proxy({}, { get: (_t, k: string) => (api as any)[k] }),
  isMock: () => false,
  bootstrap: async () => ({ secret: "s", prefix: "/__pr-review" }),
}));
const { Drawer } = await import("../src/client/drawer.js");
const { shortcutFor } = await import("../src/client/keys.js");

const P = "src/content/docs/x/page.md";
const mk = (): ApiState => {
  const hunk = { index: 0, newStart: 5, newEnd: 6, addedLines: [5], removed: [], sectionHeadingLine: 1, sectionTitle: "S", fingerprint: "f".padEnd(20, "0"), viewed: false };
  return {
    status: { enabled: true }, repo: "o/r", dryRun: true, reviewId: null, rounds: [], drafts: [], progress: { viewed: 0, total: 1 },
    pr: { number: 3, title: "T", author: "a", url: "https://github.com/o/r/pull/3", headRefOid: "h", baseRefName: "main", labels: [] },
    prAuthor: { login: "a", avatarUrl: "" }, viewer: { login: "me", avatarUrl: "" }, drift: { ok: true, localHead: "h", prHead: "h", checkedAt: null },
    files: [{ path: P, status: "modified", additions: 1, deletions: 0, isPage: true, url: "/x/page/", diffUrl: "https://x", hunks: [hunk], viewed: false, githubViewed: null, title: "Page" }],
  } as unknown as ApiState;
};
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0)); };
let drawer: InstanceType<typeof Drawer> | undefined;
const mount = async () => {
  history.replaceState(null, "", "/x/page/");
  document.body.innerHTML = `<main><p id="a" data-pr-src="${P}" data-pr-lines="5-6">first</p><p id="b" data-pr-src="${P}" data-pr-lines="8-9">second</p><p id="o" data-pr-src="other.md" data-pr-lines="1-1">other</p></main>`;
  api.status.mockResolvedValue({ enabled: true });
  api.state.mockResolvedValue(mk());
  api.classify.mockResolvedValue({ kind: "line" });
  drawer = new Drawer();
  document.body.append(drawer.host);
  void drawer.load();
  await flush();
  return drawer;
};
beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  Object.values(api).forEach((m) => m.mockReset());
  Element.prototype.scrollIntoView = () => {};
  vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => setTimeout(() => f(0), 0));
});
afterEach(() => {
  drawer?.destroy();
  drawer = undefined;
  vi.unstubAllGlobals();
});
const key = (k: string, extra: KeyboardEventInit = {}) => document.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, composed: true, ...extra }));
const rangeInputs = (d: { shadow: ShadowRoot }) => [...d.shadow.querySelectorAll<HTMLInputElement>(".composer input.num")].map((i) => i.value);

describe("discoverability", () => {
  it("c is the comment shortcut, and only when nothing is being typed", () => {
    const ev = (key: string, extra = {}) => ({ key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, defaultPrevented: false, isComposing: false, ...extra }) as any;
    expect(shortcutFor(ev("c"))).toBe("comment");
    expect(shortcutFor(ev("C", { shiftKey: true }))).toBeNull();
    expect(shortcutFor(ev("c", { metaKey: true }))).toBeNull();
    expect(shortcutFor(ev("c", { target: document.createElement("textarea") }))).toBeNull();
  });

  it("buttons carry shortcut hints, and a visible ? opens the help", async () => {
    const d = await mount();
    const btns = [...d.shadow.querySelectorAll<HTMLButtonElement>(".seg button")];
    expect(btns.map((b) => b.title)).toEqual(["Previous unviewed change (k)", "Next unviewed change (j)"]);
    const help = d.shadow.querySelector<HTMLButtonElement>("button.help-btn")!;
    expect(help.getAttribute("aria-label")).toBe("Keyboard shortcuts");
    help.click();
    expect(d.shadow.querySelector(".help")!.textContent).toContain("comment on the current change");
    expect(d.shadow.querySelector(".help")!.textContent).toContain("extend the line range");
    help.click();
    expect(d.shadow.querySelector(".help")).toBeNull();
  });

  it("shows a one-time hint on first open, and never again once dismissed", async () => {
    const d = await mount();
    const tip = d.shadow.querySelector(".banner.tip")!;
    expect(tip.textContent).toContain("move between changes");
    [...tip.querySelectorAll("button")].find((b) => b.textContent === "Got it")!.click();
    expect(d.shadow.querySelector(".banner.tip")).toBeNull();
    expect(localStorage.getItem("pr-review:hint-seen")).toBe("1");
    d.destroy();
    const d2 = await mount();
    expect(d2.shadow.querySelector(".banner.tip")).toBeNull();
  });

  it("c opens the composer on the current change", async () => {
    const d = await mount();
    key("c");
    expect(d.shadow.querySelector(".composer")!.hasAttribute("hidden")).toBe(false);
    expect(d.shadow.querySelector(".composer")!.textContent).toContain("page.md:5–6");
  });

  it("shift-click on another block of the same page extends the range; plain clicks, other files and drawer clicks do not", async () => {
    const d = await mount();
    key("c");
    expect(rangeInputs(d)).toEqual(["5", "6"]);
    const click = (el: Element, shiftKey: boolean) => el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, composed: true, shiftKey }));
    click(document.getElementById("b")!, false);
    expect(rangeInputs(d)).toEqual(["5", "6"]);
    click(document.getElementById("o")!, true); // another file
    expect(rangeInputs(d)).toEqual(["5", "6"]);
    click(d.shadow.querySelector(".composer")!, true); // inside the drawer
    expect(rangeInputs(d)).toEqual(["5", "6"]);
    click(document.getElementById("b")!, true);
    expect(rangeInputs(d)).toEqual(["5", "9"]);
    expect(d.shadow.querySelector(".composer")!.textContent).toContain("page.md:5–9");
    expect(api.classify).toHaveBeenLastCalledWith(P, 5, 9);
  });

  it("shift-click does nothing while the composer is closed", async () => {
    const d = await mount();
    const ev = new MouseEvent("click", { bubbles: true, cancelable: true, shiftKey: true });
    document.getElementById("b")!.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
    expect(d.shadow.querySelector(".composer")!.hasAttribute("hidden")).toBe(true);
  });
});

describe("minor fixes", () => {
  it("below 1200px the drawer starts on the rail unless the reviewer chose otherwise", async () => {
    vi.stubGlobal("innerWidth", 1024);
    const d = await mount();
    expect(d.shadow.querySelector("aside")!.classList.contains("collapsed")).toBe(true);
    expect(localStorage.getItem("pr-review:collapsed")).toBeNull(); // not persisted: it is a default, not a choice
    d.destroy();
    localStorage.setItem("pr-review:collapsed", "0");
    const d2 = await mount();
    expect(d2.shadow.querySelector("aside")!.classList.contains("collapsed")).toBe(false);
    d2.destroy();
    vi.stubGlobal("innerWidth", 1440);
    localStorage.removeItem("pr-review:collapsed");
    const d3 = await mount();
    expect(d3.shadow.querySelector("aside")!.classList.contains("collapsed")).toBe(false);
  });

  it("says why Save is disabled, in visible text", async () => {
    const d = await mount();
    key("c");
    const hint = () => d.shadow.querySelector<HTMLElement>(".composer .save-hint")!;
    await flush();
    expect(hint().hidden).toBe(false);
    expect(hint().textContent).toBe("Write a comment or a suggestion to save.");
    const ta = d.shadow.querySelector<HTMLTextAreaElement>(".composer textarea:not(.mono)")!;
    ta.value = "x";
    ta.dispatchEvent(new Event("input"));
    expect(hint().textContent).toBe("");
    expect(hint().hidden).toBe(true);
    expect(d.shadow.querySelector<HTMLButtonElement>(".composer button.primary")!.disabled).toBe(false);
    ta.value = "x".repeat(70000);
    ta.dispatchEvent(new Event("input"));
    expect(hint().textContent).toContain("Too long for GitHub");
  });

  it("an unmappable change gets a neutral message with next steps, not a red error", async () => {
    const d = await mount();
    document.getElementById("a")!.remove(); // the block the change points at is not on the page
    sessionStorage.setItem("pr-review:cursor", JSON.stringify({ path: P, hunkIndex: 0 }));
    d.showTarget(null);
    const note = d.shadow.querySelector(".banner.note")!;
    expect(note).not.toBeNull();
    expect(d.shadow.querySelector(".banner.err")).toBeNull();
    expect(note.textContent).toContain("Couldn't point at that change on this page");
    expect([...note.querySelectorAll("button")].map((b) => b.textContent)).toContain("Comment on the file");
    expect(note.querySelector("a")!.getAttribute("href")).toBe("https://x");
    [...note.querySelectorAll("button")].find((b) => b.textContent === "Comment on the file")!.click();
    expect(d.shadow.querySelector(".composer")!.textContent).toContain("Whole-file comment");
  });

  it("the help lists what the status chips mean", async () => {
    const d = await mount();
    d.shadow.querySelector<HTMLButtonElement>("button.help-btn")!.click();
    expect(d.shadow.querySelector(".help")!.textContent).toMatch(/A added · M modified · R renamed · D deleted/);
  });
});

describe("accessibility", () => {
  it("announces where a change navigation landed in a polite live region", async () => {
    const d = await mount();
    const live = d.shadow.querySelector(".sr-only[aria-live=polite]")!;
    expect(live.getAttribute("role")).toBe("status");
    sessionStorage.setItem("pr-review:cursor", JSON.stringify({ path: P, hunkIndex: 0 }));
    d.showTarget({ el: document.getElementById("a")!, lines: [] });
    expect(live.textContent).toBe("Change 1 of 1, Page, lines 5–6");
  });
  it("the comment '+' states in its accessible name when it is unavailable (not only by dimming)", async () => {
    const d = await mount();
    d.state!.drift = { ok: false, localHead: "a", prHead: "b", checkedAt: null } as never;
    expect(d.gate(P).ok).toBe(false);
    const target = document.getElementById("a")!;
    target.getBoundingClientRect = () => ({ left: 200, right: 700, top: 100, bottom: 140, width: 500, height: 40 }) as DOMRect;
    d.shadow.querySelector("aside")!.getBoundingClientRect = () => ({ left: 1000 }) as DOMRect;
    document.elementsFromPoint = () => [target];
    document.dispatchEvent(new MouseEvent("mousemove", { clientX: 300, clientY: 120, bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));
    const btn = d.shadow.querySelector<HTMLButtonElement>(".gutter-btn")!;
    expect(btn.getAttribute("aria-disabled")).toBe("true");
    expect(btn.getAttribute("aria-label")).toContain("unavailable");
  });
  it("file status is never colour alone: every chip carries a letter and a name", async () => {
    const d = await mount();
    const chip = d.shadow.querySelector(".chip")!;
    expect(chip.textContent).toBe("M");
    expect(chip.getAttribute("aria-label")).toBe("Modified");
  });
});
