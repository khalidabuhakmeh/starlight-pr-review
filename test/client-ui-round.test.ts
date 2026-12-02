// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiState } from "../src/shared/api.js";

const api = { status: vi.fn(), state: vi.fn(), classify: vi.fn(), createDraft: vi.fn(), deleteDraft: vi.fn() };
vi.mock("../src/client/api.js", () => ({
  api: new Proxy({}, { get: (_t, k: string) => (api as any)[k] }),
  isMock: () => false,
  bootstrap: async () => ({ secret: "s", prefix: "/__pr-review" }),
}));
const { Drawer, shouldShowTip, HINT_MAX_SESSIONS } = await import("../src/client/drawer.js");
const { renderTextDiff } = await import("../src/client/blob-preview.js");
const { askInline } = await import("../src/client/confirm.js");
const { revealAncestors } = await import("../src/client/rendered.js");
const { installClientAdapter } = await import("../src/client/adapter.js");
const { defaultClientAdapter, revealTabPanel } = await import("../src/adapters/defaults.js");
import { readFileSync } from "node:fs";

const P = "src/content/docs/x/page.md";
const Q = "src/content/docs/x/other.md";
const hunk = (viewed: boolean, i = 0) => ({ index: i, newStart: 5, newEnd: 6, addedLines: [5], removed: [], sectionHeadingLine: 1, sectionTitle: "S", fingerprint: `f${i}`.padEnd(20, "0"), viewed });
const file = (path: string, title: string, viewed: boolean, status = "modified") => ({
  path, status, additions: 1, deletions: 0, isPage: true, url: `/x/${title.toLowerCase()}/`, diffUrl: "https://x", hunks: [hunk(viewed)], viewed, githubViewed: null, title,
});
const mk = (files = [file(P, "Page", false), file(Q, "Other", true)]): ApiState =>
  ({
    status: { enabled: true }, repo: "o/r", dryRun: true, reviewId: null, rounds: [], drafts: [], progress: { viewed: 1, total: 2 },
    pr: { number: 3, title: "T", author: "a", url: "https://github.com/o/r/pull/3", headRefOid: "h", baseRefName: "main", labels: [] },
    prAuthor: { login: "a", avatarUrl: "" }, viewer: { login: "me", avatarUrl: "" }, drift: { ok: true, localHead: "h", prHead: "h", checkedAt: null },
    files,
  }) as unknown as ApiState;
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0)); };
let drawer: InstanceType<typeof Drawer> | undefined;
const mount = async (state = mk()) => {
  history.replaceState(null, "", "/x/page/");
  document.body.innerHTML = `<main><p id="a" data-pr-src="${P}" data-pr-lines="5-6">first</p></main>`;
  api.status.mockResolvedValue({ enabled: true });
  api.state.mockResolvedValue(state);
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
  installClientAdapter();
  vi.unstubAllGlobals();
});
const type = (d: { shadow: ShadowRoot }, v: string) => {
  const i = d.shadow.querySelector<HTMLInputElement>("input.filter")!;
  i.value = v;
  i.dispatchEvent(new Event("input"));
};

describe("filter empty state", () => {
  it("says how many matches sit in the collapsed Viewed bucket, and expands it", async () => {
    const d = await mount();
    type(d, "other");
    const empty = d.shadow.querySelector(".empty-viewed")!;
    expect(empty.textContent).toContain("1 match in Viewed");
    expect(d.shadow.querySelector("li.file[data-path]")).toBeNull();
    empty.querySelector<HTMLButtonElement>("button.expand-viewed")!.click();
    expect(d.shadow.querySelector(".empty-viewed")).toBeNull();
    expect(d.shadow.querySelector(`li.file[data-path="${Q}"]`)).not.toBeNull();
    expect(d.shadow.querySelector(".bucket-toggle")!.getAttribute("aria-expanded")).toBe("true");
  });
  it("plain 'no match' when nothing matches anywhere; placeholder reads 'Filter files by title or path'", async () => {
    const d = await mount();
    expect(d.shadow.querySelector<HTMLInputElement>("input.filter")!.placeholder).toBe("Filter files by title or path");
    type(d, "zzz");
    expect(d.shadow.querySelector(".empty-viewed")).toBeNull();
    expect(d.shadow.querySelector(".empty")!.textContent).toBe("No files match the filter.");
  });
});

describe("header", () => {
  it("puts the byline, DRY RUN and progress on one line", async () => {
    const d = await mount();
    const line = d.shadow.querySelector("header .meta-line")!;
    expect(line.querySelector(".who-by")).not.toBeNull();
    expect(line.textContent).toContain("DRY RUN");
    expect(line.textContent).toMatch(/\d+ of \d+ changes viewed/);
  });
  it("retires the tip after 3 sessions even when never dismissed", () => {
    const shown: boolean[] = [];
    for (let i = 0; i < HINT_MAX_SESSIONS + 1; i++) {
      sessionStorage.clear(); // a new session
      shown.push(shouldShowTip());
    }
    expect(shown).toEqual([true, true, true, false]);
    expect(shouldShowTip()).toBe(false);
  });
  it("counts a session once, however many pages it renders", () => {
    expect(shouldShowTip()).toBe(true);
    expect(shouldShowTip()).toBe(true);
    expect(localStorage.getItem("pr-review:hint-sessions")).toBe("1");
  });
  it("never shows the tip once dismissed", async () => {
    localStorage.setItem("pr-review:hint-seen", "1");
    const d = await mount();
    expect(d.shadow.querySelector(".banner.tip")).toBeNull();
  });
});

describe("dock", () => {
  it("overlay is the default; the toggle names its action in place, reflows the page and remembers the choice", async () => {
    const d = await mount();
    const btn = d.shadow.querySelector<HTMLButtonElement>("button.dock-btn")!;
    expect(btn.textContent).toBe("Dock");
    expect(document.documentElement.hasAttribute("data-pr-review-dock")).toBe(false);
    btn.click();
    expect(btn.textContent).toBe("Undock");
    expect(d.shadow.querySelector("aside.drawer")!.classList.contains("docked")).toBe(true);
    expect(document.documentElement.hasAttribute("data-pr-review-dock")).toBe(true);
    expect(document.documentElement.style.getPropertyValue("--prr-dock-w")).toMatch(/^\d+px$/);
    expect(localStorage.getItem("pr-review:dock")).toBe("1");
    // collapsing to the rail shrinks the room made for it
    d.setCollapsed(true);
    expect(document.documentElement.style.getPropertyValue("--prr-dock-w")).toBe("34px");
    d.destroy(); // leaves no reflow behind
    expect(document.documentElement.hasAttribute("data-pr-review-dock")).toBe(false);
    drawer = undefined;
    const d2 = await mount();
    expect(d2.shadow.querySelector("button.dock-btn")!.textContent).toBe("Undock"); // remembered
    expect(document.documentElement.hasAttribute("data-pr-review-dock")).toBe(true);
    d2.shadow.querySelector<HTMLButtonElement>("button.dock-btn")!.click();
    expect(document.documentElement.hasAttribute("data-pr-review-dock")).toBe(false);
    expect(localStorage.getItem("pr-review:dock")).toBe("0");
  });
});

describe("rail and chips", () => {
  it("the rail shows the draft count and a mini progress", async () => {
    const d = await mount();
    const prog = d.shadow.querySelector<HTMLElement>(".rail .rail-prog")!;
    expect(prog.hidden).toBe(false);
    expect(prog.getAttribute("aria-valuenow")).toBe("1");
    expect(prog.getAttribute("aria-valuemax")).toBe("2");
    expect(prog.querySelector<HTMLElement>(".rail-prog-fill")!.style.height).toBe("50%");
    const drafts = d.shadow.querySelector<HTMLElement>(".rail .rail-drafts")!;
    expect(drafts.hidden).toBe(true);
    d.drafts.add({ draftId: "d1", path: P, startLine: 5, endLine: 5, kind: "line", body: "x", commitSha: "h", createdAt: "t", status: "synced" } as never);
    expect(drafts.hidden).toBe(false);
    expect(drafts.textContent).toBe("1");
    expect(drafts.title).toBe("1 draft comment");
  });
  it("status chips are text: Added, Modified, Renamed, Deleted", async () => {
    const files = [file("a.md", "A", false, "added"), file("b.md", "B", false, "modified"), file("c.md", "C", false, "renamed"), file("d.md", "D", false, "removed")];
    const d = await mount(mk(files as never));
    expect([...d.shadow.querySelectorAll(".chip")].map((c) => c.textContent)).toEqual(["Added", "Modified", "Renamed", "Deleted"]);
  });
  it("uses the one accent token: no second signal colour and no hard-wired Starlight accent", () => {
    const css = readFileSync("src/client/styles.css", "utf8");
    expect(css).not.toMatch(/--prr-signal/);
    expect(css.replace(/--prr-accent:[^;]*;/, "")).not.toMatch(/--sl-color-accent(?!-)/);
    expect(css).toMatch(/--prr-accent: var\(--prr-site-accent, var\(--sl-color-accent/);
  });
});

describe("text diff long lines", () => {
  it("scrolls sideways and shows an edge cue while there is more to the right", () => {
    const w = renderTextDiff("@@ -1 +1 @@\n+" + "x".repeat(400));
    document.body.append(w);
    const scroll = w.querySelector<HTMLElement>(".pbd-scroll")!;
    const frame = w.querySelector<HTMLElement>(".pbd-frame")!;
    Object.defineProperty(scroll, "scrollWidth", { configurable: true, value: 900 });
    Object.defineProperty(scroll, "clientWidth", { configurable: true, value: 300 });
    scroll.dispatchEvent(new Event("scroll"));
    expect(frame.dataset.moreRight).toBe("true");
    expect(frame.dataset.moreLeft).toBe("false");
    scroll.scrollLeft = 600;
    scroll.dispatchEvent(new Event("scroll"));
    expect(frame.dataset.moreRight).toBe("false");
    expect(frame.dataset.moreLeft).toBe("true");
    expect(scroll.tabIndex).toBe(0); // keyboard reachable
  });
});

describe("inline confirmation", () => {
  it("replaces the actions in place; Cancel and Escape restore them, confirm acts once", () => {
    const row = document.createElement("div");
    const del = document.createElement("button");
    del.textContent = "Delete";
    row.append(del);
    document.body.append(row);
    const on = vi.fn();
    askInline(row, { message: "Delete it?", confirmLabel: "Delete", onConfirm: on }, del);
    expect(row.hidden).toBe(true);
    expect(row.nextElementSibling!.getAttribute("role")).toBe("alertdialog");
    row.nextElementSibling!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(row.hidden).toBe(false);
    expect(row.nextElementSibling).toBeNull();
    expect(on).not.toHaveBeenCalled();
    askInline(row, { message: "Delete it?", confirmLabel: "Delete", onConfirm: on }, del);
    [...row.nextElementSibling!.querySelectorAll("button")].find((b) => b.textContent === "Delete")!.click();
    expect(on).toHaveBeenCalledTimes(1);
    expect(row.hidden).toBe(false);
  });
  it("deleting a draft asks inline, never window.confirm", async () => {
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    const d = await mount();
    api.deleteDraft.mockResolvedValue({ ok: true });
    d.drafts.add({ draftId: "d1", path: P, startLine: 5, endLine: 5, kind: "line", body: "x", commitSha: "h", createdAt: "t", status: "synced" } as never);
    const li = d.shadow.querySelector(".draft-list li.draft")!;
    [...li.querySelectorAll("button")].find((b) => b.textContent === "Delete")!.click();
    expect(confirm).not.toHaveBeenCalled();
    expect(li.querySelector(".inline-confirm")!.textContent).toContain("Delete this draft comment");
    expect(api.deleteDraft).not.toHaveBeenCalled();
    [...li.querySelectorAll<HTMLButtonElement>(".inline-confirm button")].find((b) => b.textContent === "Delete")!.click();
    await flush();
    expect(api.deleteDraft).toHaveBeenCalledWith("d1");
  });
});

describe("revealHiddenVariant", () => {
  const tabs = () => {
    document.body.innerHTML = `<starlight-tabs>
      <ul role="tablist"><li><a role="tab" id="t1" aria-selected="true">One</a></li><li><a role="tab" id="t2" aria-selected="false">Two</a></li></ul>
      <div role="tabpanel" aria-labelledby="t1"><p id="p1">in one</p></div>
      <div role="tabpanel" aria-labelledby="t2" hidden><p id="p2">in two</p></div></starlight-tabs>`;
    const [t1, t2] = [document.getElementById("t1")!, document.getElementById("t2")!];
    const [pa, pb] = [...document.querySelectorAll<HTMLElement>("[role=tabpanel]")];
    // what Starlight's tab element does on a click
    t2.addEventListener("click", () => { pa!.hidden = true; pb!.hidden = false; });
    t1.addEventListener("click", () => { pa!.hidden = false; pb!.hidden = true; });
    return { t1, t2, pa: pa!, pb: pb! };
  };
  it("is part of the adapter defaults and clicks the tab of the hidden panel", () => {
    const { pb } = tabs();
    expect(defaultClientAdapter.revealHiddenVariant).toBe(revealTabPanel);
    revealTabPanel(document.getElementById("p2")!);
    expect(pb.hidden).toBe(false);
  });
  it("does nothing for an element that is already visible", () => {
    const { pa, pb } = tabs();
    revealTabPanel(document.getElementById("p1")!);
    expect(pa.hidden).toBe(false);
    expect(pb.hidden).toBe(true);
  });
  it("revealAncestors switches the variant before a highlight; a site hook replaces the default", () => {
    const { pb } = tabs();
    revealAncestors(document.getElementById("p2"));
    expect(pb.hidden).toBe(false);
    const { pb: pb2 } = tabs();
    const hook = vi.fn();
    installClientAdapter({ revealHiddenVariant: hook });
    revealAncestors(document.getElementById("p2"));
    expect(hook).toHaveBeenCalledWith(document.getElementById("p2"));
    expect(pb2.hidden).toBe(true);
  });
  it("'Show on page' for another-tab change switches the tab, then highlights", async () => {
    document.body.innerHTML = "";
    const st = mk([file(P, "Page", false)] as never);
    history.replaceState(null, "", "/x/page/");
    document.body.innerHTML = `<starlight-tabs><ul role="tablist"><li><a role="tab" id="t1">One</a></li><li><a role="tab" id="t2">Two</a></li></ul>
      <div role="tabpanel" aria-labelledby="t1" hidden><p id="a" data-pr-src="${P}" data-pr-lines="5-6">first</p></div>
      <div role="tabpanel" aria-labelledby="t2"><p>x</p></div></starlight-tabs>`;
    const [pa, pb] = [...document.querySelectorAll<HTMLElement>("[role=tabpanel]")];
    document.getElementById("t1")!.addEventListener("click", () => { pa!.hidden = false; pb!.hidden = true; });
    api.status.mockResolvedValue({ enabled: true });
    api.state.mockResolvedValue(st);
    drawer = new Drawer();
    document.body.append(drawer.host);
    void drawer.load();
    await flush();
    const open = drawer.shadow.querySelector<HTMLButtonElement>(".change-diff-btn")!;
    open.click();
    const show = drawer.shadow.querySelector<HTMLButtonElement>(".dm .show-on-page");
    expect(show).not.toBeNull();
    expect(show!.disabled).toBe(false);
    show!.click();
    expect(drawer.shadow.querySelector(".dm")).toBeNull(); // closes first
    expect(pa!.hidden).toBe(false);
    expect(drawer.shadow.querySelector(".layer .hl")).not.toBeNull();
  });
});
