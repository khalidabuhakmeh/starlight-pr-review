// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import type { ApiState, DiffResponse } from "../src/shared/api.js";

const api = { status: vi.fn(), state: vi.fn(), threads: vi.fn(), classify: vi.fn(), createDraft: vi.fn() };
vi.mock("../src/client/api.js", () => ({
  api: new Proxy({}, { get: (_t, k: string) => (api as any)[k] }),
  isMock: () => false,
  bootstrap: async () => ({ secret: "s", prefix: "/__pr-review" }),
}));
const { Drawer } = await import("../src/client/drawer.js");
const { clearSourceOnly } = await import("../src/client/rendered.js");

const A = "src/content/docs/x/a.md";
const B = "src/content/docs/x/b.md";
const hunk = (index: number, over: Record<string, unknown> = {}) => ({ index, newStart: 5 + index * 10, newEnd: 6 + index * 10, addedLines: [5, 6], removed: [{ afterNewLine: 4, oldStart: 4, count: 1 }], sectionHeadingLine: null, sectionTitle: null, fingerprint: `h${index}`.padEnd(20, "0"), viewed: false, ...over });
const file = (path: string, slug: string, n: number) => ({ path, status: "modified", additions: 4, deletions: 2, isPage: true, url: `/x/${slug}/`, diffUrl: `https://github.com/o/r/pull/7/files#${slug}`, viewed: false, githubViewed: null, title: slug.toUpperCase(), hunks: Array.from({ length: n }, (_, i) => hunk(i)) });
const state = (): ApiState =>
  ({
    status: { enabled: true }, repo: "o/r", dryRun: true, reviewId: null, rounds: [], drafts: [], progress: { viewed: 0, total: 3 },
    pr: { number: 7, title: "T", author: "a", url: "https://github.com/o/r/pull/7", headRefOid: "h1", baseRefName: "main", labels: [] },
    prAuthor: { login: "a", avatarUrl: "" }, viewer: { login: "me", avatarUrl: "" }, drift: { ok: true, localHead: "h1", prHead: "h1", checkedAt: null },
    files: [file(A, "a", 2), file(B, "b", 1)],
  }) as unknown as ApiState;
const diffFor = (path: string): DiffResponse =>
  ({
    path,
    hunks: [0, 1].map((i) => ({
      index: i, header: `@@ -1,3 +1,3 @@`, oldStart: 1, oldLines: 3, newStart: 1, newLines: 3, region: "body",
      lines: [{ type: "ctx", oldNo: 1, newNo: 1, text: "same" }, { type: "del", oldNo: 2, text: `old ${path} ${i}` }, { type: "add", newNo: 2, text: `new ${path} ${i} ` + "long ".repeat(60) }],
    })),
  }) as unknown as DiffResponse;

const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0)); };
let drawer: InstanceType<typeof Drawer> | undefined;
const mount = async (html = `<main><p data-pr-src="${A}" data-pr-lines="5-6">a</p></main>`) => {
  history.replaceState(null, "", "/x/a/");
  document.body.innerHTML = html;
  api.status.mockResolvedValue({ enabled: true });
  api.state.mockResolvedValue(state());
  drawer = new Drawer();
  document.body.append(drawer.host);
  void drawer.load();
  await flush();
  return drawer;
};
beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  clearSourceOnly();
  Object.values(api).forEach((m) => m.mockReset());
  api.threads.mockResolvedValue({ threads: [], reviews: [], comments: [], fetchedAt: "", cached: false });
  api.classify.mockResolvedValue({ kind: "line" });
  vi.stubGlobal("fetch", vi.fn(async (u: string) => new Response(JSON.stringify(diffFor(new URL(String(u), "http://x").searchParams.get("path")!)), { status: 200 })));
  vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => setTimeout(() => f(0), 0));
  Element.prototype.scrollIntoView = () => {};
});
afterEach(() => {
  drawer?.destroy();
  drawer = undefined;
  document.documentElement.style.overflow = "";
  vi.unstubAllGlobals();
});
const btn = (d: { shadow: ShadowRoot }, path: string, idx: number) => d.shadow.querySelector<HTMLButtonElement>(`button.change-diff-btn[data-path="${path}"][data-hunk="${idx}"]`)!;
const dm = (d: { shadow: ShadowRoot }) => d.shadow.querySelector<HTMLElement>(".dm");
const keydown = (target: EventTarget, key: string, init: KeyboardEventInit = {}) => {
  const e = new KeyboardEvent("keydown", { key, bubbles: true, composed: true, cancelable: true, ...init });
  target.dispatchEvent(e);
  return e;
};
const title = (d: { shadow: ShadowRoot }) => dm(d)!.querySelector(".dm-title")!.textContent;
const pos = (d: { shadow: ShadowRoot }) => dm(d)!.querySelector(".dm-pos")!.textContent;
const openA0 = async () => {
  const d = await mount();
  const b = btn(d, A, 0);
  b.focus();
  b.click();
  await flush();
  return { d, b };
};

describe("the diff modal", () => {
  it("opens as a labelled modal dialog with the file, path, status, +/- and change position; the page behind does not scroll", async () => {
    const { d } = await openA0();
    const m = dm(d)!;
    expect(m.getAttribute("role")).toBe("dialog");
    expect(m.getAttribute("aria-modal")).toBe("true");
    const labelled = m.getAttribute("aria-labelledby")!.split(" ").map((id) => d.shadow.getElementById(id)!.textContent);
    expect(labelled[0]).toBe("A");
    expect(labelled[1]).toBe("Change 1 of 2 · lines 5–6");
    expect(m.querySelector(".dm-path")!.textContent).toBe(A);
    expect(m.querySelector(".chip")!.textContent).toBe("Modified");
    expect(m.querySelector(".dm-stat")!.textContent).toBe("+2 −1");
    expect(m.querySelector(".pdv .pdv-add .pdv-text")!.textContent).toContain("new " + A);
    expect(document.documentElement.style.overflow).toBe("hidden");
    expect([...m.querySelectorAll("button")].map((b) => b.textContent)).toEqual(expect.arrayContaining(["Prev", "Next", "Show on page", "Comment on the file", ""]));
    const x = m.querySelector<HTMLButtonElement>(".dm-close")!; // an SVG icon button, not a glyph
    expect([x.getAttribute("aria-label"), x.querySelectorAll("svg").length, x.textContent]).toEqual(["Close diff", 1, ""]);
    expect(m.querySelector("a")!.getAttribute("href")).toContain("github.com");
  });

  it("Esc closes it and focus returns to the button that opened it; the page scrolls again", async () => {
    const { d, b } = await openA0();
    keydown(document.body, "Escape");
    expect(dm(d)).toBeNull();
    expect(d.shadow.activeElement).toBe(b);
    expect(document.documentElement.style.overflow).toBe("");
  });

  it("the close button and a click on the backdrop close it too", async () => {
    const { d } = await openA0();
    d.shadow.querySelector<HTMLButtonElement>(".dm-close")!.click();
    expect(dm(d)).toBeNull();
    btn(d, A, 0).click();
    await flush();
    d.shadow.querySelector(".dm-wrap")!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(dm(d)).toBeNull();
  });

  it("traps Tab inside: from the last control it wraps to the first, and Shift+Tab from the first wraps to the last", async () => {
    const { d } = await openA0();
    const items = [...dm(d)!.querySelectorAll<HTMLElement>("a[href], button:not([disabled]), input:not([disabled])")];
    const first = items[0]!;
    const last = items[items.length - 1]!;
    last.focus();
    const e1 = keydown(last, "Tab");
    expect(e1.defaultPrevented).toBe(true);
    expect(d.shadow.activeElement).toBe(first);
    const e2 = keydown(first, "Tab", { shiftKey: true });
    expect(e2.defaultPrevented).toBe(true);
    expect(d.shadow.activeElement).toBe(last);
  });

  it("j and k step through changes and cross from one file into the next, and back", async () => {
    const { d } = await openA0();
    expect([title(d), pos(d)]).toEqual(["A", "Change 1 of 2 · lines 5–6"]);
    keydown(document.body, "j");
    await flush();
    expect([title(d), pos(d)]).toEqual(["A", "Change 2 of 2 · lines 15–16"]);
    keydown(document.body, "j");
    await flush();
    expect([title(d), pos(d)]).toEqual(["B", "Change 1 of 1 · lines 5–6"]);
    expect(dm(d)!.querySelector(".pdv .pdv-add .pdv-text")!.textContent).toContain("new " + B);
    expect(dm(d)!.querySelector<HTMLButtonElement>(".dm-next")!.disabled).toBe(true); // the last change
    keydown(document.body, "j");
    await flush();
    expect(title(d)).toBe("B");
    keydown(document.body, "k");
    await flush();
    expect(pos(d)).toBe("Change 2 of 2 · lines 15–16");
    dm(d)!.querySelector<HTMLButtonElement>(".dm-prev")!.click();
    await flush();
    expect(pos(d)).toBe("Change 1 of 2 · lines 5–6");
  });

  it("j and k are ignored while typing in the composer", async () => {
    const { d } = await openA0();
    d.shadow.querySelector<HTMLButtonElement>(".pdv .pdv-add button.pdv-plus")!.click();
    await flush();
    const ta = d.shadow.querySelector<HTMLTextAreaElement>(".composer textarea:not(.mono)")!;
    ta.focus();
    const e = keydown(ta, "j");
    await flush();
    expect(e.defaultPrevented).toBe(false);
    expect(pos(d)).toBe("Change 1 of 2 · lines 5–6");
  });

  it("commenting from a diff line opens the composer; the modal stays and leaves the drawer uncovered", async () => {
    const { d } = await openA0();
    d.shadow.querySelector<HTMLButtonElement>(".pdv .pdv-add button.pdv-plus")!.click();
    await flush();
    expect(api.classify).toHaveBeenLastCalledWith(A, 2, 2);
    expect(d.shadow.querySelector(".composer")!.hasAttribute("hidden")).toBe(false);
    expect(dm(d)).not.toBeNull();
    expect(d.shadow.querySelector(".dm-wrap")!.classList.contains("beside")).toBe(true);
    expect(dm(d)!.getAttribute("aria-modal")).toBe("false"); // the trap is off while the drawer is in use
    // a comment on a removed line goes through the same flow
    d.shadow.querySelector<HTMLButtonElement>(".pdv .pdv-del button.pdv-plus")!.click();
    await flush();
    expect(api.classify).toHaveBeenLastCalledWith(A, 2, 2, "LEFT");
  });

  it("'Comment on the file' opens a whole-file composer", async () => {
    const { d } = await openA0();
    [...dm(d)!.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Comment on the file")!.click();
    await flush();
    expect(d.shadow.querySelector(".composer")!.textContent).toContain("Whole-file comment");
  });
});

describe("Wrap lines and Side-by-side", () => {
  const box = (d: { shadow: ShadowRoot }, label: string) => [...dm(d)!.querySelectorAll<HTMLLabelElement>("label.dm-toggle")].find((l) => l.textContent === label)!.querySelector("input")!;
  it("wrap is on by default; turning it off lets long lines scroll sideways, and the choice is remembered", async () => {
    const { d } = await openA0();
    expect(dm(d)!.querySelector(".pdv")!.classList.contains("pdv-wrap")).toBe(true);
    const wrap = box(d, "Wrap lines");
    wrap.checked = false;
    wrap.dispatchEvent(new Event("change"));
    expect(dm(d)!.querySelector(".pdv")!.classList.contains("pdv-wrap")).toBe(false);
    expect(dm(d)!.querySelector(".pdv-frame")).not.toBeNull(); // the frame that shows the edge cue
    expect(localStorage.getItem("pr-review:diff-wrap")).toBe("0");
    d.destroy();
    drawer = undefined;
    const d2 = await mount();
    btn(d2, A, 0).click();
    await flush();
    expect(dm(d2)!.querySelector(".pdv")!.classList.contains("pdv-wrap")).toBe(false);
    expect(box(d2, "Wrap lines").checked).toBe(false);
  });

  it("side-by-side puts the removed text left and the added text right, comments on both sides, and is remembered", async () => {
    const { d } = await openA0();
    const split = box(d, "Side-by-side");
    split.checked = true;
    split.dispatchEvent(new Event("change"));
    const w = dm(d)!.querySelector(".pdv")!;
    expect(w.classList.contains("pdv-split")).toBe(true);
    const rows = [...w.querySelectorAll(".pdv-srow")];
    expect(rows).toHaveLength(2); // the context row, then the del/add pair
    const pair = rows[1]!;
    expect(pair.querySelector(".pdv-half.pdv-old .pdv-text")!.textContent).toBe(`old ${A} 0`);
    expect(pair.querySelector(".pdv-half.pdv-new .pdv-text")!.textContent).toContain(`new ${A} 0`);
    expect(pair.querySelector(".pdv-old button.pdv-plus")!.getAttribute("data-side")).toBe("LEFT");
    expect(pair.querySelector(".pdv-new button.pdv-plus")!.getAttribute("data-side")).toBe("RIGHT");
    expect(box(d, "Wrap lines").disabled).toBe(true); // split always wraps
    pair.querySelector<HTMLButtonElement>(".pdv-new button.pdv-plus")!.click();
    await flush();
    expect(api.classify).toHaveBeenLastCalledWith(A, 2, 2);
    expect(localStorage.getItem("pr-review:diff-split")).toBe("1");
    // a toggle repaints from the loaded data, without a refetch
    expect((fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
  });
});

describe("the compact drawer row", () => {
  it("is one line: label, +/-, Diff, then the Viewed checkbox at the right edge, with no diff element inside it", async () => {
    const d = await mount();
    const row = d.shadow.querySelector<HTMLElement>("li.change")!;
    btn(d, A, 0).click();
    await flush();
    expect(row.querySelector(".pdv, .change-diff-box, .change-diff-head")).toBeNull();
    expect([...row.children].map((c) => c.className.split(" ")[0])).toEqual(["change-link", "change-stat", "change-diff-btn", "vcheck"]);
    expect(row.querySelector(".change-stat")!.textContent).toBe("+2 −1");
    const link = row.querySelector<HTMLElement>(".change-link")!;
    expect(link.textContent).toBe("Change 1 · lines 5–6");
    expect(link.title).toBe(link.textContent); // the full label stays reachable when it is truncated
  });
  it("the label never wraps: it truncates with an ellipsis", () => {
    const css = readFileSync("src/client/styles.css", "utf8");
    const rule = /li\.change \.change-link \{([^}]*)\}/.exec(css)![1]!;
    expect(rule).toMatch(/white-space:\s*nowrap/);
    expect(rule).toMatch(/text-overflow:\s*ellipsis/);
    expect(rule).toMatch(/overflow:\s*hidden/);
    expect(css).toMatch(/li\.change \{[^}]*flex-wrap:\s*nowrap/);
  });
  it("the modal styles use only the --prr tokens and no bare --sl-font", () => {
    const css = readFileSync("src/client/styles.css", "utf8");
    const dm = css.slice(css.indexOf("/* ---- the diff modal ---- */"), css.indexOf("/* ================= calm pass"));
    expect(dm).not.toMatch(/var\(--sl-font(-mono)?\)/);
    expect(dm).not.toMatch(/--sl-color/);
    expect(css).toMatch(/prefers-reduced-motion: no-preference\)\s*\{\s*\.dm-wrap \{ animation/);
  });
});

describe("Show on page", () => {
  const TABS = `<main><starlight-tabs><ul role="tablist"><li><a role="tab" id="t1">One</a></li><li><a role="tab" id="t2">Two</a></li></ul>
    <div role="tabpanel" aria-labelledby="t1" hidden><p id="a" data-pr-src="${A}" data-pr-lines="5-6">in one</p></div>
    <div role="tabpanel" aria-labelledby="t2"><p>other</p></div></starlight-tabs></main>`;
  it("closes the modal, then highlights the block on the page", async () => {
    const d = await mount(`<main><p id="a" data-pr-src="${A}" data-pr-lines="5-6">a</p></main>`);
    btn(d, A, 0).click();
    await flush();
    dm(d)!.querySelector<HTMLButtonElement>(".show-on-page")!.click();
    expect(dm(d)).toBeNull();
    expect(d.shadow.querySelector(".layer .hl")).not.toBeNull();
  });
  it("for a block in a hidden Tabs panel, switches to that tab first", async () => {
    const d = await mount(TABS);
    const [pa, pb] = [...document.querySelectorAll<HTMLElement>("[role=tabpanel]")];
    document.getElementById("t1")!.addEventListener("click", () => { pa!.hidden = false; pb!.hidden = true; });
    btn(d, A, 0).click();
    await flush();
    expect(dm(d)!.querySelector(".dm-meta")!.textContent).toContain("Other version");
    const show = dm(d)!.querySelector<HTMLButtonElement>(".show-on-page")!;
    expect(show.title).toContain("Switch to");
    show.click();
    expect(pa!.hidden).toBe(false);
    expect(d.shadow.querySelector(".layer .hl")).not.toBeNull();
  });
  it("is disabled, with the reason, for a change nothing on the page shows", async () => {
    const d = await mount(`<main><p>nothing tagged</p></main>`);
    btn(d, A, 0).click();
    await flush();
    const show = dm(d)!.querySelector<HTMLButtonElement>(".show-on-page")!;
    expect(show.disabled).toBe(true);
    expect(show.title).toContain("source only");
  });
});

describe("focus containment", () => {
  const plusAdd = (d: { shadow: ShadowRoot }) => d.shadow.querySelector<HTMLButtonElement>(".pdv .pdv-add button.pdv-plus")!;
  const composerCancel = (d: { shadow: ShadowRoot }) => d.shadow.querySelector<HTMLButtonElement>(".composer .composer-actions button:not(.primary):not(.suggest-btn)")!;

  it("modal: Tab pressed with focus outside the dialog does not bypass the trap", async () => {
    const { d } = await openA0();
    const page = document.createElement("button");
    document.body.append(page);
    page.focus();
    const e = keydown(page, "Tab");
    expect(e.defaultPrevented).toBe(true);
    expect(dm(d)!.contains(d.shadow.activeElement)).toBe(true);
    page.remove();
  });

  it("modal: a focusin outside the dialog is pulled back inside", async () => {
    const { d } = await openA0();
    const page = document.createElement("button");
    document.body.append(page);
    page.focus();
    await flush();
    expect(dm(d)!.contains(d.shadow.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(page);
    page.remove();
  });

  it("beside the composer: aria-modal is false and nothing traps or pulls focus; closing the composer restores both", async () => {
    const { d } = await openA0();
    plusAdd(d).click();
    await flush();
    expect(dm(d)!.getAttribute("aria-modal")).toBe("false");
    const ta = d.shadow.querySelector<HTMLTextAreaElement>(".composer textarea:not(.mono)")!;
    ta.focus();
    const page = document.createElement("button");
    document.body.append(page);
    page.focus();
    await flush();
    expect(document.activeElement).toBe(page); // not pulled back while beside
    expect(keydown(page, "Tab").defaultPrevented).toBe(false); // and not trapped
    page.remove();
    composerCancel(d).click();
    await flush();
    expect(dm(d)!.getAttribute("aria-modal")).toBe("true");
    expect(d.shadow.querySelector(".dm-wrap")!.classList.contains("beside")).toBe(false);
    const stray = document.createElement("button");
    document.body.append(stray);
    expect(keydown(stray, "Tab").defaultPrevented).toBe(true); // trapped again
    stray.remove();
  });

  it("beside the composer, Tab runs modal toolbar, diff, composer, then round to the toolbar (Shift+Tab reverses)", async () => {
    const { d } = await openA0();
    plusAdd(d).click();
    await flush();
    const vis = (root: Element) => [...root.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])')].filter((x) => !x.hidden && !x.closest("[hidden]"));
    const dlgItems = vis(dm(d)!);
    const compItems = vis(d.shadow.querySelector(".composer")!);
    expect(dlgItems.length).toBeGreaterThan(1);
    expect(compItems.length).toBeGreaterThan(0);
    expect(dlgItems[0]!.closest(".dm-top, .dm-head, header, .dm-actions, .dm") !== null).toBe(true);
    const ring = [...dlgItems, ...compItems];
    ring[0]!.focus();
    const seen: HTMLElement[] = [ring[0]!];
    for (let i = 1; i <= ring.length; i++) {
      const e = keydown(d.shadow.activeElement as HTMLElement, "Tab");
      expect(e.defaultPrevented).toBe(true);
      seen.push(d.shadow.activeElement as HTMLElement);
    }
    expect(seen.slice(0, ring.length)).toEqual(ring);
    expect(seen[ring.length]).toBe(ring[0]); // wrapped
    // last modal control -> first composer control; first modal control backwards -> last composer control
    dlgItems[dlgItems.length - 1]!.focus();
    keydown(dlgItems[dlgItems.length - 1]!, "Tab");
    expect(d.shadow.activeElement).toBe(compItems[0]);
    ring[0]!.focus();
    const sh = new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true, composed: true });
    ring[0]!.dispatchEvent(sh);
    expect(sh.defaultPrevented).toBe(true);
    expect(d.shadow.activeElement).toBe(ring[ring.length - 1]);
  });

  it("closing the composer returns focus to the line button when it is still there", async () => {
    const { d } = await openA0();
    plusAdd(d).focus();
    plusAdd(d).click();
    await flush();
    composerCancel(d).click();
    await flush();
    expect(d.shadow.activeElement).toBe(plusAdd(d));
  });

  it("closing the composer when the button that opened it is gone focuses a stable element inside the dialog", async () => {
    const { d } = await openA0();
    plusAdd(d).focus();
    plusAdd(d).click();
    await flush();
    d.shadow.querySelector(".dm .pdv")!.replaceWith(document.createElement("div")); // the diff repainted; the line button no longer exists
    composerCancel(d).click();
    await flush();
    const a = d.shadow.activeElement!;
    expect(dm(d)!.contains(a)).toBe(true);
    expect(a.classList.contains("dm-body")).toBe(true);
  });
});

describe("the modal fits its content", () => {
  const css = readFileSync("src/client/styles.css", "utf8");
  const rule = (sel: string) => [...css.matchAll(new RegExp(`(?:^|\\n)${sel.replace(/[.]/g, "\\.")} \\{([^}]*)\\}`, "g"))].map((m) => m[1]).join(" ");
  it("height is auto, between ~40vh (320px) and 86vh", () => {
    const r = rule(".dm");
    expect(r).toMatch(/height:\s*auto/);
    expect(r).toMatch(/min-height:\s*min\(max\(40vh, 320px\), 86vh\)/);
    expect(r).toMatch(/max-height:\s*86vh/);
    expect(r).not.toMatch(/(^|[^-])height:\s*86vh/);
  });
  it("the diff body scrolls inside once the content is taller than the maximum", () => {
    const r = rule(".dm-body");
    expect(r).toMatch(/flex:\s*1 1 auto/);
    expect(r).toMatch(/min-height:\s*0/);
    expect(r).toMatch(/overflow:\s*auto/);
    expect(rule(".dm")).toMatch(/flex-direction:\s*column/);
    expect(rule(".dm")).toMatch(/overflow:\s*hidden/);
  });
  it("is anchored to the top, so the header and toolbar do not move when navigating between changes of different sizes", () => {
    const r = rule(".dm-wrap");
    expect(r).toMatch(/place-items:\s*start center/);
    expect(r).toMatch(/padding-top:\s*7vh/);
    expect(parseFloat(/padding-top:\s*([\d.]+)vh/.exec(r)![1]!) + 86).toBeLessThanOrEqual(100); // the tallest dialog still fits
  });
  it("the loading state sits in the same frame, so it has the same minimum height", async () => {
    const { d } = await openA0();
    const m = dm(d)!;
    expect(m.classList.contains("dm")).toBe(true); // one element, one rule: the skeleton is inside .dm-body, not a separate smaller box
    expect(m.querySelector(".dm-body")).not.toBeNull();
  });
});
