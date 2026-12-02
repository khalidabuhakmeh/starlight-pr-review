// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiState } from "../src/shared/api.js";
import { describeLines } from "../src/client/hunk-lines.js";
import { changeLabel, groupSections } from "../src/client/panel.js";

const api = { status: vi.fn(), state: vi.fn(), threads: vi.fn() };
vi.mock("../src/client/api.js", () => ({
  api: new Proxy({}, { get: (_t, k: string) => (api as any)[k] }),
  isMock: () => false,
  bootstrap: async () => ({ secret: "s", prefix: "/__pr-review" }),
}));
const { Drawer } = await import("../src/client/drawer.js");

const hunk = (over: Record<string, unknown> = {}) => ({ index: 0, newStart: 1, newEnd: 0, addedLines: [], removed: [{ afterNewLine: 0, oldStart: 1, count: 15 }], sectionHeadingLine: null, sectionTitle: null, fingerprint: "h".padEnd(20, "0"), viewed: false, ...over });
const state = (): ApiState =>
  ({
    status: { enabled: true }, repo: "o/r", dryRun: true, reviewId: null, rounds: [], drafts: [], progress: { viewed: 0, total: 2 },
    pr: { number: 5, title: "T", author: "a", url: "https://github.com/o/r/pull/5", headRefOid: "h", baseRefName: "main", labels: [] },
    prAuthor: { login: "a", avatarUrl: "" }, viewer: { login: "a", avatarUrl: "" }, drift: { ok: true, localHead: "h", prHead: "h", checkedAt: null },
    files: [
      { path: "gone.md", status: "removed", additions: 0, deletions: 15, isPage: true, url: "/gone/", diffUrl: "https://x", viewed: false, githubViewed: null, title: "Legacy options", hunks: [hunk()] },
      { path: "a.md", status: "modified", additions: 2, deletions: 1, isPage: true, url: "/a/", diffUrl: "https://x", viewed: false, githubViewed: null, title: "A", hunks: [hunk({ newStart: 5, newEnd: 6, addedLines: [5], removed: [] })] },
    ],
  }) as unknown as ApiState;

describe("describeLines: where a change sits in the file", () => {
  const del = (afterNewLine: number, count = 3, over: Record<string, unknown> = {}) => ({ newStart: afterNewLine + 1, newEnd: afterNewLine, removed: [{ afterNewLine, oldStart: 1, count }], ...over });
  it("added or changed lines", () => {
    expect(describeLines({ newStart: 7, newEnd: 7, removed: [] })).toBe("line 7");
    expect(describeLines({ newStart: 5, newEnd: 32, removed: [] })).toBe("lines 5–32");
  });
  it("a whole deleted file", () => {
    expect(describeLines(del(0, 15, { newStart: 1, newEnd: 0 }), { status: "removed", additions: 0 })).toBe("15 lines removed (whole file)");
    expect(describeLines(del(-1, 15, { newStart: 0, newEnd: -1 }), { status: "removed" })).toBe("15 lines removed (whole file)"); // never "after line -1"
    expect(describeLines(del(3, 1), { status: "removed" })).toBe("1 line removed (whole file)");
  });
  it("every line removed from a file that still exists", () => {
    expect(describeLines(del(0, 8), { status: "modified", additions: 0 })).toBe("8 lines removed (whole file)");
  });
  it("removed at the top: never line 0 or a negative line", () => {
    expect(describeLines(del(0, 2), { status: "modified", additions: 4 })).toBe("2 lines removed at the top");
    expect(describeLines(del(-1, 2))).toBe("2 lines removed at the top");
    expect(describeLines(del(0, 1))).toBe("1 line removed at the top");
  });
  it("otherwise after a real line, at least 1", () => {
    expect(describeLines(del(12, 3), { status: "modified", additions: 4 })).toBe("3 lines removed after line 12");
    expect(describeLines(del(1, 1))).toBe("1 line removed after line 1");
  });
  it("the same words reach the row label, the group builder", () => {
    const g = groupSections([hunk() as never], () => true, { status: "removed", additions: 0 });
    expect(g[0]!.changes[0]!.label).toBe("Change 1 · 15 lines removed (whole file)");
    expect(changeLabel(hunk({ removed: [{ afterNewLine: -1, oldStart: 1, count: 15 }], newStart: 0, newEnd: -1 }) as never, 1)).toBe("Change 1 · 15 lines removed at the top");
  });
});

const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0)); };
let drawer: InstanceType<typeof Drawer> | undefined;
const mount = async () => {
  history.replaceState(null, "", "/a/");
  document.body.innerHTML = `<main><p data-pr-src="a.md" data-pr-lines="5-6">a</p></main>`;
  api.status.mockResolvedValue({ enabled: true });
  api.state.mockResolvedValue(state());
  api.threads.mockResolvedValue({ threads: [], reviews: [], comments: [], fetchedAt: "", cached: false });
  drawer = new Drawer();
  document.body.append(drawer.host);
  void drawer.load();
  await flush();
  return drawer;
};
beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  localStorage.setItem("pr-review:collapsed", "0");
  Object.values(api).forEach((m) => m.mockReset());
  Element.prototype.scrollIntoView = () => {};
  vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => setTimeout(() => f(0), 0));
});
afterEach(() => {
  drawer?.destroy();
  drawer = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const btn = (d: { shadow: ShadowRoot }) => d.shadow.querySelector<HTMLButtonElement>("button.help-btn")!;
const pop = (d: { shadow: ShadowRoot }) => d.shadow.querySelector<HTMLElement>(".help");

describe("the deleted page's row", () => {
  it("says '15 lines removed (whole file)', not 'after line -1'", async () => {
    const d = await mount();
    const row = d.shadow.querySelector('li.file[data-path="gone.md"]')!;
    row.querySelector<HTMLButtonElement>(".twisty")!.click();
    const label = d.shadow.querySelector('li.file[data-path="gone.md"] .change-link')!.textContent;
    expect(label).toBe("Change 1 · 15 lines removed (whole file)");
    expect(label).not.toMatch(/-1|line 0/);
  });
});

describe("the shortcuts popover", () => {
  /** jsdom has no layout: give the drawer and the "?" button the rectangles a browser would. */
  const layout = (d: { shadow: ShadowRoot }, width: number) => {
    const aside = d.shadow.querySelector("aside.drawer")!;
    vi.spyOn(aside, "getBoundingClientRect").mockReturnValue({ left: 1440 - width, right: 1440, top: 0, bottom: 900, width, height: 900, x: 1440 - width, y: 0, toJSON() {} } as DOMRect);
    vi.spyOn(btn(d), "getBoundingClientRect").mockReturnValue({ left: 1440 - 80, right: 1440 - 56, top: 12, bottom: 34, width: 24, height: 22, x: 0, y: 0, toJSON() {} } as DOMRect);
  };

  it("lives inside the drawer, below the header and right-aligned to the button, at a narrow and a wide drawer", async () => {
    for (const width of [280, 380, 900]) {
      const d = await mount();
      layout(d, width);
      btn(d).click();
      const p = pop(d)!;
      expect(d.shadow.querySelector("aside.drawer")!.contains(p)).toBe(true); // never in the page layer
      expect(p.closest(".layer")).toBeNull();
      expect(p.style.top).toBe("38px"); // button bottom (34) + 4
      expect(p.style.right).toBe("56px"); // aligned to the button's right edge
      expect(p.style.maxHeight).toBe(`${900 - 38 - 8}px`); // taller than the drawer: it scrolls
      d.destroy();
      drawer = undefined;
    }
  });

  it("is a labelled region wired to its button with aria-expanded and aria-controls", async () => {
    const d = await mount();
    expect(btn(d).getAttribute("aria-expanded")).toBe("false");
    expect(btn(d).getAttribute("aria-controls")).toBeTruthy();
    btn(d).click();
    const p = pop(d)!;
    expect(btn(d).getAttribute("aria-expanded")).toBe("true");
    expect(p.id).toBe(btn(d).getAttribute("aria-controls"));
    expect(p.getAttribute("role")).toBe("region");
    expect(p.getAttribute("aria-label")).toBe("Keyboard shortcuts");
    btn(d).click();
    expect(pop(d)).toBeNull();
    expect(btn(d).getAttribute("aria-expanded")).toBe("false");
  });

  it("keeps the include-viewed setting inside it, readable and working", async () => {
    const d = await mount();
    btn(d).click();
    const opt = pop(d)!.querySelector<HTMLLabelElement>("label.opt")!;
    expect(opt.textContent).toBe("Include viewed changes when stepping with j / k");
    const cb = opt.querySelector("input")!;
    cb.checked = true;
    cb.dispatchEvent(new Event("change"));
    expect(sessionStorage.getItem("pr-review:incl-viewed")).toBe("1");
  });

  it("Esc closes it and focus returns to the button", async () => {
    const d = await mount();
    btn(d).click();
    expect(d.shadow.activeElement).toBe(pop(d));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, composed: true, cancelable: true }));
    expect(pop(d)).toBeNull();
    expect(d.shadow.activeElement).toBe(btn(d));
    expect(d.shadow.querySelector("aside.drawer")!.classList.contains("collapsed")).toBe(false); // Esc closed the popover first, not the drawer
  });

  it("a click outside closes it; a click inside does not", async () => {
    const d = await mount();
    btn(d).click();
    pop(d)!.querySelector("div")!.dispatchEvent(new Event("pointerdown", { bubbles: true, composed: true }));
    expect(pop(d)).not.toBeNull();
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true, composed: true }));
    expect(pop(d)).toBeNull();
    expect(d.shadow.activeElement).toBe(btn(d)); // focus was inside it, so it returns
  });

  it("outside click with focus elsewhere does not steal that focus", async () => {
    const d = await mount();
    btn(d).click();
    const other = document.createElement("button");
    document.body.append(other);
    other.focus();
    other.dispatchEvent(new Event("pointerdown", { bubbles: true, composed: true }));
    expect(pop(d)).toBeNull();
    expect(document.activeElement).toBe(other);
  });

  it("stays under its button when the header is rebuilt, and works in Dock mode", async () => {
    const d = await mount();
    d.shadow.querySelector<HTMLButtonElement>("button.dock-btn")!.click();
    expect(document.documentElement.hasAttribute("data-pr-review-dock")).toBe(true);
    layout(d, 380);
    btn(d).click();
    expect(d.shadow.querySelector("aside.drawer")!.contains(pop(d))).toBe(true);
    await d.reloadState();
    await flush();
    expect(pop(d)).not.toBeNull();
    expect(btn(d).getAttribute("aria-expanded")).toBe("true"); // the new button reflects the open popover
  });

  it("the stylesheet puts it above the drawer's content and uses only tokens (no fixed offset from the page edge)", async () => {
    const { readFileSync } = await import("node:fs");
    const css = readFileSync("src/client/styles.css", "utf8");
    const rule = /\n\.help \{([^}]*)\}/.exec(css)![1]!;
    expect(rule).toMatch(/position:\s*absolute/);
    expect(rule).toMatch(/z-index:\s*5/);
    expect(rule).toMatch(/max-width:\s*calc\(100% - 16px\)/);
    expect(rule).toMatch(/overflow:\s*auto/);
    expect(rule).not.toMatch(/--sl-font(-system)?\b|position:\s*fixed|--prr-w/);
  });
});
